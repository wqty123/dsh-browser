import { DEFAULT_OPERATION_TIMEOUT_MS } from '../../assets/browser-policy.mjs'
import type { RawCaptureResult } from '../browser-reference/page-script.ts'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ExecutionAuthority } from '../compat/execution-authority.ts'
import type { DocumentIdentity } from './document-readiness.ts'
import type { BrowserExecuteRequest, BrowserExecuteResult, BrowserHistoryEntry, BrowserOperationJournal, BrowserSessionId, ExportedCookie } from '../browser/types.ts'
import { SessionOperationJournal } from '../browser/session-journal.ts'
import { BrowserError } from '../browser/types.ts'
import type { BrowserTabWireId } from '../browser/handles.ts'
import type { CarrierPage, CarrierLossReason } from '../browser/types.ts'
import type { BrowserReferenceTarget } from '../browser-reference/types.ts'

export const PROVIDER_TIMEOUTS = Object.freeze({
  evaluation: 3_000,
  interaction: 5_000,
  lookup: 10_000,
  action: 15_000,
  prepare: DEFAULT_OPERATION_TIMEOUT_MS + 1_000,
  download: 60_000,
})

/** Stable provider id registered with `ctx.browser`. */
export const ELECTRON_BROWSER_PROVIDER_ID = 'electron'

import type {
  BrowserUserAction,
  CdpCookie,
  CdpEvaluateParams,
  CommandOptions,
  ElectronBrowserProviderConfig,
  ElectronBrowserViewHost,
  ElectronViewHandle,
  Session,
  Tab,
} from './provider-types.ts'

export * from './provider-types.ts'

function sizedBox(candidate: unknown): { width: number; height: number } | undefined {
  if (typeof candidate !== 'object' || candidate === null) return undefined
  const box = candidate as { width?: unknown; height?: unknown; clientWidth?: unknown; clientHeight?: unknown }
  const width = typeof box.width === 'number' ? box.width : box.clientWidth
  const height = typeof box.height === 'number' ? box.height : box.clientHeight
  if (typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0) {
    return { width, height }
  }
  return undefined
}

export function layoutSize(metrics: Record<string, unknown>): { width: number; height: number; viewportHeight: number; viewportWidth: number } | undefined {
  const pick = (candidates: readonly unknown[]): { width: number; height: number } | undefined => {
    for (const candidate of candidates) {
      const box = sizedBox(candidate)
      if (box !== undefined) return box
    }
    return undefined
  }
  const content = pick([metrics.cssContentSize, metrics.contentSize])
  const viewport = pick([metrics.cssLayoutViewport, metrics.layoutViewport])
  if (content === undefined) return undefined
  return { width: content.width, height: content.height, viewportHeight: viewport?.height ?? content.height, viewportWidth: viewport?.width ?? content.width }
}

/**
 * The raster scale of a CDP screenshot, inferred from the metric pair CDP already provides:
 * non-`css*` boxes are device pixels while `css*` boxes are CSS pixels. Chromium multiplies
 * `clip.scale` by this factor when it writes the bitmap, so image pixel caps need the ratio even
 * though layout math itself is in CSS pixels. Width and height can differ by a rounding fraction;
 * their average is the scale, with 1 as the safe answer when the pair is unavailable.
 */
export function layoutDeviceScale(metrics: Record<string, unknown>): number {
  const css = sizedBox(metrics.cssLayoutViewport) ?? sizedBox(metrics.cssVisualViewport)
  const device = sizedBox(metrics.layoutViewport) ?? sizedBox(metrics.visualViewport)
  if (css === undefined || device === undefined) return 1
  const byWidth = device.width / css.width
  const byHeight = device.height / css.height
  if (!Number.isFinite(byWidth) || !Number.isFinite(byHeight) || byWidth <= 0 || byHeight <= 0) return 1
  return (byWidth + byHeight) / 2
}

/**
 * Browser zoom as CDP reports it: the ratio from CSS pixels to the device-independent pixels
 * that `Page.captureScreenshot`'s clip uses. At 100% the units coincide; at 90% one CSS pixel
 * is 0.9 DIPs, so passing a CSS width directly would capture too wide a region.
 */
export function layoutCssZoom(metrics: Record<string, unknown>): number {
  for (const candidate of [metrics.cssVisualViewport, metrics.visualViewport]) {
    if (typeof candidate !== 'object' || candidate === null) continue
    const zoom = (candidate as { zoom?: unknown }).zoom
    if (typeof zoom === 'number' && Number.isFinite(zoom) && zoom > 0) return zoom
  }
  return 1
}

/**
 * Map CDP cookies onto the shape `dsh_browser_auth` exports.
 *
 * CDP reports a cookie as domain + path rather than a URL, and in seconds rather than
 * milliseconds, so both are converted. Entries missing a name, value or domain are
 * dropped rather than exported as broken cookies the caller cannot restore.
 * @param raw - the `cookies` array from a CDP response, of unknown shape.
 * @returns the mappable cookies.
 */
