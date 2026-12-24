import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { BrowserUserAction } from './provider.ts'
import { browserHostLogPath } from '../host/paths.ts'
import { resolveElectronPath } from './electron-paths.ts'

export const READY_TIMEOUT_MS = 20_000
const MAX_RPC_BUFFER_BYTES = 512 * 1024 * 1024
const MAX_STARTUP_DIAGNOSTIC_BYTES = 16 * 1024
const MAX_STARTUP_DIAGNOSTIC_MESSAGE = 2_000

interface Pending {
  resolve(result: unknown): void
  reject(err: Error): void
}

/**
 * Thrown whenever the browser host (the Electron child) is gone — it exited,
 * failed to start, or its RPC connection dropped. Operations against a dead
 * host can never succeed, so the view layer treats this as "rebuild against a
 * fresh host" instead of a page-level error. Kept module-private: callers
 * observe the behavior (auto-restart), not the class.
 */
export class HostGoneError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'HostGoneError'
  }
}

/**
 * The child never became ready because it failed to load/start (for example a missing
 * package in the standalone Electron resolution path). It is still a HostGoneError so
 * crash recovery can recognize a dead host, but carries a distinct machine code and the
 * captured diagnostics so tool errors are not misreported as a wedged guest.
 */
export class HostStartError extends HostGoneError {
  readonly code = 'BROWSER_HOST_START_FAILED'
  readonly errorClass = 'host_start_failed'
  readonly diagnostics: string

  constructor(message: string, diagnostics = '', options?: ErrorOptions) {
    super(message, options)
    this.name = 'HostStartError'
    this.diagnostics = diagnostics
  }
}

/** Extract the line(s) that explain a module-resolution failure from child stderr. */
function moduleResolutionFailure(text: string): string | undefined {
  const lines = text.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '')
  const relevant = lines.filter(line => /ERR_MODULE_NOT_FOUND|Cannot find (?:package|module)\b/u.test(line))
  if (relevant.length === 0) return undefined
  return relevant.slice(0, 4).join(' ')
}

/** Bound the startup stderr kept for diagnostics. */
function startupFailureSummary(text: string): string {
  const lines = text.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '')
  const relevant = lines.filter(line => /ERR_MODULE_NOT_FOUND|Cannot find (?:package|module)|Error|App threw/u.test(line))
  const summary = (relevant.length > 0 ? relevant : lines).slice(0, 8).join(' | ')
  return summary.length > MAX_STARTUP_DIAGNOSTIC_MESSAGE
    ? `${summary.slice(0, MAX_STARTUP_DIAGNOSTIC_MESSAGE)}…`
    : summary
}

/**
 * Line-delimited JSON-RPC client over a local TCP socket. Electron's main
 * process on Windows does not receive piped stdin, so the parent listens on a
 * loopback port and passes it to the child via `--rpc-port`; the child
 * connects back and speaks the same one-JSON-per-line protocol.
 */
