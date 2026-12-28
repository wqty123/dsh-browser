import { BROWSER_PROFILE_DIR, LOOPBACK_IPV4 } from '../../assets/browser-policy.mjs'
/**
 * Standalone Electron browser host (internal, not a package export): an
 * {@link ElectronBrowserViewHost} implementation that spawns the plugin's own
 * Electron child process (host-main.js) and drives it over line-delimited
 * JSON-RPC on a loopback TCP socket.
 *
 * Protocol (one JSON object per line, both directions):
 *   -> { id, op: 'createView' } | { id, op: 'destroyView', viewId } |
 *      { id, op: 'showView', viewId } | { id, op: 'command', viewId, method, params }
 *   <- { id, op: 'hello', token } (the child's FIRST message — authenticates it)
 *   <- { id, ok: true, result? } | { id, ok: false, err }
 *
 * The child is Electron's main process; host-main.js owns the BrowserWindow,
 * WebContentsViews, and webContents.debugger (CDP).
 *
 * Security: the RPC server accepts exactly ONE connection, and only after
 * that connection proves knowledge of the random per-spawn token (passed to
 * the child via its stdin (first line, never in argv). A local process that
 * connects to the loopback port without the token can neither impersonate the
 * child nor inject replies — it is disconnected as soon as its first line
 * arrives. Commands are only written after the hello authenticates, and every
 * other inbound op (including the fire-and-forget `userAction` / `viewClosed`
 * notifications) is dispatched only once that check has passed, so an
 * unauthenticated peer can neither read traffic nor drive a session.
 * @module dsh-browser/browser-electron/remote-host
 */

import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { createServer, type Server, type Socket } from 'node:net'
import { withTimeoutShared } from './timing.ts'
import { browserHostLogPath, dshHome } from '../host/paths.ts'
import { fileURLToPath } from 'node:url'
import type { BrowserUserAction, CommandOptions, ElectronBrowserViewHost, ElectronViewHandle, PresentOptions, ScreenshotOptions } from './provider.ts'
import type { BrowserDownloadNetworkEvidence, ExportedCookie } from '../browser/types.ts'
import { readTabHandle, tabWireId, type BrowserTabWireId } from '../browser/handles.ts'
import { electronPathInternals, resolveElectronPath } from './electron-paths.ts'
import { appendHostLog, ElectronChildClient, HostGoneError, HostStartError, hostStamp, READY_TIMEOUT_MS } from './remote-child-client.ts'
import type { CdpNetworkHistoryEntry } from './cdp-network-buffer.ts'
export { managedElectronDir } from './electron-paths.ts'

/** Budget for the present/barrier round-trips (see presentView). */
const PRESENT_TIMEOUT_MS = 10_000

/** One view in the child: its id, used for every command. */
class RemoteView implements ElectronViewHandle {
  readonly id: string
  private readonly client: ElectronChildClient
  constructor(id: string, client: ElectronChildClient) {
    this.id = id
    this.client = client
  }

  sendCommand(method: string, params?: Record<string, unknown>, options?: CommandOptions): Promise<Record<string, unknown>> {
    return this.client.call<Record<string, unknown>>('command', {
      viewId: this.id,
      method,
      params: params ?? {},
      ...options?.sessionId !== undefined ? { sessionId: options.sessionId } : {},
      ...typeof options?.deadline === 'number' ? { deadline: options.deadline } : {},
    })
  }

  /** Read this view's bounded network history from the child host. */
  async getNetworkHistory(options?: { readonly reset?: boolean }): Promise<readonly CdpNetworkHistoryEntry[]> {
    const result = await this.client.call<{ entries?: readonly CdpNetworkHistoryEntry[] }>('getNetworkHistory', {
      viewId: this.id,
      ...options?.reset === true ? { reset: true } : {},
    })
    return result.entries ?? []
  }

  /** Give this view web focus in the child, so keyboard input reaches the page. */
  focus(options?: PresentOptions): Promise<void> {
    return this.client.call<void>('focus', { viewId: this.id, ...options?.quiet ? { quiet: true } : {} })
  }

