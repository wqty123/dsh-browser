import type { BrowserDownloadNetworkEvidence, BrowserSessionId, ExportedCookie, VisitedPage } from '../browser/types.ts'
import type { CarrierPage, CarrierLossReason } from '../browser/types.ts'
import type { BrowserTabWireId } from '../browser/handles.ts'
import type { BrowserReferenceTarget } from '../browser-reference/types.ts'
import type { RawCaptureResult } from '../browser-reference/page-script.ts'
import type { ExecutionAuthority } from '../compat/execution-authority.ts'
import type { KeyProtectionPreference } from '../browser/settings.ts'
import { BrowserError } from '../browser/types.ts'
import type { DocumentIdentity } from './document-readiness.ts'
import type { CdpNetworkHistoryEntry } from './cdp-network-buffer.ts'

/** `until`: a hidden page waiting for the person's activation to come to the front stops waiting when this aborts (the takeover ended). */
export interface QuietRevealOptions { readonly select?: boolean; readonly until?: AbortSignal }

/**
 * The minimal Electron surface this provider needs. Implemented by the
 * desktop shell with a real `WebContentsView`; a fake implements it in tests.
 */
export interface ElectronBrowserViewHost {
  prepare?(scope?: BrowserSessionId): Promise<void>
  readonly referenceOverlayOwner?: 'client'
  referenceOverlayOwnerFor?(scope: BrowserSessionId): 'client' | undefined
  retireSession?(scope: BrowserSessionId): Promise<void>
  /** Move the view's window onto the screen if quiet mode parked it off-screen, without activating it; whether it moved. */
  revealQuietWindow?(handle: ElectronViewHandle, options?: QuietRevealOptions): Promise<boolean>
  /**
   * Create a new browser view and return a handle to its webContents-like
   * surface. The host owns windowing (adding the view to the window, sizing,
   * removal); the provider owns CDP-driven behavior.
   * @param owner - the conversation this view serves. A host shared by several conversations
   *   needs it to keep one conversation's page out of another's; a host with one conversation per
   *   process may ignore it. It is per VIEW and not per host on purpose: the desktop's host is a
   *   single instance that every conversation runs through, so an owner held there would be one
   *   conversation's id applied to all of them.
   */
  createView(identity: BrowserTabWireId): ElectronViewHandle
  /** Optional cheap check: whether this view already backs a real carrier page. Observational probes use it to avoid materializing a placeholder. */
  viewMaterialized?(handle: ElectronViewHandle): boolean
  /** Optional physical carrier label for diagnostics; implementation provider ids are not enough. */
  readonly carrierName?: string
  /**
   * Destroy a view created by this host. Called on session close; idempotent
   * for an already-destroyed view.
   * @param handle - the handle returned by {@link createView}.
   */
  destroyView(handle: ElectronViewHandle, options?: { readonly keepPage?: boolean }): void
  /**
   * Show one view as the session's visible surface. The host keeps exactly
   * one visible; switching tabs reorders visibility without losing state.
   * Optional: a host without visible-tab switching treats every view as
   * always present (acceptable for headless/probe hosts).
   * @param handle - the handle to make visible.
   * @param label - human-readable session/task label, when the provider knows
   * one; the host may surface it (e.g. in the window title) so a human can
   * tell which task's page is currently visible.
   * @param options - presentation policy; `quiet` asks for a surface without taking
   * over the screen (see {@link PresentOptions}).
   */
  showView?(handle: ElectronViewHandle, label?: string, options?: PresentOptions): void
  /**
   * Optional: (re)present a view and WAIT until the host confirms it. Chromium
   * silently drops CDP-synthesized input (`Input.*`) for a view that has no
   * display surface, which made clicks/typing report success while the page
   * received nothing (and made the first input after a navigation vanish,
   * because the replaced renderer has no surface yet). Unlike
   * {@link showView}, this round-trips an RPC barrier that is ordered AFTER
   * the show on the same socket, so its reply means the view is on screen.
   * Rejects when the view cannot be presented; a host without this method is
   * assumed to present every view (headless/probe hosts).
   * @param handle - the handle to present.
   * @param label - human-readable session/task label, as in {@link showView}.
   * @param options - presentation policy, as in {@link showView}.
   */
  presentView?(handle: ElectronViewHandle, label?: string, options?: PresentOptions): Promise<void>
  /**
   * Optional: pages this carrier holds that the provider never created.
   *
   * A sidebar panel and an installed browser both own their own page creation. Clicking a link
   * that opens a new page — or any `window.open`, produces a page the provider
   * did not ask for and therefore never recorded. Those pages are real: they are what the human
   * sees, they hold memory, and they persist until something closes them. Without this the tab
   * model reports only what the provider itself made, so the extras are invisible to
   * `dsh_browser_tabs action=list` and unclosable through `dsh_browser_tabs action=close`, accumulating for the
   * life of the browser.
   *
   * Views the host itself opened are NOT included. That exclusion belongs to the host, which is the
   * only side that can make it: a provider tab is identified by the provider's own id and a carrier
   * page by the carrier's, so a caller comparing the two matches nothing and reports every page
   * twice. Measured on the sidebar carrier: three clicks produced three webview guests while
   * `dsh_browser_tabs action=list` reported one tab; on the installed-browser carrier the window held four
   * pages and the tool reported one.
   * @param owner - the calling task/conversation; shared sidebar hosts must scope to it.
   * @param options - `requireRunning` lists only from a carrier that is already
   *   running. A background scan (the reference-bar pump) must use it: opening
   *   the human's installed browser just to look for a page is a side effect
   *   nobody asked for.
   * @returns every page this conversation's carrier holds that this host did not open.
   */
  listPages?(scope: BrowserSessionId, options?: { readonly requireRunning?: boolean }): Promise<readonly CarrierPage[]>
  /**
   * Optional: take over one page reported by {@link listPages}, so it becomes a page this provider
   * drives rather than one it can only see.
   *
   * Reported as a defect: opening a window by hand, navigating it, and then asking a tool to read it
   * produced a SECOND page — the human's own tab was listed (under `page:`) and closable, but not
   * readable, which is the opposite of "the page you are looking at". A carrier that cannot do this
   * must leave it undefined rather than pretend: a switch that reported success and then read
   * nothing is the failure this removes.
   * @param viewId - the view to bind the page to.
   * @param id - the carrier's own page id, as {@link listPages} reported it.
   * @returns a handle for that page, usable for commands like any other view's.
   */
  adoptPage?(id: BrowserTabWireId, scope?: BrowserSessionId): Promise<ElectronViewHandle>
  /**
   * Optional: close one page reported by {@link listPages}.
   *
   * The pair exists because listing a page the caller cannot close is worse than not listing it:
   * `dsh_browser_tabs action=list` would report pages that `dsh_browser_tabs action=close` answers "not open in
   * this session" about, which reads as a contradiction rather than a boundary.
   * @param id - the carrier's own page id, as {@link listPages} reported it.
   * @param owner - the same task/conversation used for listing; never a global fallback.
   */
  closePage?(id: BrowserTabWireId, scope?: BrowserSessionId): Promise<void>
  /**
   * Optional cheap usability probe (no network): whether the host can back
   * views at all right now. The self-hosted host checks for a usable Electron
   * binary; a host without the probe is assumed usable. Lets the seam's
   * provider selection (BROWSER_PROVIDER_UNAVAILABLE etc.) be real instead
   * of failing only at first use.
   */
  available?(): boolean
  /**
   * Tell the human that a toolbar action the agent could not complete has failed.
   *
   * Optional. Declared rather than reached through a cast because this is what issue #16 was:
   * the call used to be unbound, so `this` inside the host's implementation was undefined and
   * its first statement threw — inside an async catch, which turned it into an unhandled
   * rejection that took the whole DSH process down. A declared member is checkable; a cast is
   * not.
   * @param windowId - the window the action came from.
   * @param message - what to show the human.
   */
  notifyUserActionError?(windowId: string, message: string): void
  /**
   * Optional: associate a view with a window group. Views grouped under the
   * same `windowId` share one window (one window per browser session); a host
   * without this keeps a single shared window. Called right after
   * `createView`, so the host may route the view to its own window even
   * before the first command materializes it.
   * @param handle - the view to group.
   * @param windowId - the group (session) key.
   * @param label - human-readable label for the window title.
   */
  groupView?(handle: ElectronViewHandle, windowId: string, label?: string): void
  /**
   * Optional: receive user-initiated browser actions from the host's own UI
   * (e.g. a toolbar address bar, back/forward buttons, tab strip). The
   * provider routes them into the session model so the agent and the human
   * always see the same tabs and navigation state.
   * @param handler - called for every user action; must not throw.
   */
  onUserAction?(handler: (action: BrowserUserAction) => void): void
  /**
   * Optional: receive notice that the human closed a browser window. Closing the
   * interface ends the session it showed — the next call opens a clean one —
   * while browsing history and login state survive on disk.
   * @param handler - called with the group (session) key; must not throw.
   */
  onViewClosed?(handler: (windowId: string) => void): void
  /**
   * Release the service's page(s) without ending the plugin's own lifetime.
   *
   * Only carriers that outlive a browser session need this. A self-hosted window
   * dies with its view, but the desktop shell's sidebar keeps running no matter
   * what the plugin does — so "release the browser when the session ends"
   * (settings: ui.closeWithSession) has to be asked for explicitly there.
   * @returns a promise that settles once the release was attempted.
   */
  /**
   * Release this carrier's browser pages for one conversation.
   * @param owner - the conversation whose pages to close. Omit to close every conversation's,
   *   which is only correct from a teardown that is itself global.
   */
  releasePage?(scope?: BrowserSessionId): Promise<void>
  /**
   * Report that this carrier can no longer serve anything, so its owner may replace it.
   *
   * A carrier that borrows an outside process can lose it: the desktop shell exits, and every call
   * after that would dial a port nobody owns. Without this signal the swap happens only at
   * startup, so the choice made then is final for the process's life — which is what a user
   * experiences as "the browser stopped working until I restart DSH". Optional: a carrier that
   * owns its own lifetime has nothing to report.
   *
   * The listener receives WHY, because the fallback's message has to match what happened: a shell
   * that exited and a shell whose panel cannot provide a page both reach the same fallback, and
   * announcing "the shell has exited" for the second tells the user their desktop crashed when it
   * did not.
   * @param listener - called once, when the carrier concludes it is gone.
   */
  onLost?(listener: (reason: CarrierLossReason) => void): void
  /**
   * Report that the carrier has retired or forgotten one session scope (for
   * example, `BROWSER_HANDLE_STALE` from the desktop bridge), so the provider
   * can evict that session and let the next call open a fresh one without
   * tearing down the entire carrier.
   */
  onStaleSession?(listener: (scope: BrowserSessionId) => void): void
  /**
   * Report that the carrier retired one tab handle (its guest closed or went stale),
   * without evicting sibling tabs in the same session. The provider removes just that tab
   * so an old handle cannot flow into presentation as a misleading 'view is not presented'.
   * @param viewId - the `ElectronViewHandle.id` whose backing handle was retired.
   */
  onStaleTab?(listener: (viewId: string) => void): void
  /**
   * Fold the carrier's presentation away while keeping the page alive.
   *
   * The desktop sidebar keeps running regardless of the plugin, so "do not take
   * over the screen" (settings: ui.autoExpandOnce = false) can only be honoured by
   * asking the shell to fold it. A self-hosted window has no such state and simply
   * does not implement this.
   * @returns a promise that settles once the fold was attempted.
   */
  collapse?(): Promise<void>
  /**
   * Release everything the carrier owns (a spawned browser, a socket, a child).
   * Called when the plugin stops using it, never while it is still in service.
   * Asynchronous teardown is awaited by the owning fiber during process shutdown.
   */
  dispose?(): void | Promise<void>
}

