import { PATH_NAMES, INSTALL_LOCATIONS } from '../../assets/browser-products.mjs'
import { CARRIER_CALL_TIMEOUT_MS, cdpVersionUrl, CDP_DEFAULT_ATTACH_PORT, CDP_ATTACH_PROBE_TIMEOUT_MS } from '../../assets/browser-policy.mjs'
/**
 * Drive the browser the user already has (Chrome / Edge / any Chromium) instead of
 * the Electron we ship — the same approach Codex Browser Use takes.
 *
 * WHY
 * The bundled Electron is a private copy with its own profile, so it can never see
 * the logins the user already has in Chrome, and on a managed machine the user may
 * simply prefer their own browser. Launching their browser with a *separate*
 * `--user-data-dir` gives us a real Chromium we can drive over CDP without touching
 * their everyday profile, bookmarks or windows: nothing of theirs is opened, locked
 * or modified, and closing us never closes them.
 *
 * HOW
 * Chromium exposes CDP on `--remote-debugging-port=0`, and writes the port it chose
 * into `<profile>/DevToolsActivePort`. That file is the discovery mechanism — no
 * port guessing, no collisions. From there everything is CDP over one WebSocket:
 * `Target.createTarget` makes a page, `Target.attachToTarget` (flattened) gives a
 * session for it, and the plugin's commands ride that session. Node 22 ships a global
 * `WebSocket`, so this needs no dependency at all.
 *
 * WHAT IT IMPLEMENTS
 * The same `ElectronBrowserViewHost` seam as the self-hosted and sidebar hosts, so
 * the provider, the tools, history, the cursor and teardown rules are unchanged —
 * only the carrier differs.
 * @module dsh-browser/browser-electron/system-browser
 */

import { readFileSync, rmSync, statSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { acquireProfileLease, type ProfileLease } from './profile-lease.ts'
import { watchForeground, type ForegroundEvent, type ForegroundWatch, type ForegroundWatcher } from './foreground-watch.ts'
import { BrowserProcessOwnership, type ProcessOwnershipOptions } from './process-ownership.ts'
// Type-only carrier vocabulary; the settings contract owns the persisted values.
import type { HeadlessMode } from './system-browser-types.ts'
import { oneShotHeadlessCli } from './headless-cli.ts'
import type { BrowserChannel as SettingsBrowserChannel } from '../browser/settings.ts'

/**
 * How long a killed browser is given to actually exit before the launch proceeds.
 *
 * `kill()` only sends the signal — on Windows it is TerminateProcess, which is asynchronous —
 * and the browser may hold this profile's singleton lock for a while afterwards. Spawning
 * immediately meant the replacement saw a live instance, handed its command line over and
 * exited, and that exit was reported as a bad browser path.
 */
export const EXIT_GRACE_MS = 3_000
/**
 * How long a browser is given to close itself after being asked, before it is killed.
 *
 * Long enough for Chrome to flush its profile, which is what keeps the next launch from reading
 * the profile as crashed and offering a session restore. Deliberately not the same knob as
 * {@link EXIT_GRACE_MS}: that one waits for a browser to die because a NEW one cannot start until
 * it does, this one merely prefers a graceful exit to a kill.
 */
export const CLOSE_GRACE_MS = 6_000

/**
 * Ceiling on one attempt to ask a discovered CDP port who it is.
 *
 * The launch loop below polls: it reads `DevToolsActivePort`, tries `/json/version` on the port
 * inside it, and waits 250 ms between attempts under a 30 s deadline. An unbounded fetch can
 * park inside one iteration for the whole budget, so a bound is needed — but it has to be
 * small enough that the loop still behaves like a loop.
 *
 * The usual case is NOT a slow answer, it is NO answer: a browser that has written the file but
 * is not listening yet refuses the connection instantly, and that immediacy is what lets the
 * loop spin. Any timeout added here is paid on every iteration in which the port is not ready,
 * so an earlier attempt at this used 2000 ms — eight times the poll interval — and cut the
 * attempts available in the budget from roughly 120 to 15. This value is the same size as the
 * interval, so a worst-case iteration costs 500 ms and the budget still affords ~60 attempts.
 */
export const PORT_PROBE_MS = 250

/**
 * Starts a browser process and returns a handle to it.
 *
 * Injectable so tests can supply something that speaks CDP — the seam a recovery test needs
 * and could not have while the launch was hardcoded to a stub that rejects Chromium's args.
 * @param path - the executable to run.
 * @param args - its arguments.
 * @returns the child process.
 */
export type BrowserLauncher = (path: string, args: readonly string[]) => ReturnType<typeof spawn>

export interface SystemBrowserLaunchDiagnostic {
  cleanup?: 'ownership-unverified'
  stderrTail: string
  exitCode: number | null
  signal: string | null
  devToolsActivePortPresent: boolean
}

export function diagnosticTail(value: string): string {
  return value.replace(/\b(?:https?|wss?):\/\/[^\s]+/giu, '[URL redacted]')
    .replace(/\b(authorization|cookie|password|token|secret)(\s*[:=]\s*)[^\r\n]+/giu, '$1$2[redacted]')
    .replace(/\bBearer\s+[^\s]+/giu, 'Bearer [redacted]')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, '')
    .split('\n').slice(-12).join('\n').slice(-2048)
}