export function toExportedCookies(raw: unknown): ExportedCookie[] {
  if (!Array.isArray(raw)) return []
  const out: ExportedCookie[] = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue
    const cookie = entry as CdpCookie
    // An empty domain is as unusable as a missing one: it cannot form a cookie URL, so
    // exporting it would hand the caller something that fails to restore.
    if (typeof cookie.name !== 'string' || cookie.name === '') continue
    if (typeof cookie.value !== 'string') continue
    if (typeof cookie.domain !== 'string' || cookie.domain === '') continue
    const path = typeof cookie.path === 'string' && cookie.path !== '' ? cookie.path : '/'
    // A leading dot means "this domain and its subdomains"; a cookie URL must not keep it.
    const host = cookie.domain.replace(/^\./, '')
    out.push({
      url: `${cookie.secure === true ? 'https' : 'http'}://${host}${path}`,
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path,
      ...cookie.secure === true ? { secure: true } : {},
      ...cookie.httpOnly === true ? { httpOnly: true } : {},
      ...typeof cookie.expires === 'number' && cookie.expires > 0 ? { expirationDate: cookie.expires } : {},
    })
  }
  return out
}

/**
 * Map an exported cookie onto the fields `Storage.setCookies` expects.
 *
 * An exported cookie may carry only a URL, so the domain and path are recovered from it
 * when they are absent; without either, CDP cannot place the cookie and it is skipped.
 * @param cookie - the cookie to convert.
 * @returns the CDP cookie, or undefined when it lacks a usable domain.
 */
export function toCdpCookie(cookie: ExportedCookie): Record<string, unknown> | undefined {
  let domain = cookie.domain
  let path = cookie.path
  if (domain === undefined || domain === '') {
    try {
      const parsed = new URL(cookie.url)
      domain = parsed.hostname
      if (path === undefined || path === '') path = parsed.pathname === '' ? '/' : parsed.pathname
    } catch {
      return undefined
    }
  }
  if (typeof domain !== 'string' || domain === '') return undefined
  return {
    name: cookie.name,
    value: cookie.value,
    domain,
    path: path === undefined || path === '' ? '/' : path,
    ...cookie.secure === true ? { secure: true } : {},
    ...cookie.httpOnly === true ? { httpOnly: true } : {},
    ...typeof cookie.expirationDate === 'number' ? { expires: cookie.expirationDate } : {},
  }
}

/** CDP method for runtime evaluation (the execute path). */
export const CDP_RUNTIME_EVALUATE = 'Runtime.evaluate'

/** CDP method for navigation. */
export const CDP_PAGE_NAVIGATE = 'Page.navigate'

/** Named-key table for `key()`: CDP key/code names + Windows virtual key codes. */
export const KEY_SPECS: Readonly<Record<string, { readonly key: string; readonly code: string; readonly vk: number; readonly text?: string }>> = {
  // `text` is what makes a key produce CHARACTER INPUT rather than only a key event, and form
  // submission depends on the character: pressing Enter in a text field submits the form because
  // the browser processes a carriage return, not because a key went down. Without `text` the event
  // still reaches the page, a `keydown` listener still fires, and nothing happens — reported as
  // issue #36, where `requestSubmit()` worked and this did not.
  //
  // The same omission is why Space used to pass only its key event; that one was already fixed and
  // is the reason the table has a `text` column at all.
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  // Space is the one printable key: CDP needs `text` on the keyDown for the
  // character to land in a focused input; without it the key only scrolls.
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
}

/** Supported key names, exported for the tool's enum and error messages. */
export const BROWSER_KEY_NAMES: readonly string[] = Object.keys(KEY_SPECS)

/**
 * Localized names a system Downloads folder may carry, in probe order: the
 * English default first, then the Chinese spellings — a zh-CN desktop calls
 * the folder `下载`, a zh-TW one `下載`, and neither is `Downloads`.
 */
export const DOWNLOAD_DIR_NAMES: readonly string[] = ['Downloads', '下载', '下載']

/**
 * Resolve the default download directory when the config names none: an
 * existing `XDG_DOWNLOAD_DIR` wins (the freedesktop standard, which is what a
 * localized Linux desktop writes), then the first localized `Downloads` folder
 * that exists under the home directory, and finally the English name — created
 * on first use — when none exists yet.
 * @returns the absolute default download directory.
 */
export function defaultDownloadDir(): string {
  const xdg = process.env.XDG_DOWNLOAD_DIR
  if (typeof xdg === 'string' && xdg !== '' && existsSync(xdg)) return xdg
  for (const name of DOWNLOAD_DIR_NAMES) {
    const candidate = join(homedir(), name)
    if (existsSync(candidate)) return candidate
  }
  return join(homedir(), DOWNLOAD_DIR_NAMES[0] ?? 'Downloads')
}

/**
 * Extra time the transport gets over an in-page locate script's own budget: the
 * script polls for `timeoutMs` and answers only afterwards, so the outer wait
 * must outlast it or its generic timeout hides the in-page reason.
 */
export const TARGET_SCRIPT_GRACE_MS = 2_000

/**
 * Longest a single in-page wait may hold one `Runtime.evaluate` open. The desktop sidebar's bridge
 * gives every CDP command 15 s and then refuses the guest for good, because a renderer command cannot
 * be cancelled; a locate or scrape that polled its whole caller budget inside one evaluate (15 s on
 * Baidu) crossed that limit while the page was healthy. Longer budgets are polled in slices instead.
 */
export const PAGE_POLL_SLICE_MS = 3_000

/**
 * The next in-page poll slice before `deadline`: `last` when it reaches the deadline, so only that
 * slice reports a miss and earlier ones answer `{ pending: true }` for the caller to poll again.
 */
export function pagePollSlice(deadline: number): { readonly sliceMs: number; readonly last: boolean } {
  const remaining = Math.max(0, deadline - Date.now())
  return remaining <= PAGE_POLL_SLICE_MS ? { sliceMs: remaining, last: true } : { sliceMs: PAGE_POLL_SLICE_MS, last: false }
}