/**
 * A user-initiated browser action from the host's own UI (toolbar). The
 * `windowId` is the session id the view was grouped under, so the provider
 * can route the action to the right session.
 */
export type BrowserUserAction =
  | { readonly type: 'navigate'; readonly windowId: string; readonly url: string }
  | { readonly type: 'newTab'; readonly windowId: string; readonly url?: string }
  | { readonly type: 'activateTab'; readonly windowId: string; readonly viewId: string }
  | { readonly type: 'closeTab'; readonly windowId: string; readonly viewId: string }
  | { readonly type: 'back'; readonly windowId: string; readonly viewId?: string }
  | { readonly type: 'forward'; readonly windowId: string; readonly viewId?: string }
  | { readonly type: 'reload'; readonly windowId: string; readonly viewId?: string }
  | {
    readonly type: 'capture-reference'
    readonly windowId: string
    readonly entry: 'native-menu' | 'page-overlay'
    readonly frameSelector?: string
    /** The exact image/table the human right-clicked, if any. */
    readonly target?: BrowserReferenceTarget
    /** The note typed in the selection bar. */
    readonly comment?: string
    /**
     * The selection text the bar froze before its comment field took focus.
     * Used to locate the capture again when the live selection is gone.
     */
    readonly selectionText?: string
    /**
     * The complete ordered capture the bar froze at that same moment (text
     * runs, assets, table ranges, anchors). Preferred over `selectionText`.
     */
    readonly capture?: RawCaptureResult
  }