/** The real launcher: retain stderr for bounded launch diagnostics. */
export const defaultLauncher: BrowserLauncher = (path, args) =>
  spawn(path, [...args], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: false })
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { CommandOptions, ElectronBrowserViewHost, ElectronViewHandle, QuietRevealOptions } from './provider.ts'
import type { CarrierPage } from '../browser/types.ts'
import { readTabHandle, resolveSessionHandle, resolveTabHandle, sessionWireId, tabWireId, type BrowserSessionWireId, type BrowserTabWireId } from '../browser/handles.ts'

/** Which browser the user asked for. */
export type BrowserChannel = SettingsBrowserChannel

/** A resolved browser installation. */
export interface DetectedBrowser {
  /** Which product this is. */
  readonly kind: 'chrome' | 'edge' | 'brave'
  /** Absolute path to the executable. */
  readonly path: string
}

/**
 * Whether a browser's self-reported product name is one this carrier could have launched.
 *
 * `edg`, not `edge`: Edge reports itself as `Edg/155.0.4283.45`, both over HTTP and over the
 * protocol. Testing for the full word rejected a live Edge that had just been started, so the
 * call failed with the hand-off error this check was added to prevent — while the browser was
 * running the whole time, answering on its own port.
 * @param product - the product string a browser reports about itself.
 */
export function isBrowserProduct(product: unknown): boolean {
  return typeof product === 'string' && /chrome|chromium|edg/i.test(product)
}

/**
 * Whether this process has somewhere to draw a window.
 *
 * The same test Chromium makes: with neither `DISPLAY` nor `WAYLAND_DISPLAY` set it cannot open a
 * window and exits with "could not connect to display". Declared here because display detection is a carrier-launch fact,
 * not part of the settings document contract.
 * @param env - the environment to inspect; defaults to the current process.
 * @returns true when a display is advertised.
 */
export function hasDisplay(env: NodeJS.ProcessEnv = process.env): boolean {
  // Windows and macOS use neither variable, and always have a window server.
  if (process.platform === 'win32' || process.platform === 'darwin') return true
  return (env.DISPLAY ?? '') !== '' || (env.WAYLAND_DISPLAY ?? '') !== ''
}

/**
 * Resolve `auto` into a concrete decision, and say why.
 *
 * Chromium refuses to start without a display: with neither `DISPLAY` nor `WAYLAND_DISPLAY` set it
 * exits at once with "could not connect to display", and the caller sees only "exited immediately
 * after launch (exit code 1)". That is the ordinary state of a systemd service, a container, and an
 * SSH-only server — the deployment where a server-side browser is most useful, and the one reported
 * as issue #32: every `dsh_browser_*` call failed, with nothing in the message pointing at the
 * display.
 *
 * `auto` therefore launches headless when there is no display, and also in the one-shot headless
 * CLI: that process may still inherit the desktop VM's DISPLAY, but no person is watching that
 * display. Desktop and sidebar users keep the visible window they expect. An environment override
 * wins over the setting so an operator can fix a running deployment without editing settings:
 * `DSH_BROWSER_HEADLESS=1` forces headless, `=0` forces a window.
 * @param mode - the configured mode.
 * @param env - the environment to inspect; defaults to the current process.
 * @param argv - the process arguments to inspect; defaults to the current process.
 * @returns whether to launch headless, and a one-line reason for the log.
 */