export class ElectronChildClient {
  private readonly child: import('node:child_process').ChildProcessWithoutNullStreams
  private readonly pending = new Map<number, Pending>()
  private nextId = 1
  private buffer = ''
  private socket: import('node:net').Socket | undefined
  private connected = false
  private outbox: string[] = []
  /** Set once the child has exited; further calls fail fast instead of queueing. */
  private dead = false
  /**
   * True until the first message proves the child knows the spawn token.
   * Commands are queued (not written) until then, so a spoofed socket never
   * sees any traffic.
   */
  private awaitingHello = true
  private helloTimer: ReturnType<typeof setTimeout> | undefined
  private readonly hostMainPath: string
  private readonly port: number
  private readonly token: string
  private readonly onExit?: () => void
  private readonly onUserAction?: (action: BrowserUserAction) => void
  private readonly onViewClosed?: (windowId: string) => void
  private readonly executable?: string
  private readonly userDataDir?: string
  /** Bounded stderr captured until the child authenticates, for startup diagnosis. */
  private startupStderr = ''
  private startupFailureReported = false
  constructor(
    hostMainPath: string,
    port: number,
    token: string,
    onExit?: () => void,
    onUserAction?: (action: BrowserUserAction) => void,
    /**
     * Called when the human closes a browser window. The session it showed is
     * over: the provider releases it, while history and login state stay on disk
     * so the next open is a clean session rather than a resurrected one.
     */
    onViewClosed?: (windowId: string) => void,
    /** Test seam: the executable to spawn instead of the resolved Electron
     *  binary. Absent -> resolveElectronPath() (production behavior). */
    executable?: string,
    /** Optional ephemeral userData dir when cookies.persist is false. */
    userDataDir?: string,
  ) {
    this.hostMainPath = hostMainPath
    this.port = port
    this.token = token
    this.onExit = onExit
    this.onUserAction = onUserAction
    this.onViewClosed = onViewClosed
    this.executable = executable
    this.userDataDir = userDataDir
    const electron = this.executable ?? resolveElectronPath()
    const source = this.executable !== undefined
      ? 'provided'
      : electron === process.env.ELECTRON_PATH ? 'ELECTRON_PATH' : 'auto'
    // Record what is about to be spawned — with existence checks — BEFORE the
    // attempt. When Electron cannot load the app entry it exits 1 with EMPTY
    // stderr, and that signature is otherwise indistinguishable from a missing
    // binary: writing both paths (and whether they exist) in advance is what
    // turns the next occurrence into a named cause instead of a guess.
    process.stderr.write(`[dsh-browser host] spawning electron: ${electron} source=${source}\n`)
    appendHostLog(
      `${hostStamp()} spawning: electron=${electron} (exists=${String(existsSync(electron))})`
      + ` source=${source}`
      + ` hostMain=${this.hostMainPath} (exists=${String(existsSync(this.hostMainPath))})`
      + ` port=${String(this.port)}\n`,
    )
    // ELECTRON_RUN_AS_NODE (even an empty string) makes Electron run as plain
    // Node, breaking require('electron'); NODE_OPTIONS can inject flags that
    // break the child. Rebuild the env without either.
    const env: Record<string, string | undefined> = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.NODE_OPTIONS
    // Windows GUI-subsystem processes (Electron included) never receive piped
    // stdin, so the token written below is silently lost there. Pass it as an
    // environment variable too (hidden from the process-listing tools that
    // expose argv, and preferred over stdin only when stdin cannot deliver):
    // the child reads env only as a fallback after stdin yields nothing.
    env.DSH_BROWSER_RPC_TOKEN = token
    if (this.userDataDir !== undefined) env.DSH_BROWSER_USER_DATA_DIR = this.userDataDir
    this.child = spawn(electron, [hostMainPath, '--rpc-port', String(port)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: false,
      env,
    })
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', chunk => {
      // Diagnostics only; never parse stderr as protocol. Mirror to a log file
      // as well: under a plain `dsh web` self-host these lines only ever reach
      // the DSH process's stderr, so a host that crashes in a restart loop left
      // the user with a string of timeouts and no stack to act on.
      const text = String(chunk)
      process.stderr.write(`[dsh-browser host] ${text}`)
      appendHostLog(text)
      this.noteStartupDiagnostic(text)
    })
    // Send the spawn token over stdin (first line). The child reads it from
    // stdin instead of argv so the token is never visible in the process
    // listing (WMI / Process Explorer / /proc/*). After writing, close stdin
    // so the child knows the token has been fully delivered.
    this.child.stdin?.write(token + '\n')
    this.child.stdin?.end()
    // A failed spawn (bad/corrupt binary) emits 'error' — without a listener
    // that would crash the whole DSH process.
    this.child.on('error', error => {
      const line = `${hostStamp()} spawn error: ${String(error)} electron=${electron} hostMain=${this.hostMainPath}`
      process.stderr.write(`[dsh-browser host] ${line}\n`)
      appendHostLog(`${line}\n`)
      // The cached availability answer is retired by `onExit` below, which this reaches
      // through fail(): the decision needs the host's view of what is on disk, not the
      // client's.
      this.fail(new HostStartError(`dsh-builtin-browser: browser host failed to start: ${String(error)}`, startupFailureSummary(this.startupStderr), { cause: error }))
    })
    this.child.on('exit', (code, signal) => {
      // The exit code/signal is the other half of a crash report; without it a
      // restart loop is indistinguishable from a clean stop. The timestamp, pid
      // and both paths are what turn a bare `code=1` into a diagnosis: Electron
      // exits 1 with empty stderr precisely when it cannot load the app entry,
      // so the dated `exists=` line written at spawn is the other half.
      const entryExists = existsSync(this.hostMainPath)
      const line = `${hostStamp()} browser host exited (code=${String(code)} signal=${String(signal)})`
        + ` pid=${String(this.child?.pid)} electron=${electron} hostMain=${this.hostMainPath}`
        + ` entryExists=${String(entryExists)}`
        // Comparing this with the `exists=` recorded at spawn is the whole
        // diagnosis: present at spawn and absent now means the installation was
        // replaced underneath a running host, which is exactly how Electron ends
        // up unable to load the app entry and exits 1 with empty stderr.
        + (entryExists ? '' : ' [entry script missing at exit]')
      appendHostLog(`${line}\n`)
      const diagnostics = this.connected ? '' : startupFailureSummary(this.startupStderr)
      const message = `dsh-builtin-browser: ${line}${diagnostics === '' ? '' : ` — ${diagnostics}`}`
      this.fail(this.connected ? new Error(message) : new HostStartError(message, diagnostics))
    })
  }

  /** Detect a fatal module-resolution startup error as soon as it reaches stderr. */
  private noteStartupDiagnostic(text: string): void {
    if (!this.awaitingHello || this.dead || this.startupFailureReported) return
    this.startupStderr = (this.startupStderr + text).slice(-MAX_STARTUP_DIAGNOSTIC_BYTES)
    const failure = moduleResolutionFailure(this.startupStderr)
    if (failure === undefined) return
    const diagnostics = startupFailureSummary(this.startupStderr)
    this.startupFailureReported = true
    this.fail(new HostStartError(`dsh-builtin-browser: browser host failed to start: ${failure}`, diagnostics))
    // Electron may be blocked on its modal load-error dialog after printing this.
    try { this.child.kill() } catch { /* already gone */ }
  }

  /**
   * Drop the escalation kill once there is nothing left for it to target.
   *
   * Called on the paths where the child is known to be gone — after an observed exit, and on
   * release. It is deliberately NOT called from `fail()`: a dead socket says nothing about the
   * process on the other end, and the timer exists for exactly the case where the child ignores
   * the socket closing. Clearing it there disarmed the only escalation there was, which is how
   * a child that ignored its socket could outlive dispose() and keep holding the profile.
   */
  private clearKillGrace(): void {
    if (this.killGraceTimer === undefined) return
    clearTimeout(this.killGraceTimer)
    this.killGraceTimer = undefined
  }

  /** Drop the "did not authenticate" deadline once it can no longer be meaningful. */
  private clearHelloTimer(): void {
    if (this.helloTimer === undefined) return
    clearTimeout(this.helloTimer)
    this.helloTimer = undefined
  }

  /** Reject everything in flight, mark the client dead, and notify the host. */
  private fail(err: Error): void {
    if (this.dead) return
    this.dead = true
    this.connected = false
    // The authentication deadline outlives the socket it was armed for otherwise: it is
    // keyed on `awaitingHello` alone, so a client that already failed on some other path
    // kept a live timer until it fired (harmless, but it is a dangling timer in a process
    // that may be shutting down).
    this.clearHelloTimer()
    // NOT clearKillGrace(): this path runs when the SOCKET died, which says nothing about
    // whether the process did. Clearing the escalation here disarmed it for exactly the case it
    // exists for — a child that ignores its socket closing — so dispose() could return with the
    // child still running and still holding the profile. The timer clears itself when the child
    // exits, and `kill()` replaces it on an explicit release.
    // Tag every failure as "host gone" so the view layer can tell a dead host
    // apart from a page-level error and rebuild against a fresh child.
    const wrapped = err instanceof HostGoneError ? err : new HostGoneError(err.message)
    for (const pending of this.pending.values()) pending.reject(wrapped)
    this.pending.clear()
    this.outbox = []
    this.onExit?.()
  }

  /** Whether a connection (authenticated or still authenticating) is held. */
  isAttached(): boolean {
    return this.socket !== undefined
  }

  /**
   * Accept the child's connection (called by the server). Exactly one socket
   * is ever attached; the server drops any further connection. Commands stay
   * queued until the child's first line authenticates with the spawn token.
   */
  attach(socket: import('node:net').Socket): void {
    if (this.socket !== undefined) {
      // Already attached: this is a second connection; reject it.
      socket.destroy()
      return
    }
    this.socket = socket
    socket.setEncoding('utf8')
    // Without an 'error' listener a remote reset (ECONNRESET/EPIPE) throws an
    // uncaught 'error' event and crashes the whole DSH process; 'close' below
    // does the cleanup.
    socket.on('error', error => {
      process.stderr.write(`[dsh-browser host] socket error: ${String(error)}\n`)
    })
    socket.on('data', chunk => this.onData(chunk))
    socket.on('close', () => {
      this.connected = false
      if (!this.dead) {
        this.fail(new Error('dsh-builtin-browser: browser host connection closed'))
      }
    })
    // The child must authenticate within the readiness budget; otherwise the
    // connection is treated as hostile and torn down.
    this.helloTimer = setTimeout(() => {
      if (this.awaitingHello) {
        socket.destroy()
        this.fail(new Error('dsh-builtin-browser: browser host did not authenticate'))
      }
    }, READY_TIMEOUT_MS)
  }

  private onData(chunk: string | Buffer): void {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    // Safety net: a pathological child (or a reply larger than expected)
    // must not grow the parent's memory without bound. The child caps
    // downloads at 256 MiB, so a healthy stream never approaches this.
    if (this.buffer.length > MAX_RPC_BUFFER_BYTES) {
      this.buffer = ''
      this.fail(new Error(`dsh-builtin-browser: RPC reply exceeded ${MAX_RPC_BUFFER_BYTES} bytes`))
      return
    }
    let nl: number
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim()
      this.buffer = this.buffer.slice(nl + 1)
      if (line === '') continue
      let msg: { id?: number; op?: string; token?: string; ok?: boolean; result?: unknown; err?: string; action?: unknown; windowId?: unknown }
      try {
        msg = JSON.parse(line) as typeof msg
      } catch {
        // Non-protocol line; ignore.
        continue
      }
      if (msg.op === 'userAction' || msg.op === 'viewClosed') {
        // A fire-and-forget notification from the child's own UI (toolbar). These carry no
        // reply and no pending id, and they hand the provider a session-level verb — so they
        // are dispatched ONLY once the peer has proved it knows the spawn token.
        //
        // They used to be handled before the hello check, while the module comment claimed an
        // unauthenticated peer "is disconnected immediately … a spoofed socket never sees
        // traffic". Both were wrong: any loopback process that won the race for the single
        // accepted socket could inject `viewClosed` and end the human's browser session
        // before the token check rejected it. Only the loopback interface can connect, so
        // this is a same-machine race rather than a remote attack — which is exactly the
        // kind of thing the token exists to close.
        if (this.awaitingHello) {
          this.awaitingHello = false
          this.clearHelloTimer()
          this.socket?.destroy()
          this.fail(new Error('dsh-builtin-browser: browser host sent a notification before authenticating'))
          return
        }
        if (msg.op === 'userAction') {
          // Route it straight to the host's user-action handler (which the provider registered).
          this.onUserAction?.(msg.action as BrowserUserAction)
        } else {
          // The human closed the window, so the interface that session showed is gone. The
          // provider decides what that ends — browsing history and login state survive on
          // disk, only the session itself does not.
          this.onViewClosed?.(typeof msg.windowId === 'string' ? msg.windowId : '')
        }
        continue
      }
      if (this.awaitingHello) {
        // The FIRST line must be the child's hello carrying the spawn token.
        // Anything else (or a wrong token) means a spoofed connection: drop
        // it and fail every pending call rather than trust the line.
        this.awaitingHello = false
        this.clearHelloTimer()
        if (msg.op !== 'hello' || msg.token !== this.token) {
          this.socket?.destroy()
          this.fail(new Error('dsh-builtin-browser: browser host authentication failed'))
          return
        }
        this.connected = true
        // Flush anything queued while disconnected — now that the peer is
        // authenticated, it is safe to send commands.
        if (this.outbox.length > 0) {
          for (const line of this.outbox) this.socket?.write(line + '\n')
          this.outbox = []
        }
        continue
      }
      if (typeof msg.id !== 'number') continue
      const pending = this.pending.get(msg.id)
      if (pending === undefined) continue
      this.pending.delete(msg.id)
      if (msg.ok === true) pending.resolve(msg.result)
      else pending.reject(new Error(msg.err ?? 'browser host command failed'))
    }
  }

  /** Send one command and await the reply. */
  call<T = unknown>(op: string, payload: Record<string, unknown> = {}): Promise<T> {
    if (this.dead) {
      return Promise.reject(new HostGoneError('dsh-builtin-browser: browser host is not running'))
    }
    const id = this.nextId++
    const line = JSON.stringify({ id, op, ...payload })
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      if (this.connected && this.socket !== undefined) {
        try {
          this.socket.write(line + '\n')
        } catch {
          // The socket died between the dead check and the write; the 'close'
          // handler fails the rest. Reject THIS call as host-gone so the
          // caller can recover immediately instead of hanging.
          this.pending.delete(id)
          reject(new HostGoneError('dsh-builtin-browser: browser host connection closed'))
        }
      } else {
        // Not connected yet: queue; attach() flushes on the child's arrival.
        this.outbox.push(line)
      }
    })
  }

  /**
   * How long the child gets to exit by itself after the socket closes, before it is killed.
   * The child quits on that signal, so in practice this is a few dozen milliseconds; the timer
   * exists for the case where it does not, and it is deliberately NOT unref'd — the parent must
   * stay alive long enough to enforce it, or the escalation would be dropped with the process.
   */
  private static readonly KILL_GRACE_MS = 500
  private killGraceTimer: NodeJS.Timeout | undefined

  /**
   * Terminate the child, after giving it the chance to shut down properly.
   *
   * The socket goes first, because that is the signal the child actually handles: its `close`
   * listener quits the app, and a normal quit is what lets Chromium write its profile out. Only
   * a child still alive after the grace period is killed outright.
   *
   * This order used to be the other way round, justified by a comment claiming the child's own
   * path "closes its window and flushes the profile", which made killing first the safer order.
   * Both halves of that were wrong: the path ran `app.exit(0)`, which skips before-quit/will-quit
   * and does not flush Chromium's profile writers at all; and on Windows `child.kill()` is
   * TerminateProcess, which lands before the child can run any handler whatsoever. So the
   * graceful path that comment was protecting never got to start, and the profile went
   * unflushed on every single dispose.
   */
  kill(): void {
    this.clearHelloTimer()
    try { this.socket?.destroy() } catch { /* already closed */ }
    const child = this.child
    this.clearKillGrace()
    this.killGraceTimer = setTimeout(() => {
      try { child.kill() } catch { /* already gone */ }
    }, ElectronChildClient.KILL_GRACE_MS)
  }
}