/**
 * A CDP-capable view handle. This is the subset of Electron's
 * `WebContents`/`WebContentsView` the provider drives; the shell's real
 * implementation adapts `webContents.debugger` to it.
 */
export interface ElectronViewHandle {
  /** Unique id of the backing view, used for diagnostics. */
  readonly id: string
  /**
   * Send one CDP command and resolve with its result. Rejects when the
   * debugger is not attached or the command fails.
   * @param method - CDP method, e.g. `Page.navigate`.
   * @param params - CDP command parameters.
   * @returns the CDP `result` object.
   */
  sendCommand(method: string, params?: Record<string, unknown>, options?: CommandOptions): Promise<Record<string, unknown>>
  /**
   * Optional bounded cross-navigation CDP network history for this view.
   * Hosts without a live Network event stream omit it; callers must degrade explicitly.
   */
  getNetworkHistory?(options?: { readonly reset?: boolean }): Promise<readonly CdpNetworkHistoryEntry[]>
  /**
   * Whether this view's CDP can encode JPEG and honour a quality setting.
   *
   * Electron 43's CDP hangs on `Page.captureScreenshot` with `format: 'jpeg'`, so a view
   * backed by Electron must leave this unset and the provider keeps to PNG. A view backed
   * by an installed Chrome or Edge is the real browser, where JPEG works, and sets it so
   * the requested format is not silently downgraded.
   */
  readonly supportsCdpJpeg?: boolean
  /**
   * Give the backing view web focus so keyboard input reaches its page.
   * Optional: an adapter that cannot focus a view omits it, and the provider
   * then behaves exactly as before.
   */
  focus?(options?: PresentOptions): Promise<void>
  /**
   * Save a URL straight to disk, when the backing view can do that itself.
   *
   * Optional. Declared here rather than reached through a structural cast at the call site:
   * a cast tells the compiler nothing, so a host that implements the interface without this
   * method compiles and then silently does nothing.
   * @param url - the URL to fetch.
   * @param savePath - where to write it.
   */
  download?(url: string, savePath: string, options?: CommandOptions): Promise<BrowserDownloadNetworkEvidence | void>
  /**
   * Export this view's cookies. Optional; see {@link download} for why it is declared.
   * @returns the cookies, scoped to the view's own page.
   */
  flushAuth?(): Promise<readonly ExportedCookie[]>
  /**
   * Import cookies into this view. Optional.
   * @param cookies - the cookies to write.
   * @returns how many were accepted.
   */
  restoreAuth?(cookies: readonly ExportedCookie[]): Promise<number>
  /**
   * Capture this view natively, returning the image and its measured size.
   *
   * Optional. The size is part of the contract because the caller's own tool schema declares
   * `width`/`height`; a host that can measure the image should say so here rather than leaving
   * the provider to guess.
   * @param opts - format, quality and downscale bounds.
   * @returns the encoded image and the pixel size the caller will receive.
   */
  capture?(opts?: ScreenshotOptions): Promise<{ base64: string; mime: string; width?: number; height?: number }>
}