/** Abortable sleep used by the settle loop. */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => { clearTimeout(timer); resolve() }
    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Bound a promise so a wedged CDP call surfaces as an error instead of
 * hanging the tool call forever. The caller's signal, when provided, wins
 * over the timeout if it fires first.
 * @param promise - the operation to bound.
 * @param ms - the timeout budget.
 * @param signal - optional caller signal.
 * @param message - the timeout error message.
 * @returns the promise's value, or a rejected promise on timeout/abort.
 */
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  signal: AbortSignal | undefined,
  message: string,
  onCancel?: (timedOut: boolean) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      // A fired timeout must also release the abort listener; { once: true }
      // only releases it on the next abort, which may never come.
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      const error = new Error(message)
      error.name = 'TimeoutError'
      reject(error)
      // Best-effort interrupt of the underlying CDP call (see onCancel).
      onCancel?.(true)
    }, ms)
    const finish = (fn: () => void): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = (): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'))
      onCancel?.(false)
    }
    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => finish(() => resolve(value)),
      error => finish(() => reject(error)),
    )
  })
}

/**
 * Run a `Runtime.evaluate` through a view handle and normalize the result.
 * Shared by execute, snapshot, content, and internal URL reads.
 * @param handle - the view handle to evaluate in.
 * @param expression - the JS expression.
 * @param signal - optional abort signal; a fired signal rejects the call.
 */
/** Viewport point a target script reported, when it reported one. */
export function scriptPoint(out: Record<string, unknown> | undefined): { x: number; y: number } | undefined {
  const point = out?.__point as { x?: unknown; y?: unknown } | undefined
  const x = Number(point?.x)
  const y = Number(point?.y)
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : undefined
}

/** Command options that make the operation's own deadline visible to the carrier transport. */
export function operationCommandOptions(timeoutMs: number, signal?: AbortSignal): CommandOptions {
  return { deadline: Date.now() + timeoutMs, ...signal === undefined ? {} : { signal } }
}

export async function handleSendEvaluate(
  handle: ElectronViewHandle,
  expression: string,
  signal?: AbortSignal,
  options?: CommandOptions,
): Promise<BrowserExecuteResult> {
  signal?.throwIfAborted()
  const result = await handle.sendCommand(CDP_RUNTIME_EVALUATE, {
    expression,
    returnByValue: true,
    awaitPromise: true,
  } satisfies CdpEvaluateParams, options)
  if (result.exceptionDetails !== undefined) {
    const detail = result.exceptionDetails as { text?: string; exception?: { description?: string } }
    return { ok: false, exception: detail.exception?.description ?? detail.text ?? 'unknown exception' }
  }
  return { ok: true, value: (result.result as { value?: unknown } | undefined)?.value ?? null }
}

/** One cross-origin OOPIF target discovered for a page. */
export interface CdpFrameContext {
  readonly targetId: string
  readonly frameId: string
  readonly url: string
  readonly origin: string
  readonly parentTargetId?: string
  readonly parentFrameId?: string
}

interface CdpTargetInfoWire {
  readonly targetId?: string
  readonly type?: string
  readonly url?: string
  readonly parentId?: string
  readonly parentFrameId?: string
}

interface CdpFrameTreeWire {
  readonly frame?: { readonly id?: string; readonly url?: string; readonly parentId?: string }
  readonly childFrames?: readonly CdpFrameTreeWire[]
}

function frameTreeEntries(tree: CdpFrameTreeWire | undefined, out: Array<{ id: string; url: string; parentId?: string }> = []): Array<{ id: string; url: string; parentId?: string }> {
  if (tree?.frame?.id !== undefined) out.push({ id: tree.frame.id, url: tree.frame.url ?? '', ...tree.frame.parentId !== undefined ? { parentId: tree.frame.parentId } : {} })
  for (const child of tree?.childFrames ?? []) frameTreeEntries(child, out)
  return out
}

function urlOrigin(url: string): string {
  try { return new URL(url).origin } catch { return '' }
}

export abstract class ProviderCore {
  readonly id = ELECTRON_BROWSER_PROVIDER_ID
  get carrierName(): string { return this.host.carrierName ?? this.id }

  protected readonly sessions = new Map<BrowserSessionId, Session>()
  /** Flattened CDP child attachments for OOPIF targets, keyed by frame target id per view. */
  private readonly cdpFrameAttachments = new WeakMap<ElectronViewHandle, Map<string, Promise<string>>>()
  /** Views for which flattened OOPIF auto-attach was requested successfully or failed already. */
  private readonly cdpFrameAutoAttachConfigured = new WeakSet<ElectronViewHandle>()
  /** CDP pointer presses split across fixed operations, keyed by the session that owns the view. */
  protected readonly heldPointers = new Map<BrowserSessionId, { readonly handle: ElectronViewHandle; x: number; y: number; epoch?: unknown }>()
  protected carrierLaunchError: unknown

  /** A document or view replacement ends the browser's pressed-pointer state with it. */
  protected forgetHeldPointerForHandle(handle: ElectronViewHandle): void {
    for (const [session, held] of this.heldPointers) {
      if (held.handle === handle) this.heldPointers.delete(session)
    }
  }

  /**
   * Tick that installs the selection bar in every live tab and collects what the
   * human confirmed. The Desktop sidebar carrier is the shell's own <webview>:
   * the page has no preload bridge and the bridge protocol carries no user-action
   * channel, so the bar leaves its intent in `window.__dshRefIntents` and this
   * pump takes it over CDP. Without it the sidebar has no reference entry.
   */
  protected referencePump: ReturnType<typeof setInterval> | undefined