  /** Ask the child to download a URL to a local file (keeps cookies/login). */
  async download(url: string, savePath: string): Promise<BrowserDownloadNetworkEvidence | undefined> {
    // The child writes the file itself (temp + rename); only small provenance
    // metadata crosses the RPC, so large downloads never balloon the parent's memory.
    const result = await this.client.call<{ path: string; transfer?: BrowserDownloadNetworkEvidence }>('download', { viewId: this.id, url, savePath })
    return result.transfer
  }

  /** Native capturePage snapshot of the view (base64 + mime). */
  capture(opts?: ScreenshotOptions): Promise<{ base64: string; mime: string }> {
    return this.client.call<{ base64: string; mime: string }>('capture', { viewId: this.id, ...opts ?? {} })
  }

  /** Export the session's cookies (login state). */
  flushAuth(): Promise<ExportedCookie[]> {
    return this.client.call<{ cookies: ExportedCookie[] }>('flushAuth', { viewId: this.id }).then(r => r.cookies)
  }

  /** Import cookies into the session (restore login state). */
  restoreAuth(cookies: ExportedCookie[]): Promise<number> {
    return this.client.call<{ restored: number }>('restoreAuth', { viewId: this.id, cookies }).then(r => r.restored)
  }
}

/**
 * How long a FAILED Electron-binary probe is remembered before the binary
 * search runs again (`available()`). A success is kept for the host's lifetime.
 */
const PROBE_RETRY_MS = (() => {
  const raw = Number(process.env.DSH_BROWSER_PROBE_RETRY_MS)
  return Number.isFinite(raw) && raw >= 0 ? raw : 30000
})()

/**
 * Retry schedule for a browser host that will not stay up, in milliseconds, indexed by the
 * number of consecutive failed starts (see {@link RemoteElectronViewHost.noteStartFailure}).
 *
 * The first entry is 0 on purpose: an ordinary one-off death must still heal on the very
 * next call, which is the behaviour remote-host-recovery.test.mjs pins. From the second
 * failure on, each attempt is spaced. `available()` can only answer "is there a binary",
 * so a binary that exists and crashes on every launch (`code=1` with empty stderr) would
 * otherwise produce an endless crash loop, one window per tool call, with nothing to make
 * it stop.
 */
const START_RETRY_SCHEDULE_MS: readonly number[] = [0, 500, 2_000, 8_000, 30_000]

/** Attempts after which the host stops retrying immediately and keeps the longest delay. */
const START_FAILURES_MAX = START_RETRY_SCHEDULE_MS.length

/** Two reports within this window describe the same dying child, not two attempts. */
const START_FAILURE_DEDUPE_MS = 1_000

/** Render a delay for a human-readable log line. */
function formatDelay(ms: number): string {
  return ms >= 1_000 ? `${(ms / 1_000).toFixed(1)}s` : `${String(ms)}ms`
}

/**
 * Self-hosted view host: spawns the plugin's Electron child on first use and
 * keeps it alive until dispose(). Fallback when no desktop shell provides
 * ctx.electronViewHost.
 */
export class RemoteElectronViewHost implements ElectronBrowserViewHost {
  readonly carrierName = 'builtin-electron'
  private client: ElectronChildClient | undefined
  private server: Server | undefined
  private pendingSocket: Socket | undefined
  private readonly views = new Map<string, ElectronViewHandle>()
  private readyPromise: Promise<void> | undefined
  private disposed = false
  /** Last probe result. A success is kept for the host's lifetime; a failure
   *  is retried after `PROBE_RETRY_MS` (see `available()`). */
  private electronAvailable: boolean | undefined
  /** Earliest time the next probe may run after a negative one. */
  private nextProbeAt = 0
  /** Consecutive child starts that did not survive; drives {@link startRetryAt}. */
  private startFailures = 0
  /** Earliest time `ready()` may spawn another child after a failed start. */
  private startRetryAt: number | undefined
  /** When the last start failure was reported, used to keep one death to one log line. */
  private lastStartFailureAt = 0
  /** Window groups (windowId per view), re-sent on every materialization so
   *  a restarted child still places views in the right windows. */
  private readonly groups = new Map<string, { windowId: string; label?: string }>()
  /** The provider's user-action handler; routes toolbar actions into sessions. */
  private userActionHandler: ((action: BrowserUserAction) => void) | undefined
  /**
   * The provider's handler for a window the human closed. Closing the interface
   * ends the session it showed: history and login state stay on disk, so the
   * next open starts clean instead of resuming a window nobody can see.
   */
  private viewClosedHandler: ((windowId: string) => void) | undefined
  private readonly hostMainPath: string
  private readonly spawnExecutable?: string
  private readonly probe: () => void
  private readonly ephemeralUserDataDir?: string
  constructor(
    hostMainPath: string,
    /** Test seam: the executable to spawn instead of the resolved Electron
     *  binary. Absent -> resolveElectronPath() (production behavior). */
    spawnExecutable?: string,
    /** Test seam: the binary probe behind `available()`. Absent ->
     *  resolveElectronPath(). */
    probe: () => void = resolveElectronPath,
    /** Optional ephemeral userData directory when cookies.persist is false; removed on dispose(). */
    ephemeralUserDataDir?: string,
  ) {
    this.hostMainPath = hostMainPath
    this.spawnExecutable = spawnExecutable
    this.probe = probe
    this.ephemeralUserDataDir = ephemeralUserDataDir
  }