/**
 * One tab inside a session: its view, a stable id, and the last URL this provider accepted.
 *
 * `url` does two jobs. It separates "never navigated" from "navigated, but the URL could not be
 * read" — the two used to collapse into the same empty string — and it lets `listTabs` skip
 * probing a tab it already knows is blank, where a probe is a round trip on an uncommitted view
 * that can only answer nothing.
 *
 * A failed guest stays attached to its tab until the caller explicitly closes or resets it.
 */
export interface Tab {
  readonly id: BrowserTabWireId
  readonly handle: ElectronViewHandle
  url: string
  navigation?: symbol
  navigationAbort?: AbortController
  failure?: BrowserError
  /**
   * Consecutive failed page evaluations, used only by the reference pump to tell
   * "mid-navigation" (retried) from "this page is gone for now" (backed off).
   */
  misses?: number
  /** Earliest time the reference pump may try this page again. */
  retryAt?: number
}

/** One live browser session: an ordered list of tabs, one active. */
export interface Session {
  readonly id: BrowserSessionId
  /** Human-readable label (usually the DSH task/session id) for the window title. */
  readonly label?: string
  readonly tabs: Tab[]
  activeIndex: number
  /** Latest caller-declared presentation intent for this session's open. */
  presentation?: 'visible' | 'background'
}