  /** Guards against overlapping pump runs (setInterval keeps firing while one is slow). */
  protected referencePumping = false

  /**
   * Set once the carrier swapped to a newer provider. `onUserAction` and
   * `onViewClosed` return void and cannot be unsubscribed, so the callbacks
   * themselves must go inert: otherwise one human click is handled by every
   * old provider still retained by the view host, producing duplicate cards.
   */
  protected disposed = false

  /**
   * The session bound to the page the human has open, created on first sight.
   *
   * A reference is captured from a browser SESSION, and a page the human opened from
   * the sidebar's own address bar belongs to no session of ours. Adopting it into one
   * is what makes the selection bar appear there at all — and it is done here, inside
   * the pump, so it needs nothing from the human and nothing from the agent.
   */
  protected referenceSession: BrowserSessionId | undefined

  /** Ticks between sidebar page scans while nothing is adopted yet. */
  protected referenceScanCountdown = 0

  /** Last scan's diagnosis, surfaced by {@link referenceStatus}. */
  protected readonly referenceScan: { label?: string; pages: number; lastError?: string } = { pages: 0 }
  protected readonly httpOnly: boolean
  protected readonly snapshotMaxElements: number
  protected readonly contentMaxChars: number | undefined
  protected readonly downloadDir: string | undefined

  /** Session operation journal: the one authority for operation entries and sequence numbers. */
  readonly operationJournal: BrowserOperationJournal

  /**
   * Persistent browsing history injected by the composition root, or `undefined` in a bare test carrier.
   * Sessions come and go; this record outlives all of them.
   */
  protected readonly historyStore: ElectronBrowserProviderConfig['visitedHistory']

  /** Live execution-policy source; absent when nothing owns a settings document. */
  protected readonly executionSource: ExecutionAuthority | undefined
  protected readonly host: ElectronBrowserViewHost
  protected readonly config: ElectronBrowserProviderConfig
  constructor(
    host: ElectronBrowserViewHost,
    config: ElectronBrowserProviderConfig = {},
  ) {
    this.host = host
    this.config = config
    this.httpOnly = config.httpOnly ?? true
    this.snapshotMaxElements = config.snapshotMaxElements ?? 60
    this.contentMaxChars = config.contentMaxChars
    // Confine downloads AND screenshot saves to a dedicated directory by
    // default: the OS Downloads folder is the human-visible, browser-natural
    // place for written files, and it is the one directory the DSH file
    // sandbox does not have to arbitrate. The localized name is probed so a
    // Chinese desktop (`~/下载`) works without configuring `downloadDir`.
    this.downloadDir = config.downloadDir ?? defaultDownloadDir()
    this.executionSource = config.execution
    this.operationJournal = config.operationJournal ?? new SessionOperationJournal()
    this.historyStore = config.visitedHistory
    // Route toolbar (host UI) actions into the session model: the human and
    // the agent then always drive the same tabs, history, and navigation.
    this.host.onUserAction?.(action => { if (!this.disposed) void this.handleUserAction(action) })
    // A window the human closed ends the session it showed: the next call opens a
    // clean one instead of driving a page nobody can see.
    this.host.onViewClosed?.(windowId => { if (!this.disposed) void this.handleViewClosed(windowId) })
    // A session retired or forgotten by the carrier (e.g. BROWSER_HANDLE_STALE)
    // is evicted so the next browser call opens a clean session instead of
    // permanently failing against the dead handle.
    this.host.onStaleSession?.(scope => { if (!this.disposed) this.evictStaleSession(scope) })
    this.host.onStaleTab?.(viewId => { if (!this.disposed) this.evictStaleTab(viewId) })
    this.startReferenceEntryPump()
  }