  /**
   * Cheap usability probe: can we find an Electron binary to spawn? The scan
   * is filesystem-only (no network), per the seam's contract, so a missing
   * binary surfaces as `BROWSER_PROVIDER_UNAVAILABLE` at provider selection
   * instead of a confusing spawn failure on first use.
   *
   * A success is cached for the host's lifetime. A failure is NOT: an install
   * (`npm i electron`, or the postinstall that fetches the binary) can land
   * long after DSH started, and provider selection happens once per process —
   * caching "no" permanently reported "no usable browser provider is
   * registered" until DSH restarted, with no way back short of that. Retrying
   * on a cooldown heals it by itself while keeping the scan off the hot path.
   */
  available(): boolean {
    if (this.electronAvailable === true) return true
    if (Date.now() < this.nextProbeAt) return false
    this.nextProbeAt = Date.now() + PROBE_RETRY_MS
    try {
      this.probe()
      this.electronAvailable = true
    } catch (error) {
      this.electronAvailable = false
      // The provider will be reported unavailable, so the detailed
      // resolution error (install-electron / ELECTRON_PATH guidance) would
      // otherwise never reach the user — surface it on stderr.
      process.stderr.write(`[dsh-browser host] electron unavailable: ${error instanceof Error ? error.message : String(error)}\n`)
    }
    return this.electronAvailable
  }

  /**
   * Retire a negative binary-probe cache immediately after on-demand provisioning
   * finishes so the very next call sees the new binary without waiting out the
   * cooldown or restarting DSH.
   */
  refreshAvailability(): void {
    if (this.electronAvailable === false) {
      this.electronAvailable = undefined
      this.nextProbeAt = 0
    }
  }

  /**
   * Retire the cached "an Electron binary is here" answer.
   *
   * A success is cached for the host's lifetime because rescanning on every tool call was
   * the original bug — but the probe reads the FILESYSTEM, so it cannot see a binary that
   * stops being usable afterwards. Only a real spawn attempt can observe that, which is why
   * the two failure paths in {@link RemoteElectronViewHost.start} call this: the next
   * `available()` rescans and reports what is actually on disk, instead of advertising a
   * provider that cannot start.
   */
  private forgetBinary(): void {
    this.electronAvailable = undefined
    this.nextProbeAt = 0
  }

  /**
   * Whether the binary the host would spawn — or the entry it needs — is no longer there.
   *
   * Only asked after a launch actually failed, so a healthy path never pays for it. The
   * entry script counts because Electron exits 1 with empty stderr when it cannot load it,
   * and resolution itself throws exactly when it can find nothing, which is the same answer.
   * @returns true when the next `available()` must rescan instead of reusing its cache.
   */
  private binaryIsGone(): boolean {
    if (!existsSync(this.hostMainPath)) return true
    try {
      return !existsSync(this.spawnExecutable ?? resolveElectronPath())
    } catch {
      return true
    }
  }