/** Provider config: navigation admission defaults and snapshot caps. */
export interface ElectronBrowserProviderConfig {
  /** Allow navigation only to HTTP(S) URLs; reject anything else. Default true. */
  readonly httpOnly?: boolean
  /** Session operation journal. Defaults to an in-memory journal scoped to this carrier instance. */
  readonly operationJournal?: import('../browser/types.ts').BrowserOperationJournal
  /**
   * Persistent visited-page journal injected by the composition root. The carrier appends through
   * this narrow write port; it never opens, chooses, or projects the storage file itself.
   */
  readonly visitedHistory?: {
    append(page: VisitedPage): void
    updateLimits(limits: { readonly maxEntries?: number; readonly maxAgeDays?: number }): void
    prune(): void
  }
  /** Live settings source (the settings panel's document). */
  readonly execution?: ExecutionAuthority
  /** Maximum snapshot elements before truncation. Default 60. */
  readonly snapshotMaxElements?: number
  /**
   * Explicit content cap, overriding the per-format default when set.
   *
   * Honoured again, and it is worth saying why that is a fix rather than a feature: this was
   * `config.contentMaxChars ?? 100_000`, one number for every format, and when the caps became
   * per-format (html and json 50 000, otherwise 20 000) the field was left assigned and never
   * read. A configuration knob that silently does nothing is worse than no knob — it is an
   * operator's decision that quietly went nowhere. Leaving it unset means the per-format
   * default; setting it means the operator meant it.
   */
  readonly contentMaxChars?: number
  /**
   * Directory `dsh_browser_download` save paths must resolve inside (prevents a
   * prompt-injected agent from writing arbitrary machine paths). Default:
   * `~/Downloads`. NOTE: this default is a convenience, not a security
   * boundary — on Windows it may resolve to OneDrive/redirected paths;
   * a production deployment should set an explicit, verified path.
   */
  readonly downloadDir?: string
  /**
   * The conversation this process serves, when the composition knows it.
   *
   * The reference entry needs it to find the page the human has open in THIS
   * conversation's sidebar: the shell exposes a panel's pages by conversation id,
   * and a page bound under the wrong id would either be refused or wired into
   * another conversation's draft. Absent on hosts that do not name it (a plain
   * `dsh web`), where the sidebar entry simply does not apply.
   */
  readonly referenceLabel?: string | (() => string | undefined)
  /**
   * Host-injected credential reader. The carrier may consume a secret inside a page-fill operation,
   * but it must not know where credentials are stored or how their master key is protected.
   */
  readonly credentialReader?: (
    credentialId: string,
    origin: string,
    keyProtection: KeyProtectionPreference,
  ) => Promise<{ username: string; password: string }>
}

/**
 * CDP method/params for `Page.navigate`, as sent to {@link ElectronViewHandle.sendCommand}.
 */
export interface CdpNavigateParams {
  readonly url: string
}

/**
 * CDP method/params for `Input.dispatchMouseEvent`: a pointer move, or one half
 * of a click's press+release pair. `button`/`clickCount` belong to the press and
 * release halves; a move carries only the position.
 *
 * `buttons` is a BITMASK of what is held down at the moment of the event, and it is not the same
 * field as `button` — `button` says which one this event is about, `buttons` says which ones are
 * down. Chromium needs both to recognise a synthesized press as a real button press: with
 * `buttons` omitted (0), the event still reaches the page and a `click` listener still fires, but
 * the element's DEFAULT ACTION does not run. Measured on the sidebar carrier: a click on an
 * anchor sent `mousedown`/`mouseup`/`click` to the page with `isTrusted: true` and
 * `defaultPrevented: false`, and the browser did not follow the link — including for an anchor
 * injected by the test itself, so the page was not responsible.
 */