export function resolveLaunchMode(
  mode: HeadlessMode,
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): { readonly headless: boolean; readonly why: string } {
  const override = env.DSH_BROWSER_HEADLESS
  if (override === '1' || override === 'true') return { headless: true, why: 'DSH_BROWSER_HEADLESS' }
  if (override === '0' || override === 'false') return { headless: false, why: 'DSH_BROWSER_HEADLESS' }
  if (mode === 'headless') return { headless: true, why: 'browser.headless = headless' }
  if (mode === 'windowed') return { headless: false, why: 'browser.headless = windowed' }
  if (oneShotHeadlessCli(argv)) return { headless: true, why: 'the one-shot headless CLI has no browser display surface' }
  const display = hasDisplay(env)
  return display
    ? { headless: false, why: 'a display is available' }
    : { headless: true, why: 'no DISPLAY or WAYLAND_DISPLAY' }
}

/**
 * Whether a target URL is one of the blanks a browser opens by itself.
 *
 * Deliberately narrow: `about:blank` and Chrome's own new-tab pages, and nothing else. A wider
 * test ("has no path", "starts with chrome://") would sooner or later match a page the user is
 * reading, and the caller closes what this returns.
 * @param url - the target's reported URL.
 */
export function isBlankUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false
  return url === 'about:blank'
    || url.startsWith('chrome://newtab')
    || url.startsWith('chrome://new-tab-page')
}

/**
 * Whether a page is browser chrome rather than user content.
 *
 * Used only for ATTACHMENT choice, never for closing. It is deliberately broader than
 * {@link isBlankUrl}: chrome://settings is not a page automation should silently take over,
 * while a loose blank-only rule would count it as user content and block single-page attach.
 */
export function isInternalTargetUrl(url: unknown): boolean {
  if (typeof url !== 'string' || url === '') return true
  return url.startsWith('about:')
    || url.startsWith('chrome://')
    || url.startsWith('edge://')
    || url.startsWith('chrome-extension://')
    || url.startsWith('devtools://')
}

export function expandLocation(location: string, env: NodeJS.ProcessEnv): string {
  return location.replace(/%([^%]+)%/g, (whole, name: string) =>
    env[name] ?? env[name.toUpperCase()] ?? env[name.toLowerCase()] ?? whole)
}

/**
 * Find an executable by name on PATH.
 *
 * PATH is read from the supplied environment rather than the process's own, so the
 * detection stays testable. On Windows a bare name needs its extension; elsewhere
 * the launcher is the file itself.
 * @param names - candidate launcher names, in preference order.
 * @param env - the environment to read PATH from.
 * @param platform - the platform whose PATH and extension conventions apply.
 * @returns the first existing absolute path, or undefined.
 */
export function findOnPath(names: readonly string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  // Windows spells it Path as often as PATH; the separator differs too.
  const raw = env.PATH ?? env.Path ?? env.path ?? ''
  const separator = platform === 'win32' ? ';' : ':'
  const directories = raw.split(separator).map(entry => entry.trim()).filter(entry => entry !== '')
  const suffixes = platform === 'win32' ? ['.exe', '.cmd', ''] : ['']
  for (const name of names) {
    for (const directory of directories) {
      for (const suffix of suffixes) {
        const candidate = join(directory, `${name}${suffix}`)
        if (existsSync(candidate)) return candidate
      }
    }
  }
  return undefined
}

/**
 * Find an installed Chromium browser.
 *
 * `auto` prefers Chrome, then Edge, then Brave — the order reflects how likely each
 * is to be the browser a user actually chose rather than one the system shipped.
 * Each candidate is looked up in three places, most specific first: an explicit
 * environment override, then PATH, then the platform's conventional install
 * locations. PATH comes before the fixed paths because it is what actually reflects
 * how the browser was installed.
 * @param channel - the configured choice; `bundled` / `electron` never resolve to a system browser.
 * @param env - environment lookup, injected so tests need no real machine.
 * @param platform - the platform to use conventions for; injected for the same reason.
 * @returns the detected browser, or undefined when the choice is unavailable.
 */