  /**
   * Discover cross-origin iframe targets belonging to one page. `Page.getFrameTree` is the
   * authority for ordinary frame identity but omits cross-origin descendants below an OOPIF,
   * so `Target.getTargets` supplies the flattened process targets. Carriers whose debugger
   * does not expose the Target domain simply return an empty list and keep the historical
   * same-origin behavior.
   */
  protected async cdpFrameContexts(tab: Tab): Promise<readonly CdpFrameContext[]> {
    let treeAnswer: Record<string, unknown>
    let targetsAnswer: Record<string, unknown>
    const deadline = Date.now() + PROVIDER_TIMEOUTS.lookup
    const options = { present: false, initialize: false, deadline }
    const remaining = (): number => Math.max(1, deadline - Date.now())
    if (!this.cdpFrameAutoAttachConfigured.has(tab.handle)) {
      // Flattened auto-attach makes OOPIF lifecycles visible to the browser target. Explicit
      // `Target.attachToTarget` below remains the command channel: it is idempotent enough for
      // lazy use and gives this provider the session id synchronously instead of depending on
      // transport-specific event delivery. The tab is marked configured only once the command
      // lands: a debugger that is not ready yet must not silence retries for the tab's whole
      // lifetime, and a concurrent second call simply re-sends an idempotent command.
      void tab.handle.sendCommand('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, options)
        .then(() => { this.cdpFrameAutoAttachConfigured.add(tab.handle) }, () => undefined)
    }
    try {
      // This is an optional extra-frames probe, not this action's deadline. Bound it locally
      // so a host that ignores CommandOptions.deadline can never hold the operation open.
      treeAnswer = await withTimeout(tab.handle.sendCommand('Page.getFrameTree', {}, options), remaining(), undefined, 'browser: frame context probe timed out')
      targetsAnswer = await withTimeout(tab.handle.sendCommand('Target.getTargets', {}, options), remaining(), undefined, 'browser: frame context probe timed out')
    } catch {
      return []
    }
    const entries = frameTreeEntries(treeAnswer.frameTree as CdpFrameTreeWire | undefined)
    if (entries.length === 0) return []
    const root = entries[0]
    const frameUrl = new Map(entries.map(entry => [entry.id, entry.url]))
    const targetInfos = Array.isArray(targetsAnswer.targetInfos) ? targetsAnswer.targetInfos as CdpTargetInfoWire[] : []
    const byTarget = new Map(targetInfos.filter(info => typeof info.targetId === 'string').map(info => [String(info.targetId), info]))
    const belongsToPage = (info: CdpTargetInfoWire): boolean => {
      let parent = info.parentId
      for (let depth = 0; parent !== undefined && depth < 20; depth += 1) {
        if (parent === root.id) return true
        parent = byTarget.get(parent)?.parentId
      }
      return false
    }
    const out: CdpFrameContext[] = []
    for (const info of targetInfos) {
      if (info.type !== 'iframe' || typeof info.targetId !== 'string' || !belongsToPage(info)) continue
      const frameId = info.targetId
      const url = typeof info.url === 'string' ? info.url : ''
      if (url === '' || url === 'about:blank') continue
      const parentTarget = info.parentId !== undefined ? byTarget.get(info.parentId) : undefined
      const parentUrl = parentTarget?.url ?? (info.parentFrameId !== undefined ? frameUrl.get(info.parentFrameId) : undefined) ?? root.url
      const origin = urlOrigin(url)
      if (origin !== '' && urlOrigin(parentUrl) === origin) continue
      out.push({
        targetId: info.targetId,
        frameId,
        url,
        origin,
        ...info.parentId !== undefined ? { parentTargetId: info.parentId } : {},
        ...info.parentFrameId !== undefined ? { parentFrameId: info.parentFrameId } : {},
      })
    }
    const attachments = this.cdpFrameAttachments.get(tab.handle)
    if (attachments !== undefined) {
      const live = new Set(out.map(context => context.targetId))
      for (const targetId of attachments.keys()) if (!live.has(targetId)) attachments.delete(targetId)
    }
    return out
  }

  /** Attach one flattened OOPIF session, joining concurrent attach calls and forgetting failures. */
  protected async attachCdpFrame(tab: Tab, targetId: string): Promise<string> {
    let byTarget = this.cdpFrameAttachments.get(tab.handle)
    if (byTarget === undefined) {
      byTarget = new Map()
      this.cdpFrameAttachments.set(tab.handle, byTarget)
    }
    const existing = byTarget.get(targetId)
    if (existing !== undefined) return await existing
    const attaching = tab.handle.sendCommand('Target.attachToTarget', { targetId, flatten: true }, { present: false, initialize: false })
      .then(answer => {
        const sessionId = typeof answer.sessionId === 'string' ? answer.sessionId : ''
        if (sessionId === '') throw new Error('Target.attachToTarget returned no sessionId')
        return sessionId
      })
    byTarget.set(targetId, attaching)
    try {
      return await attaching
    } catch (error) {
      if (byTarget.get(targetId) === attaching) byTarget.delete(targetId)
      throw error
    }
  }

  /**
   * Send a command to a flattened OOPIF session. A stale cached session is re-attached once;
   * transport failures for non-CDP carriers propagate to the caller's graceful fallback.
   */
  protected async sendCdpFrameCommand(tab: Tab, targetId: string, method: string, params?: Record<string, unknown>, options?: CommandOptions): Promise<Record<string, unknown>> {
    let sessionId = await this.attachCdpFrame(tab, targetId)
    const send = async (): Promise<Record<string, unknown>> => await tab.handle.sendCommand(method, params, { ...options, sessionId })
    try {
      return await send()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/session.*not found|No session with given id/i.test(message)) throw error
      this.cdpFrameAttachments.get(tab.handle)?.delete(targetId)
      sessionId = await this.attachCdpFrame(tab, targetId)
      return await send()
    }
  }