/**
 * Append one host-diagnostics chunk to `$DSH_HOME/logs/dsh-builtin-browser-host.log`.
 * Best-effort and self-limiting: diagnostics must never break the host or grow
 * without bound, so failures are swallowed and the file is truncated when it
 * gets large (a crash loop writes quickly).
 */
const HOST_LOG_MAX_BYTES = 2 * 1024 * 1024

/**
 * ISO timestamp prefix for host-log lines. This log is the only place a spawn
 * failure is recorded, and an undated line cannot be lined up with anything else
 * that happened on the machine — a plugin update replacing the entry script, for
 * instance — which is precisely the question this log gets asked.
 */
export function hostStamp(): string {
  return new Date().toISOString()
}

export function appendHostLog(text: string): void {
  try {
    const file = browserHostLogPath()
    const dir = dirname(file)
    try {
      if (statSync(file).size > HOST_LOG_MAX_BYTES) {
        // Discard the old bytes but leave a dated marker: truncating to empty
        // makes a rotation look like "nothing ever happened", which is how the
        // history of a crash loop gets silently swallowed.
        writeFileSync(file, `${hostStamp()} log rotated: previous content exceeded ${String(HOST_LOG_MAX_BYTES)} bytes and was discarded\n`)
      }
    } catch {
      // No readable file yet: the log directory may not exist. When statSync
      // succeeded the file exists, so its directory does too and creating it
      // again was a redundant syscall on every child stdout/stderr line.
      mkdirSync(dir, { recursive: true })
    }
    appendFileSync(file, text)
  } catch { /* diagnostics are best-effort only */ }
}