export function detectBrowser(
  channel: BrowserChannel,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): DetectedBrowser | undefined {
  if (channel === 'bundled' || channel === 'electron' || channel === 'sidebar') return undefined
  const order: DetectedBrowser['kind'][] = channel === 'auto' ? ['chrome', 'edge', 'brave'] : [channel as DetectedBrowser['kind']]
  for (const kind of order) {
    const fromEnv = (kind === 'chrome' ? env.DSH_BROWSER_CHROME_PATH : kind === 'edge' ? env.DSH_BROWSER_EDGE_PATH : undefined)
    if (fromEnv !== undefined && fromEnv !== '' && existsSync(fromEnv)) return { kind, path: fromEnv }
    const onPath = findOnPath(PATH_NAMES[kind]?.[platform] ?? [], env, platform)
    if (onPath !== undefined) return { kind, path: onPath }
    for (const raw of INSTALL_LOCATIONS[kind]?.[platform] ?? []) {
      const candidate = expandLocation(raw, env)
      if (existsSync(candidate)) return { kind, path: candidate }
    }
  }
  return undefined
}

/**
 * Everything that was checked for one product, for reporting a miss.
 *
 * Detection returns undefined with no explanation, which left the caller able to say
 * only "not found". This gives the user the actual list so they can see whether the
 * plugin looked somewhere their browser is not.
 * @param kind - the product to describe.
 * @param platform - the platform whose names and locations apply.
 * @returns the launcher names (as PATH lookups) and the fixed locations checked.
 */
export function searchSummary(
  kind: DetectedBrowser['kind'],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const onPath = (PATH_NAMES[kind]?.[platform] ?? []).map(name => `${name} (on PATH)`)
  // Expanded, so the report names the location that was actually tested rather than a template
  // the user cannot paste into a file manager.
  const located = (INSTALL_LOCATIONS[kind]?.[platform] ?? []).map(entry => expandLocation(entry, env))
  return [...onPath, ...located]
}

/**
 * Where quiet mode first parks its window: past ordinary displays while staying under Win32's
 * 16-bit signed coordinate ceiling (32767 physical pixels) even at 125%-300% DPI scaling. Any
 * ultra-wide multi-monitor overlap is pushed further out by {@link clearDisplays}.
 */
export const QUIET_PARK = { left: 10000, top: 0, width: 1280, height: 800 } as const
export const QUIET_PARK_GAP = 200
export const QUIET_PARK_LEFT_TOLERANCE = 2000
export const QUIET_PARK_TOP_TOLERANCE = 256
export const QUIET_REVEAL_INSET = 40
export const QUIET_FRONT_SLACK = 16

export interface QuietFront { readonly client: CdpClient; readonly session: string; readonly targetId: string }

export interface WindowGeometry { readonly sl: number; readonly st: number; readonly sw: number; readonly sh: number; readonly x: number; readonly y: number; readonly ow: number; readonly oh: number; readonly hidden: boolean }

/** The display the page's window is on (or nearest to), the window's outer rectangle, and whether the page is hidden. */
export async function windowGeometry(client: CdpClient, sessionId: string): Promise<WindowGeometry | undefined> {
  const out = await client.send('Runtime.evaluate', {
    expression: '({ sl: screen.availLeft, st: screen.availTop, sw: screen.availWidth, sh: screen.availHeight, x: screenX, y: screenY, ow: outerWidth, oh: outerHeight, hidden: document.visibilityState === "hidden" })',
    returnByValue: true,
  }, sessionId) as { result?: { value?: WindowGeometry } } | undefined
  const g = out?.result?.value
  return g !== undefined && [g.sl, g.st, g.sw, g.sh, g.x, g.y, g.ow, g.oh].every(n => typeof n === 'number') ? g : undefined
}

/** One CDP connection to a browser-level WebSocket, with flattened sessions. */
export class CdpClient {
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  private readonly ready: Promise<void>
  readonly destroyedTargets = new Set<string>()
  headless = false