  /**
   * Ensure the child is up and ready (lazy on first use; restarts after a crash).
   *
   * Never throws synchronously. Callers are fire-and-forget
   * (`void this.ready().then(…).catch(…)`), and a synchronous throw escapes their
   * `.catch` entirely — the shape that let a failed toolbar report take the whole
   * DSH host down (issue #16). A disposed host is reported as a rejected promise
   * instead, which those callers already handle.
   */
  private ready(): Promise<void> {
    // Fail fast on a disposed host: a recovery path can re-enter ready() after
    // dispose() cleared its state, and starting fresh here would spawn a child
    // nobody will ever kill.
    if (this.disposed) {
      const gone = Promise.reject(new HostGoneError('browser host disposed'))
      // Keep the rejection observable to callers while marking it handled here:
      // a fire-and-forget caller that forgot to attach a handler must not turn
      // this into an unhandled rejection either.
      gone.catch(() => undefined)
      return gone
    }
    if (this.readyPromise !== undefined) return this.readyPromise
    // Backoff gate for a host that keeps failing to START (see START_RETRY_SCHEDULE_MS).
    // The client is undefined exactly when the previous child is gone — a start failure, or
    // a child that died after it came up — so this only delays restarts, never first use.
    const retryAt = this.startRetryAt
    if (retryAt !== undefined && Date.now() < retryAt && this.client === undefined) {
      const waitMs = retryAt - Date.now()
      const waiting = Promise.reject(new HostGoneError(
        `browser host did not start; retrying in ${formatDelay(waitMs)} `
        + `(attempt ${String(this.startFailures)}${this.startFailures >= START_FAILURES_MAX ? ', start attempts are now spaced out rather than immediate' : ''})`,
      ))
      // Keep the rejection observable to callers while marking it handled here: the
      // fire-and-forget callers that drive this path attach their own handler, but one that
      // forgets must not turn the recovery gate into an unhandled rejection.
      waiting.catch(() => undefined)
      return waiting
    }
    const started = this.start()
    const wrapped = started.then(
      () => {
        // A child that came up clears the record: the next death is a new failure, not
        // another entry in this run of them.
        this.startFailures = 0
        this.startRetryAt = undefined
      },
      error => {
        // Record the failure BEFORE tearing anything down, and gate the teardown on the
        // retry state being gone rather than on readyPromise alone. Ordering matters: a
        // child that exits while the readiness call is still in flight fires the client's
        // 'exit' handler first (onChildExit invalidates this promise and starts the retry
        // clock), and the rejection then lands here — at which point clearing startRetryAt
        // would erase the very backoff that was just armed, so every tool call spawned
        // another dying child. noteStartFailure's dedupe window counts that pair once.
        this.noteStartFailure(error)
        // A failed startup must not poison the host forever: tear down whatever
        // was half-created and let the next call retry from scratch.
        if (this.readyPromise === wrapped) {
          this.readyPromise = undefined
          this.client?.kill()
          this.client = undefined
          this.server?.close()
          this.server = undefined
          this.pendingSocket?.destroy()
          this.pendingSocket = undefined
        }
        throw error
      },
    )
    this.readyPromise = wrapped
    return wrapped
  }