  /**
   * Scroll the visible owner `<iframe>` chain into the top viewport, parent first. Child-frame
   * scripts cannot cross their embedding boundary, so this uses the containing renderer's session.
   */
  protected async scrollCdpFrameIntoView(tab: Tab, targetId: string, depth = 0): Promise<void> {
    if (depth > 10) return
    const contexts = await this.cdpFrameContexts(tab)
    const context = contexts.find(candidate => candidate.targetId === targetId)
    if (context === undefined) throw new BrowserError('browser: frame target detached', 'BROWSER_STALE_REF')
    const ownerTarget = context.parentTargetId !== undefined && contexts.some(candidate => candidate.targetId === context.parentTargetId)
      ? context.parentTargetId
      : undefined
    if (ownerTarget !== undefined) await this.scrollCdpFrameIntoView(tab, ownerTarget, depth + 1)
    const send = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => ownerTarget === undefined
      ? await tab.handle.sendCommand(method, params, { present: false, initialize: false })
      : await this.sendCdpFrameCommand(tab, ownerTarget, method, params, { present: false, initialize: false })
    const owner = await send('DOM.getFrameOwner', { frameId: context.frameId })
    const backendNodeId = Number(owner.backendNodeId)
    if (!Number.isFinite(backendNodeId)) return
    const resolved = await send('DOM.resolveNode', { backendNodeId })
    const objectId = (resolved.object as { objectId?: unknown } | undefined)?.objectId
    if (typeof objectId !== 'string') return
    await send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: 'function() { this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }) }',
      returnByValue: true,
    })
  }

  /**
   * Resolve one OOPIF's owner element and measure its box in the immediate containing
   * renderer. Interaction uses the owner identity for coverage checks; observation uses the
   * geometry to compose top-document coordinates.
   */
  protected async cdpFrameOwnerGeometry(tab: Tab, targetId: string, knownContexts?: readonly CdpFrameContext[]): Promise<{
    readonly context: CdpFrameContext
    readonly ownerTargetId?: string
    readonly backendNodeId: number
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }> {
    const contexts = knownContexts ?? await this.cdpFrameContexts(tab)
    const context = contexts.find(candidate => candidate.targetId === targetId)
    if (context === undefined) throw new BrowserError('browser: frame target detached', 'BROWSER_STALE_REF')
    const ownerTargetId = context.parentTargetId !== undefined && contexts.some(candidate => candidate.targetId === context.parentTargetId)
      ? context.parentTargetId
      : undefined
    const send = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => ownerTargetId === undefined
      ? await tab.handle.sendCommand(method, params, { present: false, initialize: false })
      : await this.sendCdpFrameCommand(tab, ownerTargetId, method, params, { present: false, initialize: false })
    const ownerAnswer = await send('DOM.getFrameOwner', { frameId: context.frameId })
    const backendNodeId = Number(ownerAnswer.backendNodeId)
    if (!Number.isFinite(backendNodeId)) throw new BrowserError('browser: frame owner unavailable', 'BROWSER_STALE_REF')
    const boxAnswer = await send('DOM.getBoxModel', { backendNodeId })
    const model = boxAnswer.model as { content?: unknown } | undefined
    const content = Array.isArray(model?.content) ? model.content as number[] : []
    if (content.length < 8) throw new BrowserError('browser: frame owner has no box', 'BROWSER_STALE_REF')
    const xs = [content[0], content[2], content[4], content[6]].filter(Number.isFinite)
    const ys = [content[1], content[3], content[5], content[7]].filter(Number.isFinite)
    if (xs.length < 4 || ys.length < 4) throw new BrowserError('browser: frame owner box invalid', 'BROWSER_STALE_REF')
    return {
      context,
      ...ownerTargetId !== undefined ? { ownerTargetId } : {},
      backendNodeId,
      x: Math.min(...xs),
      y: Math.min(...ys),
      width: Math.max(...xs) - Math.min(...xs),
      height: Math.max(...ys) - Math.min(...ys),
    }
  }

  /**
   * Measure the cumulative top-document viewport offset of one OOPIF target, intersecting the
   * visible clip with every ancestor frame's clip.
   */
  protected async cdpFrameOffset(tab: Tab, targetId: string, depth = 0, knownContexts?: readonly CdpFrameContext[]): Promise<{ x: number; y: number; width: number; height: number; clipX?: number; clipY?: number; clipWidth?: number; clipHeight?: number }> {
    if (depth > 10) throw new Error('cdp frame ancestry cycle')
    // One frame tree snapshot serves the whole ancestor chain: re-reading
    // `Page.getFrameTree` plus `Target.getTargets` at every nesting level multiplies
    // the cost of a single measurement by the depth of the embed.
    const contexts = knownContexts ?? await this.cdpFrameContexts(tab)
    const owner = await this.cdpFrameOwnerGeometry(tab, targetId, contexts)
    const local = { x: owner.x, y: owner.y, width: owner.width, height: owner.height }
    if (owner.ownerTargetId === undefined) return { ...local, clipX: local.x, clipY: local.y, clipWidth: local.width, clipHeight: local.height }
    const parent = await this.cdpFrameOffset(tab, owner.ownerTargetId, depth + 1, contexts)
    const x = local.x + parent.x
    const y = local.y + parent.y
    const parentClipX = parent.clipX ?? parent.x
    const parentClipY = parent.clipY ?? parent.y
    const parentClipWidth = parent.clipWidth ?? parent.width
    const parentClipHeight = parent.clipHeight ?? parent.height
    const clipLeft = Math.max(x, parentClipX)
    const clipTop = Math.max(y, parentClipY)
    const clipRight = Math.min(x + local.width, parentClipX + parentClipWidth)
    const clipBottom = Math.min(y + local.height, parentClipY + parentClipHeight)
    return {
      x,
      y,
      width: local.width,
      height: local.height,
      clipX: clipLeft,
      clipY: clipTop,
      clipWidth: Math.max(0, clipRight - clipLeft),
      clipHeight: Math.max(0, clipBottom - clipTop),
    }
  }

  /**
   * Evaluate one expression in a tab and return its value.
   *
   * Bounded on purpose: the pump runs on a timer, and an unresponsive renderer
   * would otherwise hold the whole tick (and every later one) forever.
   * Never initializes or launches a closed tab/browser (issue #105).
   * @param tab - the tab to evaluate in.
   * @param expression - the JS expression.
   * @param timeoutMs - how long to wait before treating the page as not answering.
   */
  protected async evaluateInTab(tab: Tab, expression: string, timeoutMs: number = PROVIDER_TIMEOUTS.evaluation): Promise<unknown> {
    const raw = await withTimeout(
      tab.handle.sendCommand('Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true,
      }, { present: false, initialize: false }),
      timeoutMs,
      undefined,
      `browser: reference probe timed out after ${timeoutMs}ms`,
    )
    const result = (raw as { result?: { value?: unknown } }).result
    return result?.value
  }

  /** Set by {@link openUrl}; read by the client through the HTTP surface. */
  protected lastOpen: { readonly url: string; readonly at: number } | undefined

  /**
   * Refuse to send synthesized input to a view that is no longer the one it was located
   * against.
   *
   * `locateHandle` was captured before a page-side locate that can consume its whole
   * 10s budget; the session's active tab is re-read afterwards. If they differ, the human
   * switched tabs mid-flight (the product's whole point is that they can take over), and
   * the coordinates belong to one page while the dispatch would go to another. Comparing
   * the handles turns that into a loud, retryable error instead of input the caller
   * believes landed.
   * @param session - the session id, for the message.
   * @param locateHandle - the view the locate ran in.
   * @param liveHandle - the view that is active now.
   */
  protected assertSameView(session: BrowserSessionId, locateHandle: ElectronViewHandle, liveHandle: ElectronViewHandle): void {
    if (locateHandle === liveHandle) return
    throw new BrowserError(
      `browser: the session's active view changed while the element was being located (session ${session}); the operation was not dispatched — retry it`,
      'BROWSER_VIEW_CHANGED',
    )
  }

  /**
   * Give the view web focus before synthesizing keyboard input.
   *
   * A renderer only delivers key events to the view that holds web focus. A
   * view that was created but never clicked holds none — and `Input` events
   * injected over CDP do not grant it — so the FIRST `dsh_browser_key` of a fresh
   * session vanished inside the renderer while the command still answered
   * success. Hosts that cannot focus a view (a test double, a different shell
   * adapter) simply have no `focus`, and nothing changes for them.
   */
  protected async focusView(handle: ElectronViewHandle): Promise<void> {
    if (handle.focus === undefined) return
    const quiet = this.isQuiet()
    try {
      // Bounded, unlike the rest of this call: the child RPC has no timeout of its own,
      // and this runs before typing, so an unresponsive child would hang dsh_browser_key for
      // good. A timeout is caught below exactly like any other focus failure, so the
      // best-effort contract is unchanged.
      await withTimeout(handle.focus(quiet ? { quiet } : undefined), PROVIDER_TIMEOUTS.interaction, undefined, 'browser: focusing the view timed out')
    } catch (error) {
      if (quiet) throw error
      // Best-effort: a view that refuses focus must not fail the caller's key
      // press; the dispatch below reports a real channel failure itself.
    }
  }

  /** Execute JS in the active tab's page context. */
  async execute(session: BrowserSessionId, request: BrowserExecuteRequest, signal?: AbortSignal): Promise<BrowserExecuteResult> {
    if (request.trustedInternal !== true) this.assertActionAllowed('execute')
    return this.evaluatePage(session, request, signal)
  }


  protected async evaluatePage(session: BrowserSessionId, request: BrowserExecuteRequest, signal?: AbortSignal, redactRequest = false): Promise<BrowserExecuteResult> {
    const s = this.session(session)
    const { handle } = this.activeTab(s)
    signal?.throwIfAborted()
    // Chromium reports execution-context destruction as page-evaluate evidence rather than as a
    // stable machine code. Classify that transport fact here; do not add frame-tree round trips to
    // every script just to infer it.
    const contextLossPattern = /inspected target navigated|execution context.*(?:destroyed|missing)|context destroyed|frame detached|target closed/iu
    const navigationFailure = (text: string): boolean => contextLossPattern.test(text)
    const navigationError = (cause: unknown): BrowserError => new BrowserError(
      'browser: execute crossed a page navigation and its JavaScript execution context was destroyed. Split the script at the navigation boundary: navigate or click first, wait with fixed browser tools, then run extraction in the new document. The script may have partially executed in the old document.',
      'BROWSER_EXECUTE_NAVIGATION',
      { cause },
    )
    try {
      // Wrap the script in a Function so `return` statements are legal and
      // request.args arrive as `arguments[0..n]`. A bare script handed to CDP
      // Runtime.evaluate is an expression context — a leading `return` would
      // be a syntax error, and an object-literal script (`{...}`) would parse
      // as a block. So: if the script already starts with `return`, use it as
      // the body verbatim; otherwise wrap it as `return (expr)` so both
      // expression and object-literal forms evaluate to their value. Args are
      // embedded as a JSON array literal; unserializable members become null.
      const body = /^\s*return\b/.test(request.script)
        ? request.script
        : `return (${request.script})`
      const hasArgs = request.args !== undefined && request.args.length > 0
      const expression = hasArgs
        ? `(function(){ const __dshArgs = ${JSON.stringify(request.args)}; return Function(${JSON.stringify(body)}).apply(null, __dshArgs) })()`
        : `(function(){ return Function(${JSON.stringify(body)})() })()`
      // CDP Runtime.evaluate can hang indefinitely on a not-yet-loaded page
      // (navigate returned but the renderer has not committed). Bound it so a
      // stuck call surfaces as BROWSER_EXECUTE_TIMEOUT instead of wedging the
      // whole tool call. The caller's signal wins when it fires first.
      const timeoutMs = request.timeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS
      const result = await withTimeout(
        handle.sendCommand(CDP_RUNTIME_EVALUATE, {
          expression,
          returnByValue: true,
          awaitPromise: true,
        } satisfies CdpEvaluateParams, operationCommandOptions(timeoutMs, signal)),
        timeoutMs,
        signal,
        `browser: execute timed out after ${timeoutMs}ms`,
        // Best-effort: kill the wedged page script so the renderer (and the
        // debugger queue) is not stuck behind a busy loop forever.
        timedOut => { this.interrupt(handle, timedOut) },
      )
      const recordable = request.trustedInternal !== true
      if (result.exceptionDetails !== undefined) {
        const detail = result.exceptionDetails as { text?: string; exception?: { description?: string } }
        const exception = detail.exception?.description ?? detail.text ?? 'unknown exception'
        if (recordable) this.record(s, 'execute', { script: redactRequest ? '[redacted credential fill]' : request.script }, false, { error: exception })
        if (navigationFailure(exception)) throw navigationError(exception)
        return { ok: false, exception }
      }
      const value = (result.result as { value?: unknown } | undefined)?.value ?? null
      if (recordable) {
        this.record(s, 'execute', {
          script: redactRequest ? '[redacted credential fill]' : request.script,
          ...request.args !== undefined && request.args.length > 0 ? { args: request.args } : {},
        }, true, { result: typeof value === 'string' ? value.slice(0, 500) : JSON.stringify(value).slice(0, 500) })
      }
      return { ok: true, value }
    } catch (error) {
      // A caller that aborted is not a failure of the page: report its own reason, or the
      // cancellation surfaces as "execute failed: AbortError" and — if the caller's reason
      // happens to be named TimeoutError — as "timed out after 30000ms", quoting a budget
      // that belongs to the caller rather than to this call.
      if (error instanceof BrowserError && (error as { code?: string }).code === 'BROWSER_EXECUTE_NAVIGATION') throw error
      if (signal?.aborted) throw signal.reason
      if (navigationFailure(error instanceof Error ? error.message : String(error))) throw navigationError(error)
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new BrowserError(`browser: execute timed out after ${request.timeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS}ms`, 'BROWSER_EXECUTE_TIMEOUT', { cause: error })
      }
      throw new BrowserError(`browser: execute failed: ${String(error)}`, 'BROWSER_EXECUTE_FAILED', { cause: error })
    }
  }

  /**
   * Refuse an action the settings have switched off.
   *
   * These switches belong to the OPERATOR. The settings document is written through the
   * plugin's own panel and no tool can reach it, so — unlike `dsh_browser_restrict`, which the
   * model owns and can lift at will — a refusal here stands for as long as the setting does.
   * That is the point of them: a deployment can take page-script execution, downloads, or
   * login-state writes off the table without relying on the model's cooperation.
   *
   * Read through `executionSource` on every call rather than captured at construction, so
   * flipping a switch applies to the next command instead of the next restart — the same
   * rule the credentials gate follows.
   * @param action - which switch to consult.
   * @throws BrowserError when that switch is off.
   */
  protected assertActionAllowed(action: 'execute' | 'download' | 'credentialWrite'): void {
    const gates = (this.executionSource?.live())?.policy.gates
    if (gates === undefined) return
    if (action === 'execute' && !gates.execute) {
      throw new BrowserError('browser: running page scripts is switched off in settings (Browser → actions)', 'BROWSER_EXECUTE_DISABLED')
    }
    if (action === 'download' && !gates.download) {
      throw new BrowserError('browser: downloads are switched off in settings (Browser → actions)', 'BROWSER_DOWNLOAD_DISABLED')
    }
    if (action === 'credentialWrite' && !gates.credentialWrite) {
      throw new BrowserError('browser: writing cookies is switched off in settings (Browser → actions)', 'BROWSER_AUTH_WRITE_DISABLED')
    }
  }

  protected abstract startReferenceEntryPump(): void
  protected abstract prepareCarrier(signal?: AbortSignal, scope?: BrowserSessionId): Promise<void>
  protected abstract checkNavigation(tab: Tab, navigation: symbol): void
  protected abstract documentIdentity(handle: ElectronViewHandle, signal?: AbortSignal, checkCurrent?: () => void,
    deadline?: number, allowErrorDocument?: boolean, probeTimeoutMs?: number): Promise<DocumentIdentity>
  protected abstract settleDocument(handle: ElectronViewHandle, before: DocumentIdentity | undefined, signal?: AbortSignal,
    acknowledgement?: { readonly frameId?: string; readonly loaderId?: string }, checkCurrent?: () => void,
    historyEntry?: number, deadline?: number, allowErrorDocument?: boolean): Promise<void>
  protected abstract present(s: Session, signal?: AbortSignal): Promise<ElectronViewHandle>
  protected abstract record(
    s: Session,
    action: string,
    params: Record<string, unknown>,
    ok: boolean,
    detail?: { result?: string; error?: string },
  ): void
  protected abstract recordVisit(s: Session, handle: ElectronViewHandle): void
  protected abstract session(session: BrowserSessionId): Session
  protected abstract activeTab(s: Session): Tab
  protected abstract interrupt(handle: ElectronViewHandle, timedOut: boolean): void
  protected abstract quarantine(handle: ElectronViewHandle): void
  protected abstract handleViewClosed(windowId: string): Promise<void>
  protected abstract evictStaleSession(scope: BrowserSessionId): void
  protected abstract evictStaleTab(viewId: string): void
  protected abstract handleUserAction(action: BrowserUserAction, propagate?: boolean): Promise<void>
  protected abstract isQuiet(): boolean
  protected abstract showActive(s: Session, select?: boolean, user?: boolean): void
  protected abstract currentUrl(handle: ElectronViewHandle): Promise<string>
}