  /**
   * @param url - the browser's `webSocketDebuggerUrl`.
   */
  constructor(url: string) {
    // Node 22 provides WebSocket globally; no dependency is added for this.
    const socket = new WebSocket(url)
    this.socket = socket
    this.ready = new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve())
      socket.addEventListener('error', () => reject(new Error('dsh-builtin-browser: could not reach the browser over CDP')))
    })
    socket.addEventListener('message', event => this.onMessage(String((event as MessageEvent).data)))
    socket.addEventListener('close', () => this.fail(new Error('dsh-builtin-browser: the browser closed the CDP connection')))
  }

  private readonly socket: WebSocket

  /**
   * Resolve once the socket is open.
   *
   * Bounded on purpose. `ready` settles on the socket's own `open` or `error` events, and
   * a connection that is dropped by something in between may deliver neither — in which
   * case an unbounded await here would hang the tool call forever, because the caller's
   * own deadline is only checked between polls and this await happens inside one of them.
   * @returns when the handshake completed.
   */
  /**
   * Whether the socket is still usable.
   *
   * A dropped connection is not reported to the caller of send(); the pending command
   * would simply never complete. Asking the socket directly is what lets a cached client
   * be discarded instead of reused, which is the difference between a restart and a 30s
   * hang on every subsequent call.
   * @returns true while the socket is open.
   */
  isAlive(): boolean {
    return this.socket.readyState === WebSocket.OPEN
  }

  async whenReady(deadline = Date.now() + CARRIER_CALL_TIMEOUT_MS): Promise<void> {
    const timeoutMs = Math.max(1, deadline - Date.now())
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        this.ready,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(`dsh-builtin-browser: the browser did not complete the CDP handshake within ${timeoutMs / 1000}s`)),
            timeoutMs,
          )
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  async whenClosed(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return
    await new Promise<void>(resolve => this.socket.addEventListener('close', () => resolve(), { once: true }))
  }

  /**
   * Send one CDP command, optionally on an attached session.
   * @param method - the CDP method.
   * @param params - its parameters.
   * @param sessionId - the flattened session to target, when this is a page command.
   * @returns the CDP result.
   */
  async send(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs = CARRIER_CALL_TIMEOUT_MS): Promise<unknown> {
    // Fail fast and say why. Waiting out the timeout on a closed socket produced
    // only "timed out", which reads as a slow page and hides the real cause.
    if (!this.isAlive()) {
      throw new Error('dsh-builtin-browser: the browser connection is closed (the browser window was probably closed); the next command will start it again')
    }
    await this.ready
    const id = this.nextId++
    const message = { id, method, ...params !== undefined ? { params } : {}, ...sessionId !== undefined ? { sessionId } : {} }
    return await new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.socket.send(JSON.stringify(message))
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`dsh-builtin-browser: ${method} timed out`))
      }, timeoutMs).unref?.()
    })
  }

  /** Close the socket. */
  close(): void {
    try { this.socket.close() } catch { /* already closed */ }
  }

  /** Route one CDP message to its waiter. */
  private readonly eventListeners = new Set<(method: string, params: unknown) => void>()

  /** Receive the browser's own CDP events (those without a command id). */
  onEvent(listener: (method: string, params: unknown) => void): void { this.eventListeners.add(listener) }

  private onMessage(raw: string): void {
    let message: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message?: string } }
    try { message = JSON.parse(raw) } catch { return }
    if (message.id === undefined) {
      const targetId = message.method === 'Target.targetDestroyed' ? (message.params as { targetId?: unknown } | undefined)?.targetId : undefined
      if (typeof targetId === 'string') this.destroyedTargets.add(targetId)
      if (typeof message.method === 'string') for (const listener of this.eventListeners) listener(message.method, message.params)
      return
    }
    const entry = this.pending.get(message.id)
    if (entry === undefined) return
    this.pending.delete(message.id)
    if (message.error !== undefined) entry.reject(new Error(`dsh-builtin-browser: CDP error: ${message.error.message ?? 'unknown'}`))
    else entry.resolve(message.result)
  }

  /** Fail everything in flight. */
  private fail(error: Error): void {
    const pending = [...this.pending.values()]
    this.pending.clear()
    for (const entry of pending) entry.reject(error)
  }
}

/** A system browser driven over CDP, presented as a browser view host. */