  /**
   * Record one child that did not survive, and set the earliest retry time.
   *
   * `available()` answers "is there a binary to spawn" from the FILESYSTEM, and a success
   * there is cached for the host's lifetime (correctly — rescanning on every tool call was
   * the bug). That probe therefore cannot see the failure mode where the binary exists and
   * crashes on every launch: the signature `code=1` with empty stderr that host-log.test.mjs
   * asserts. Each browser call then spawned a child that died within milliseconds, with no
   * backoff and nothing that ever gives up — an endless crash loop, each iteration a window
   * flashing on screen.
   *
   * The first retry is immediate, so the ordinary transient death (the DSH restart in
   * remote-host-recovery.test.mjs) still heals on the very next call. After that the delay
   * grows: once {@link START_FAILURES_MAX} attempts have failed, every later attempt is
   * spaced by the table's last entry — the host keeps trying, but a permanently broken
   * install now costs one spawn per 30s instead of one per tool call. Nothing is marked
   * dead for good: a repaired installation heals on the next attempt, and `dispose()`
   * still stops everything immediately.
   * @param error - what the failed attempt reported.
   */
  private noteStartFailure(error: unknown): void {
    // The same death arrives twice: the child's exit reports it, and ready() rejecting
    // reports it again. Counting both pushed the first retry to the 500ms step and made
    // the log say "attempt 2" for a first failure, while START_RETRY_SCHEDULE_MS[0] = 0
    // exists precisely so an ordinary death heals on the next call. So a report inside the
    // window is dropped ENTIRELY — the count and the log line alike.
    //
    // That last part used to be split in two: the guard below, and a second dedupe that only
    // suppressed the LOG. The second one read `now - this.lastStartFailureAt` after the line
    // above had already stored `failureAt` into that same field, so its window was 0-1ms wide
    // and the comparison was unconditionally true — the log line was never written at all.
    // Nothing noticed, because this function exists to make a silent failure visible and its
    // only output was the thing being dropped: a child that exists and dies instantly (code=1,
    // empty stderr) left no trace anywhere.
    const failureAt = Date.now()
    if (this.lastStartFailureAt !== undefined && failureAt - this.lastStartFailureAt < START_FAILURE_DEDUPE_MS) return
    this.lastStartFailureAt = failureAt
    this.startFailures += 1
    const index = Math.min(this.startFailures, START_RETRY_SCHEDULE_MS.length) - 1
    const delayMs = START_RETRY_SCHEDULE_MS[index] ?? 0
    this.startRetryAt = delayMs > 0 ? failureAt + delayMs : undefined
    const line = `${hostStamp()} browser host start failed (attempt ${String(this.startFailures)}`
      + `${this.startFailures >= START_FAILURES_MAX ? ', giving up on immediate retries' : ''}): ${String(error)}`
      + `${delayMs > 0 ? ` — next attempt in ${formatDelay(delayMs)}` : ''}`
    process.stderr.write(`[dsh-browser host] ${line}\n`)
    appendHostLog(`${line}\n`)
  }