export interface CdpMouseParams {
  readonly type: 'mouseMoved' | 'mousePressed' | 'mouseReleased'
  readonly x: number
  readonly y: number
  readonly button?: 'left'
  readonly clickCount?: number
  /** Buttons held during the event: 1 = primary down. A move carries 0. */
  readonly buttons?: number
}

/** CDP method/params for `Input.insertText`. */
export interface CdpInsertTextParams {
  readonly text: string
}

/** CDP method/params for `Runtime.evaluate`. */
export interface CdpEvaluateParams {
  readonly expression: string
  readonly returnByValue: boolean
  readonly awaitPromise?: boolean
}

/** CDP method for a full-page screenshot capture. */
export const CDP_PAGE_CAPTURE_SCREENSHOT = 'Page.captureScreenshot'

/** One cookie as CDP reports it (`Storage.getCookies`). */
export interface CdpCookie {
  readonly name?: unknown
  readonly value?: unknown
  readonly domain?: unknown
  readonly path?: unknown
  readonly expires?: unknown
  readonly httpOnly?: unknown
  readonly secure?: unknown
  readonly sameSite?: unknown
}

/**
 * The document size out of a `Page.getLayoutMetrics` response.
 *
 * CDP returns `cssContentSize` (the whole document) and `cssLayoutViewport` (what is
 * visible); the newer spellings `contentSize` / `layoutViewport` appear on some
 * versions, so both are accepted. A content box serializes its dimensions as
 * `width`/`height`, while a layout viewport serializes them as `clientWidth`/`clientHeight`
 * beside its page offset. Returns undefined when neither is usable, leaving the
 * caller to capture unscaled rather than guess.
 * @param metrics - the raw CDP response.
 * @returns the document and viewport size in CSS pixels.
 */

/**
 * How the carrier should present a view before it is used.
 *
 * `quiet` is the resolved `ui.quiet` switch. It does not mean "invisible": Chromium drops
 * synthesized `Input.*` for a view without a display surface, so input still needs one. It means
 * the carrier must get that surface without taking the screen over — no application activation
 * and no operating-system keyboard focus. New windows open inactive; a minimized window and the
 * foreground window's selected page remain under the operator's control. DOM focus and CDP input
 * still target the task's page. Explicit sidebar navigation can select the task's pane.
 */
export interface PresentOptions {
  readonly quiet?: boolean
  /** Explicit navigation or tab selection may change the task's sidebar tab without OS activation. */
  readonly select?: boolean
  /** A person's own selection, not the agent's: only this may reveal a window quiet mode parked off-screen. */
  readonly user?: boolean
}

/**
 * How a command should reach its page.
 *
 * Reported as issue #46: opening the live preview pushed the conversation's sidebar browser panel
 * to the front — a read-only "look at it" action changing the reader's layout. The chain was
 * `capturePassive` → `sendCommand('Page.captureScreenshot')` → the host's guest lookup → the bridge's
 * `ensureSidebar` → a retry that asked the client half to `openSession`, which is exactly what a tool
 * call is allowed to do and a preview is not.
 *
 * `present: false` says "this command must not make anything visible": use the page this
 * conversation already has, and treat "not displayed" as a state to report rather than a condition
 * to fix.
 */
export interface CommandOptions {
  /** Absolute deadline of the operation that issued this command; carriers use it to size command waits. */
  readonly deadline?: number
  readonly signal?: AbortSignal
  /** Present the view first (default), or only use a page that is already there. */
  readonly present?: boolean
  /** Only use a guest already attached to this handle, without sidebar initialization. */
  readonly initialize?: boolean
  /** Flattened CDP child session this command is scoped to; omitted means the page target. */
  readonly sessionId?: string
}

/** Native capture options the self-hosted view handle understands. */
export interface ScreenshotOptions {
  readonly format?: 'png' | 'jpeg'
  readonly quality?: number
  readonly maxWidth?: number
  readonly maxHeight?: number
  /**
   * Capture without presenting the window first (`ui.quiet`).
   *
   * The self-hosted host answers this by skipping its restore/show/focus step: a visible window
   * still captures through `capturePage()`, and a minimized or hidden one falls through to the
   * CDP path, which needs no display surface.
   */
  readonly quiet?: boolean
}