  private async start(): Promise<void> {
    // Listen on an ephemeral loopback port; the child connects back. The
    // server accepts exactly one connection: the child's. Any further
    // connection (a local process probing the port) is destroyed at once.
    const server = createServer(socket => {
      if (this.client !== undefined && this.client.isAttached()) {
        // A live child connection already exists — reject the extra one.
        socket.destroy()
        return
      }
      if (this.client !== undefined) {
        // The child's first connection arrived after the client was created.
        this.client.attach(socket)
        return
      }
      if (this.pendingSocket !== undefined) {
        // Only one connection may wait for the client; drop the older one.
        this.pendingSocket.destroy()
      }
      this.pendingSocket = socket
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, LOOPBACK_IPV4, () => resolve())
    })
    // A later server error (rare on a loopback ephemeral port) must not crash
    // the process; the client's fail path handles the actual recovery.
    server.on('error', error => {
      process.stderr.write(`[dsh-browser host] rpc server error: ${String(error)}\n`)
    })
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    this.server = server
    // Random per-spawn token: the child must prove knowledge of it (via
    // stdin hello) before any command is written to the socket.
    const token = randomBytes(24).toString('hex')
    this.client = new ElectronChildClient(
      this.hostMainPath,
      port,
      token,
      () => this.onChildExit(),
      action => this.userActionHandler?.(action),
      windowId => this.viewClosedHandler?.(windowId),
      this.spawnExecutable,
      this.ephemeralUserDataDir,
    )
    if (this.pendingSocket !== undefined) {
      this.client.attach(this.pendingSocket)
      this.pendingSocket = undefined
    }
    // dispose() can race this spawn (it may run while start() is suspended
    // between the listen and the client creation): re-check here so a host
    // that was torn down mid-start does not leak a child nobody will kill.
    if (this.disposed) {
      this.client.kill()
      this.client = undefined
      try { server.close() } catch { /* already closed */ }
      if (this.server === server) this.server = undefined
      throw new HostGoneError('browser host disposed')
    }
    // Wait for the child's connection + authentication + readiness ping. The
    // ping is queued until the hello authenticates, so a spoofed socket
    // never observes it.
    await withTimeout(this.client.call('ping'), READY_TIMEOUT_MS, 'browser host did not become ready')
  }

  /** The child died: tear down so the next use starts a fresh child. */
  private onChildExit(): void {
    // A disposed host still has to drop these: returning here left a child that had
    // already been replaced during a dispose race in no map at all, so nothing would
    // ever kill it. Only the restart is suppressed, not the cleanup.
    const wasDisposed = this.disposed
    if (!wasDisposed) process.stderr.write('[dsh-browser host] browser host gone; will restart on next use\n')
    // A child that started and then died is also a failed start, and it is the shape a crash
    // loop takes (the child comes up far enough to be pending on `ping`, then exits): count
    // it so the restart is spaced instead of attempted on every single tool call.
    if (!wasDisposed) this.noteStartFailure('the browser host process exited')
    // The cached `available()` answer came from the FILESYSTEM, so only a real attempt can
    // contradict it. A binary that stops being usable after the probe said yes — an
    // interrupted reinstall, a removed mount, a wiped cache — kept the provider advertised
    // as available for the rest of the process's life, because provider selection reads
    // that same cached yes; every later call then paid a doomed spawn. Both failure routes
    // (a spawn error, and a child that exits) arrive here, so this is the one place that
    // observes the loss, and it costs two stats on a path that is already failing.
    if (this.binaryIsGone()) this.forgetBinary()
    this.client = undefined
    this.server?.close()
    this.server = undefined
    this.pendingSocket?.destroy()
    this.pendingSocket = undefined
    this.readyPromise = undefined
    // Keep the views map: handles still resolve to ids, and
    // DeferredRemoteView re-materializes them against the fresh child on
    // their next use — sessions opened before the crash stay usable instead
    // of going stale (only the page state is lost).
  }

  createView(identity?: BrowserTabWireId): ElectronViewHandle {
    // The seam is synchronous; the provider uses the handle immediately, so
    // commands are deferred until the child is up and the view materialized.
    const id = identity ?? tabWireId({ owner: 'standalone', session: randomUUID(), tab: randomUUID() })
    readTabHandle(id)
    const view = new DeferredRemoteView(id, () => this.ensureView(id))
    this.views.set(id, view)
    return view
  }

  private async ensureView(id: string): Promise<RemoteView> {
    // A rebuild in flight during dispose() must not spawn a fresh child that
    // would then outlive the host (a zombie window nobody disposes).
    if (this.disposed) throw new HostGoneError('browser host disposed')
    await this.ready()
    // dispose() may have landed while the host was starting (ready() resolved
    // after dispose cleared its state): never materialize into a dead host.
    if (this.disposed) throw new HostGoneError('browser host disposed')
    const client = this.client
    if (client === undefined) throw new HostGoneError('browser host unavailable')
    // Re-send the window group before creating the view: the child routes the
    // view into its session's own window. Re-sending every materialization
    // also covers a child restart (the new child has no assignments yet).
    const group = this.groups.get(id)
    if (group !== undefined) {
      await client.call('groupView', { viewId: id, windowId: group.windowId, ...group.label !== undefined ? { label: group.label } : {} })
    }
    await client.call('createView', { viewId: id })
    // If the view was destroyed while the createView RPC was in flight, do
    // not re-insert a stale entry that would resurrect a dead child view.
    if (this.views.get(id) === undefined) {
      throw new Error('browser: view destroyed while starting')
    }
    const view = new RemoteView(id, client)
    this.views.set(id, view)
    return view
  }

  showView(handle: ElectronViewHandle, label?: string, options?: PresentOptions): void {
    // Fire-and-forget by design (visibility is best-effort), but a rejected
    // promise must not become an unhandled rejection (crash on Node >= 15).
    // The label (session/task id) rides along so the child can show it in the
    // window title — a human can then tell which task's page is visible.
    // `quiet` is only sent when it is on: the child's default is the documented
    // "present and raise" behaviour, so an old child keeps working either way.
    void this.ready()
      .then(() => this.client?.call('showView', {
        viewId: handle.id,
        ...label !== undefined ? { label } : {},
        ...options?.quiet === true ? { quiet: true } : {},
      }))
      .catch(() => { /* host unavailable */ })
  }

  /**
   * (Re)present a view and WAIT for the child to confirm it, so the provider
   * can dispatch CDP `Input.*` knowing the view has a display surface.
   *
   * Two things this fixes, both silent before:
   *  - showing a view that does not exist yet is a no-op in the child, so the
   *    view must be materialized first (a fresh tab's createView races the
   *    provider's showActive);
   *  - a view whose renderer was replaced by a navigation is "already
   *    visible" and therefore skipped by the child's flicker-avoidance fast
   *    path, leaving the new renderer without a surface.
   *
   * The barrier ping is meaningful because the child handles messages strictly
   * in order: its reply is queued behind the showView and so only arrives once
   * the visibility change has been applied.
   */
  async presentView(handle: ElectronViewHandle, label?: string, options?: PresentOptions): Promise<void> {
    await this.ready()
    const client = this.client
    if (client === undefined) throw new HostGoneError('browser host unavailable')
    // A view created after the last createView does not exist in the child yet.
    // ensureMaterialized also rebuilds it against a fresh child after a host
    // death, which is the path that used to leave sessions timing out forever.
    if (handle instanceof DeferredRemoteView) {
      await withTimeout(handle.ensureMaterialized(), PRESENT_TIMEOUT_MS, 'browser host did not materialize the view')
    }
    await withTimeout(
      client.call('showView', {
        viewId: handle.id,
        ...label !== undefined ? { label } : {},
        // `needSurface` tells the child this is the pre-input barrier: under quiet mode this
        // is the only presentation allowed to un-minimize a window, because Chromium drops
        // `Input.*` without a display surface. One line below in the child, and only read
        // there when `quiet` is set.
        ...options?.quiet === true ? { quiet: true, needSurface: true } : {},
      }),
      PRESENT_TIMEOUT_MS,
      'browser host did not confirm the view presentation',
    )
    await withTimeout(client.call('ping'), PRESENT_TIMEOUT_MS, 'browser host stopped answering')
  }

  /** Route a view into its session's own window (one window per session). */
  groupView(handle: ElectronViewHandle, windowId: string, label?: string): void {
    this.groups.set(handle.id, { windowId, ...label !== undefined ? { label } : {} })
    // Fire-and-forget: the child may not exist yet; ensureView re-sends the
    // group before every createView anyway.
    void this.ready()
      .then(() => this.client?.call('groupView', { viewId: handle.id, windowId, ...label !== undefined ? { label } : {} }))
      .catch(() => { /* host unavailable */ })
  }

  /** Register the provider's handler for user-initiated toolbar actions. */
  onUserAction(handler: (action: BrowserUserAction) => void): void {
    this.userActionHandler = handler
  }

  /** Register the provider's handler for windows the human closed. */
  onViewClosed(handler: (windowId: string) => void): void {
    this.viewClosedHandler = handler
  }

  /** Surface a failed user action to the child's toolbar (address bar etc.). */
  notifyUserActionError(windowId: string, message: string): void {
    void this.ready()
      .then(() => this.client?.call('userActionError', { windowId, message }))
      .catch(() => { /* host unavailable */ })
  }

  destroyView(handle: ElectronViewHandle): void {
    const view = this.views.get(handle.id)
    if (view === undefined) return
    this.views.delete(handle.id)
    void this.ready()
      .then(() => this.client?.call('destroyView', { viewId: handle.id }))
      .catch(() => { /* child already gone */ })
  }

  /** Shut the child and the RPC server down. */
  dispose(): void {
    this.disposed = true
    this.client?.kill()
    this.client = undefined
    this.server?.close()
    this.server = undefined
    this.pendingSocket?.destroy()
    this.pendingSocket = undefined
    this.readyPromise = undefined
    this.views.clear()
    if (this.ephemeralUserDataDir !== undefined) {
      const dir = this.ephemeralUserDataDir
      setTimeout(() => {
        try { rmSync(dir, { recursive: true, force: true }) } catch { /* best-effort cleanup */ }
      }, 600).unref?.()
    }
  }
}

/** A view handle that waits for child readiness before issuing commands. */
class DeferredRemoteView implements ElectronViewHandle {
  private materialized: Promise<RemoteView> | undefined
  readonly id: string
  private readonly materialize: () => Promise<RemoteView>
  constructor(
    id: string,
    materialize: () => Promise<RemoteView>,
  ) {
    this.id = id
    this.materialize = materialize
  }

  /**
   * Materialize once and cache: every operation on the same handle must
   * target the SAME child view (re-materializing would re-run createView and
   * duplicate the window). A FAILED materialization is reset so a later call
   * (e.g. after the host restarted) can retry instead of being poisoned.
   */
  private materializeOnce(): Promise<RemoteView> {
    if (this.materialized === undefined) {
      const pending = this.materialize()
      // Compare against the promise actually stored — the derived one — not against `pending`.
      // Storing `pending.catch(...)` and comparing `this.materialized === pending` compared two
      // different objects, so the test was never true and the reset never ran: a materialization
      // that failed with anything other than a HostGoneError (the child alive but not answering
      // a ping, say) poisoned the handle for good, and the retry the comment below promises was
      // unreachable.
      const guarded = pending.catch(error => {
        if (this.materialized === guarded) this.materialized = undefined
        throw error
      })
      this.materialized = guarded
    }
    return this.materialized
  }

  /**
   * Run one operation against this view's backing child, automatically
   * recovering from a dead host. The cached materialization is bound to the
   * child it was created on; once that child is gone (exited, crashed, or its
   * connection dropped — e.g. the DSH process that spawned it was restarted),
   * any further operation on the same handle would otherwise fail forever
   * with "browser host is not running". Instead: drop the cache, rebuild the
   * view against a freshly spawned child, and retry the operation exactly
   * once — so sessions that survive a host death self-heal on their FIRST
   * call after it, without a manual dsh_browser_reset with scope "session". Page-level errors
   * are never retried (the view itself is fine).
   */
  private async withRecovery<T>(op: (view: RemoteView) => Promise<T>): Promise<T> {
    try {
      const view = await this.materializeOnce()
      return await op(view)
    } catch (error) {
      // A host that failed to load is not a transient view death; retrying the same
      // broken child would only repeat the load error (and hide its diagnostics in a
      // second spawn). Other HostGoneErrors still self-heal on the next call.
      if (!(error instanceof HostGoneError) || error instanceof HostStartError) throw error
      // The backing child is gone: a retry on the same materialization can
      // never succeed. Rebuild against a fresh child and retry once; a second
      // failure (fresh host also failing to start) surfaces to the caller.
      this.materialized = undefined
      const fresh = await this.materializeOnce()
      return op(fresh)
    }
  }

  async sendCommand(method: string, params?: Record<string, unknown>, options?: CommandOptions): Promise<Record<string, unknown>> {
    return this.withRecovery(view => view.sendCommand(method, params, options))
  }

  async getNetworkHistory(options?: { readonly reset?: boolean }): Promise<readonly CdpNetworkHistoryEntry[]> {
    return this.withRecovery(view => view.getNetworkHistory(options))
  }

  async download(url: string, savePath: string): Promise<BrowserDownloadNetworkEvidence | void> {
    return this.withRecovery(view => view.download(url, savePath))
  }

  async capture(opts?: ScreenshotOptions): Promise<{ base64: string; mime: string }> {
    return this.withRecovery(view => view.capture(opts))
  }

  async focus(options?: PresentOptions): Promise<void> {
    return this.withRecovery(view => view.focus(options))
  }

  async flushAuth(): Promise<ExportedCookie[]> {
    return this.withRecovery(view => view.flushAuth())
  }

  async restoreAuth(cookies: ExportedCookie[]): Promise<number> {
    return this.withRecovery(view => view.restoreAuth(cookies))
  }

  /** Materialize this view in the child (no-op when already there). */
  async ensureMaterialized(): Promise<void> {
    await this.withRecovery(async () => undefined)
  }
}

/** Reject a promise if it does not settle within the budget. */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return withTimeoutShared(promise, ms, () => new Error(`${message} (${ms}ms)`))
}

/** Default host-main path relative to this module's build output. */
export function defaultHostMainPath(): string {
  return fileURLToPath(new URL('./host-main.js', import.meta.url))
}

/**
 * Test/diagnostic hooks (mirrors tool-browser's `internals` convention).
 * `isBareElectron` is the packaged-app discriminator behind the host-reuse
 * steps; `resolveElectronPath` is the full resolution order.
 */
export const internals = {
  ...electronPathInternals,
}
