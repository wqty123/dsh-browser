import { BrowserWindow, screen, shell, WebContentsView } from 'electron'
import { isAbsolute, join } from 'node:path'
import { withTimeoutShared } from './timing.ts'
import { ensureToolbarFiles, TOOLBAR_DIR, TOOLBAR_HTML, TOOLBAR_PRELOAD } from './toolbar-page.ts'
import { popClosedTab, pushClosedTab } from './closed-tab-stack.ts'
import { closeFind, EMPTY_FIND_STATE, findInPageOptions, findResult, openFind, queryFind, type FindBarState } from './find-state.ts'
import { clampWindowBounds, loadWindowBounds, saveWindowBounds, type WindowBoundsState } from './window-bounds.ts'
import { isFindShortcut, isReopenClosedTab, zoomFactorAfter, zoomShortcut, type ZoomAction } from './zoom-policy.ts'

export { TOOLBAR_DIR, TOOLBAR_HTML, TOOLBAR_PRELOAD } from './toolbar-page.ts'

/** CDP protocol version attached to every view's debugger. */
export const CDP_VERSION = '1.3'

export { MAX_DOWNLOAD_BYTES } from './page-download.ts'

/** Toolbar height in CSS px: nav row + tab strip. Page views sit below it. */
export const TOOLBAR_HEIGHT = 64
/** One view: the Electron object plus its CDP-backed surface. */
export interface HostView {
  readonly webContentsView: WebContentsView
  /**
   * Set when the view's renderer process was replaced by a navigation. The
   * fresh renderer has no display surface, and Chromium silently drops CDP
   * synthesized input for a view without one — so the next show/input must
   * force the visible-again dance even if this view is already the visible
   * one. Cleared once the surface has been re-established.
   */
  needsRepresent: boolean
}

/** One window: a session's views + its toolbar. */
export interface HostWindow {
  /** The group key (session id), or the shared fallback. */
  readonly windowId: string
  readonly window: BrowserWindow
  /** The toolbar view (address bar + tab strip); undefined when it failed. */
  toolbarView: WebContentsView | undefined
  /** Bounded floating cards, separate from the fixed-height toolbar. */
  overlayView?: WebContentsView
  /** Views by viewId, in creation order (the tab strip's order). */
  readonly views: Map<string, HostView>
  /** The visible (topmost) view id within this window. */
  visibleViewId: string | undefined
  /** The last view the human clicked (focus steering target on refocus). */
  lastFocusedViewId: string | undefined
  /** Deferred close: the last view may be re-created immediately (closeTab keeps one blank tab). */
  closeTimer: ReturnType<typeof setTimeout> | undefined
  /** Measured floating-card footprint; empty page space remains a native page surface. */
  overlaySize?: { width: number; height: number }
  /** Recently closed restorable tab URLs, newest first. */
  closedTabs: string[]
  /** Current in-page find bar state. */
  findState: FindBarState
  /** Chromium request id of the newest find query; stale results are ignored. */
  findRequestId: number
  /** Latest favicon URL per tab. */
  readonly favicons: Map<string, string>
  /** Debounced bounds writer. */
  boundsSaveTimer: ReturnType<typeof setTimeout> | undefined
  /** Maximize once presentation first makes the window visible. */
  restoreMaximized: boolean
}

/** Fallback group for views whose groupView never arrived (defensive only). */
export const SHARED_WINDOW_ID = 'shared'

/** Focus key for the toolbar view (it is not in win.views). */
export const TOOLBAR_FOCUS = '\u0000toolbar'
const OVERLAY_FOCUS = '\u0000overlay'

/** Windows by group key (session id). */
export const windows = new Map<string, HostWindow>()

/**
 * Window assignments received via groupView BEFORE the view's createView:
 * the parent sends groupView right after createView (both deferred until the
 * child is ready), so either order may arrive first.
 */
export const assignments = new Map<string, { windowId: string; label?: string }>()

/** The RPC socket to the parent; set when the connection is established. */
let rpcSocket: import('node:net').Socket | undefined

export function setRpcSocket(socket: import('node:net').Socket | undefined): void {
  rpcSocket = socket
}

/** Interactive close hooks installed by host-main once its stability runtime exists. */
type InteractiveCloseHandler = (win: HostWindow, viewId: string) => boolean
type WindowCloseHandler = (win: HostWindow, event: { preventDefault(): void }) => boolean
let interactiveCloseHandler: InteractiveCloseHandler | undefined
let windowCloseHandler: WindowCloseHandler | undefined

export function setInteractiveCloseHandler(handler: InteractiveCloseHandler): void {
  interactiveCloseHandler = handler
}

export function setWindowCloseHandler(handler: WindowCloseHandler): void {
  windowCloseHandler = handler
}

/** Credential banner / quick-fill actions are local to this child; host-main installs the handler. */
type CredentialToolbarHandler = (win: HostWindow, action: string, payload: Record<string, unknown>) => boolean
let credentialToolbarHandler: CredentialToolbarHandler | undefined

export function setCredentialToolbarHandler(handler: CredentialToolbarHandler): void {
  credentialToolbarHandler = handler
}

/** Newest-first local visited-page entries exposed to the address bar. */
type ToolbarHistoryEntry = { readonly url: string; readonly title?: string; readonly at?: number }
let toolbarHistoryProvider: (() => readonly ToolbarHistoryEntry[]) | undefined
let toolbarHistoryCache: readonly ToolbarHistoryEntry[] = []
let toolbarHistoryReadAt = 0

export function setToolbarHistoryProvider(provider: () => readonly ToolbarHistoryEntry[]): void {
  toolbarHistoryProvider = provider
  toolbarHistoryCache = []
  toolbarHistoryReadAt = 0
}

/** Drop the short read cache when the shared history file changes underneath it. */
export function invalidateToolbarHistoryCache(): void {
  toolbarHistoryCache = []
  toolbarHistoryReadAt = 0
}

function toolbarHistory(): readonly ToolbarHistoryEntry[] {
  const now = Date.now()
  if (now - toolbarHistoryReadAt < 2000) return toolbarHistoryCache
  toolbarHistoryReadAt = now
  try {
    toolbarHistoryCache = toolbarHistoryProvider?.() ?? []
  } catch {
    toolbarHistoryCache = []
  }
  return toolbarHistoryCache
}

// ---------------------------------------------------------------------------
// Toolbar: a small HTML strip (address bar, back/forward/reload, tab strip)
// rendered in its own WebContentsView on top of every window. It talks to
// this main process over IPC; user actions go to the PARENT (which owns the
// session/tab model) as fire-and-forget `userAction` messages.
// ---------------------------------------------------------------------------

/**
 * Bound an await with a timeout. Used so a wedged renderer surfaces as an
 * explicit error instead of a command that never settles.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return withTimeoutShared(promise, ms, () => new Error(`${label} timed out after ${ms}ms`))
}

/**
 * CDP commands are bounded here as well as in the parent: a view whose
 * renderer stopped responding must produce a clear error, not a hang that
 * only the tool layer's 10–30s timeout eventually cuts off.
 */
export const COMMAND_TIMEOUT_MS = 20000

/**
 * How long to let a `focus` request land before answering it. Focus moves
 * asynchronously and a key dispatched in the same turn as the request is still
 * dropped, so the caller needs this settle — but only on the call where focus
 * actually had to move.
 */
export const FOCUS_SETTLE_MS = 80

/**
 * A brand-new WebContentsView has no renderer process until something loads,
 * and CDP commands (Runtime.evaluate …) sent to a renderer-less view never
 * settle. That is what made a host restart unrecoverable: the provider
 * rebuilds the session with a fresh blank view whose very first action is a
 * location.href read, which hung until the tool timeout.
 *
 * Loading about:blank spawns the renderer, so the view answers the moment it
 * exists; a real navigation replaces it right after. Bounded + best-effort —
 * the caller still gets its reply if this fails.
 */
export const RENDERER_PRIME_TIMEOUT_MS = 3000

export async function primeRenderer(view: WebContentsView): Promise<void> {
  try {
    await withTimeout(view.webContents.loadURL('about:blank'), RENDERER_PRIME_TIMEOUT_MS, 'renderer prime')
  } catch { /* best effort: the first real navigation creates the renderer */ }
}

/** Reply to the parent over the RPC socket. */
export function reply(id: number, payload: Record<string, unknown>): void {
  if (rpcSocket === undefined) {
    process.stderr.write(`[dsh-browser host] reply without socket (id=${id})\n`)
    return
  }
  rpcSocket.write(JSON.stringify({ id, ...payload }) + '\n')
}

/** Send a fire-and-forget user action to the parent (no reply expected). */
export function sendUserAction(action: Record<string, unknown>): void {
  if (rpcSocket === undefined) return
  try {
    rpcSocket.write(JSON.stringify({ id: 0, op: 'userAction', action }) + '\n')
  } catch { /* socket closed */ }
}

/** Turn a typed-in address into a URL (add https:// when no scheme is given). */
export function normalizeUrl(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return trimmed
  return 'https://' + trimmed
}

/** The visible page contents in one window, when there is one. */
function activeContents(win: HostWindow): import('electron').WebContents | undefined {
  const viewId = win.visibleViewId
  if (viewId === undefined) return undefined
  try { return win.views.get(viewId)?.webContentsView.webContents } catch { return undefined }
}

/** Publish the find bar state to its toolbar. */
function publishFindState(win: HostWindow): void {
  sendToolbar(win, 'find-state', win.findState)
}

/** Send shared UI state to both isolated renderers. */
export function sendToolbar(win: HostWindow, channel: string, payload: unknown): void {
  for (const view of [win.toolbarView, win.overlayView]) {
    try { view?.webContents.send(channel, payload) } catch { /* renderer gone */ }
  }
}

/** Run Chromium's native find against the visible page. */
function runFind(win: HostWindow, backward = false, findNext = false): void {
  const contents = activeContents(win)
  if (contents === undefined) return
  const query = win.findState.query
  try {
    if (query === '') {
      win.findRequestId = 0
      contents.stopFindInPage('clearSelection')
    } else {
      win.findRequestId = contents.findInPage(query, findInPageOptions(backward, findNext))
    }
  } catch { /* page gone */ }
}

/** Fold a Chromium found-in-page event into the visible window's bar. */
export function noteFindResult(win: HostWindow, viewId: string, result: { requestId?: unknown; matches?: unknown; activeMatchOrdinal?: unknown }): void {
  if (win.visibleViewId !== viewId || !win.findState.open) return
  if (typeof result.requestId === 'number' && result.requestId !== win.findRequestId) return
  win.findState = findResult(win.findState, result)
  publishFindState(win)
}

/** Restart the open search after a page replacement or tab switch. */
export function refreshFindInWindow(win: HostWindow): void {
  if (!win.findState.open) return
  win.findState = queryFind(win.findState, win.findState.query)
  publishFindState(win)
  runFind(win)
}

/** Close the bar and clear any highlighted match selection. */
function closeFindInWindow(win: HostWindow): void {
  try { activeContents(win)?.stopFindInPage('clearSelection') } catch { /* page gone */ }
  win.findRequestId = 0
  win.findState = closeFind()
  publishFindState(win)
  try { activeContents(win)?.focus() } catch { /* page gone */ }
}

/** Apply a zoom action to the visible page. */
function applyZoom(win: HostWindow, action: ZoomAction): void {
  const contents = activeContents(win)
  if (contents === undefined) return
  try {
    contents.setZoomFactor(zoomFactorAfter(contents.getZoomFactor(), action))
  } catch { /* page gone */ }
}

/** Record a tab close in the bounded per-window restore stack. */
export function recordClosedTab(win: HostWindow, url: unknown): void {
  win.closedTabs = pushClosedTab(win.closedTabs, url)
}

/** Forget per-tab presentation state when the tab is destroyed. */
export function forgetTabState(win: HostWindow, viewId: string): void {
  win.favicons.delete(viewId)
}

/** The bounds currently worth restoring next time. */
function currentWindowBounds(win: HostWindow): WindowBoundsState {
  const maximized = win.window.isMaximized()
  const bounds = win.window.getNormalBounds()
  return {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    ...maximized ? { maximized: true } : {},
  }
}

/** Persist window bounds after resize/move bursts settle. */
function queueBoundsSave(win: HostWindow): void {
  if (win.boundsSaveTimer !== undefined) clearTimeout(win.boundsSaveTimer)
  win.boundsSaveTimer = setTimeout(() => {
    win.boundsSaveTimer = undefined
    try { saveWindowBounds(currentWindowBounds(win)) } catch { /* window gone */ }
  }, 200)
}

/** Route one toolbar interaction to the parent (which owns the session model). */
function handleToolbarAction(win: HostWindow, action: string, payload: Record<string, unknown>): void {
  const windowId = win.windowId
  switch (action) {
    case 'navigate': {
      const url = normalizeUrl(String(payload.url ?? ''))
      if (url === '') return
      try { win.toolbarView?.webContents.send('commit-address', url) } catch { /* toolbar gone */ }
      sendUserAction({ type: 'navigate', windowId, url })
      return
    }
    case 'new-tab': {
      const raw = String(payload.url ?? '').trim()
      const url = raw !== '' ? normalizeUrl(raw) : undefined
      sendUserAction({ type: 'newTab', windowId, ...url !== undefined ? { url } : {} })
      return
    }
    case 'activate':
      sendUserAction({ type: 'activateTab', windowId, viewId: String(payload.viewId ?? '') })
      return
    case 'close': {
      const viewId = String(payload.viewId ?? '')
      if (interactiveCloseHandler?.(win, viewId) === true) return
      sendUserAction({ type: 'closeTab', windowId, viewId })
      return
    }
    case 'back':
      sendUserAction({ type: 'back', windowId })
      return
    case 'forward':
      sendUserAction({ type: 'forward', windowId })
      return
    case 'reload':
      sendUserAction({ type: 'reload', windowId })
      return
    case 'stop': {
      const viewId = String(payload.viewId ?? win.visibleViewId ?? '')
      const entry = win.views.get(viewId)
      if (entry === undefined) return
      try { entry.webContentsView.webContents.stop() } catch { /* destroyed */ }
      return
    }
    case 'toggle-mute': {
      const viewId = String(payload.viewId ?? '')
      const entry = win.views.get(viewId)
      if (entry === undefined) return
      try {
        const contents = entry.webContentsView.webContents
        contents.setAudioMuted(!contents.isAudioMuted())
        syncToolbar(win)
      } catch { /* destroyed */ }
      return
    }
    case 'reopen-closed-tab': {
      const restored = popClosedTab(win.closedTabs)
      win.closedTabs = restored.stack
      if (restored.url !== undefined) sendUserAction({ type: 'newTab', windowId, url: restored.url })
      return
    }
    case 'find-open': {
      win.findState = openFind(win.findState)
      publishFindState(win)
      try {
        win.overlayView?.webContents.focus()
        win.overlayView?.webContents.send('focus-find', {})
      } catch { /* toolbar gone */ }
      return
    }
    case 'find-query': {
      win.findState = queryFind(win.findState, String(payload.query ?? '').slice(0, 500))
      publishFindState(win)
      runFind(win)
      return
    }
    case 'find-step': {
      runFind(win, payload.backward === true, true)
      return
    }
    case 'find-close':
      closeFindInWindow(win)
      return
    case 'show-download': {
      const path = String(payload.path ?? '')
      if (path !== '' && isAbsolute(path)) {
        try { shell.showItemInFolder(path) } catch { /* path already gone */ }
      }
      return
    }
    case 'overlay-resize': {
      const height = payload.height
      const width = payload.width
      if (typeof height !== 'number' || !Number.isFinite(height) || typeof width !== 'number' || !Number.isFinite(width)) return
      win.overlaySize = { width: Math.max(0, Math.min(4096, Math.ceil(width))), height: Math.max(0, Math.min(4096, Math.ceil(height))) }
      layoutWindow(win)
      return
    }
    case 'suggestions':
      win.overlayView?.webContents.send('suggestions', payload)
      return
    case 'dismiss-suggestions':
      win.toolbarView?.webContents.send('dismiss-suggestions', {})
      return
    // Credential banner answers and the quick-fill key are local to this child:
    // they never reach the parent's session model.
    case 'credential-banner':
    case 'credential-fill':
      credentialToolbarHandler?.(win, action, payload)
      return
    default:
      if (credentialToolbarHandler?.(win, action, payload) === true) return
      process.stderr.write(`[dsh-browser host] unknown toolbar action: ${action}\n`)
  }
}

/** Find the window holding a view, if any. */
export function windowOfView(viewId: string): HostWindow | undefined {
  for (const win of windows.values()) {
    if (win.views.has(viewId)) return win
  }
  return undefined
}

/** Find the window and tab whose page view owns these webContents. */
export function tabTargetForContents(contents: import('electron').WebContents): { windowId: string; viewId: string } | undefined {
  for (const [key, win] of windows) {
    for (const [viewId, entry] of win.views) {
      try {
        if (entry.webContentsView.webContents === contents) return { windowId: key, viewId }
      } catch { /* view was destroyed mid-iteration */ }
    }
  }
  return undefined
}

/** Find the window whose page view owns these webContents. */
export function windowIdForContents(contents: import('electron').WebContents): string | undefined {
  return tabTargetForContents(contents)?.windowId
}

/** Get (or lazily create) the window for a group key. */
export function windowFor(windowId: string | undefined, onViewsDestroyed?: (viewIds: readonly string[]) => void): HostWindow {
  const key = windowId === undefined || windowId === '' ? SHARED_WINDOW_ID : windowId
  const existing = windows.get(key)
  if (existing !== undefined) return existing
  // `show: false` on purpose: creating a window must not be a presentation decision. With `show: true`
  // the window appeared and took the screen the moment the first tool call created it — before any
  // `showView` message could carry `ui.quiet`, so quiet mode had no effect at all on this carrier
  // (measured: the setting was on and the window still popped up). The first presentation decides:
  // quiet shows it inactive, a normal call shows it normally.
  const storedBounds = loadWindowBounds()
  const initialBounds = storedBounds.x !== undefined && storedBounds.y !== undefined
    ? clampWindowBounds(storedBounds, screen.getDisplayMatching({
      x: storedBounds.x,
      y: storedBounds.y,
      width: storedBounds.width,
      height: storedBounds.height,
    }).workArea)
    : storedBounds
  const { maximized: restoreMaximized, ...initialWindowOptions } = initialBounds
  const w = new BrowserWindow({ ...initialWindowOptions, show: false, title: 'dsh-browser' })
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  w.on('closed', () => {
    const closing = windows.get(key)
    windows.delete(key)
    // A BrowserWindow does not destroy its child views: their webContents (the
    // renderer process, its timers and audio) outlive the window unless closed
    // explicitly, so release them here instead of leaking a renderer per window.
    if (closing !== undefined) {
      const destroyedViewIds = [...closing.views.keys()]
      for (const chrome of [closing.toolbarView, closing.overlayView]) {
        try { chrome?.webContents.close() } catch { /* already gone */ }
      }
      for (const view of closing.views.values()) {
        try {
          view.webContentsView.webContents.close()
        } catch {
          // Already destroyed along with the window.
        }
      }
      closing.views.clear()
      onViewsDestroyed?.(destroyedViewIds)
    }
    // The interface is gone for good. Report it, so the plugin ends that session
    // instead of holding one whose window the human already closed. Browsing
    // history and login state live on disk, so the next open starts a clean
    // session rather than resurrecting this one.
    try {
      rpcSocket?.write(JSON.stringify({ id: 0, op: 'viewClosed', windowId: key }) + '\n')
    } catch {
      // Socket already gone (parent shutting down): nothing left to report to.
    }
  })
  const win: HostWindow = { windowId: key, window: w, toolbarView: undefined, views: new Map(), visibleViewId: undefined, lastFocusedViewId: undefined, closeTimer: undefined, closedTabs: [], findState: EMPTY_FIND_STATE, findRequestId: 0, favicons: new Map(), boundsSaveTimer: undefined, restoreMaximized: restoreMaximized === true }
  w.on('close', event => {
    if (win.boundsSaveTimer !== undefined) clearTimeout(win.boundsSaveTimer)
    try { saveWindowBounds(currentWindowBounds(win)) } catch { /* already gone */ }
    windowCloseHandler?.(win, event)
  })
  w.on('move', () => queueBoundsSave(win))
  w.on('maximize', () => queueBoundsSave(win))
  w.on('unmaximize', () => queueBoundsSave(win))
  w.on('app-command', (_event, command) => {
    if (command === 'browser-backward') sendUserAction({ type: 'back', windowId: key })
    if (command === 'browser-forward') sendUserAction({ type: 'forward', windowId: key })
  })
  // Keep every view (and the toolbar) filling the window as the human
  // resizes it; otherwise pages stay at their original size and break.
  w.on('resize', () => { layoutWindow(win); queueBoundsSave(win) })
  // Windows: keyboard input goes only to the FOCUSED webContents, and a window
  // regaining focus (alt-tab, click) does not automatically refocus any view
  // (electron#28163) — the last addChildView keeps the focus. Restore the view
  // the human was last using (click steering via wireFocusRouting), falling
  // back to the visible page view. Windows-only: on macOS/Linux the OS routes
  // keyboard input to the clicked view natively, and forcing focus() on window
  // focus fights the platform — it can leave page inputs untypeable (issue #7).
  w.on('focus', () => {
    if (process.platform !== 'win32') return
    const last = win.lastFocusedViewId
    const wc = last === TOOLBAR_FOCUS ? win.toolbarView?.webContents : last === OVERLAY_FOCUS ? win.overlayView?.webContents
      : last !== undefined ? win.views.get(last)?.webContentsView.webContents
      : undefined
    const fallback = win.visibleViewId !== undefined ? win.views.get(win.visibleViewId)?.webContentsView.webContents : undefined
    try { (wc ?? fallback)?.focus() } catch { /* destroyed */ }
  })
  windows.set(key, win)
  win.toolbarView = createToolbar(win)
  layoutWindow(win)
  return win
}

/** Apply a persisted maximized state only once the window is being presented. */
function applyRestoredMaximized(win: HostWindow): void {
  if (win.restoreMaximized !== true) return
  if (!win.window.isVisible()) return
  win.restoreMaximized = false
  try { win.window.maximize() } catch { /* closing */ }
}

/** Position the toolbar and every page view within a window. */
export function layoutWindow(win: HostWindow): void {
  try {
    const size = win.window.getContentSize() ?? [0, 0]
    const width = size[0] ?? 0
    const height = size[1] ?? 0
    try { win.toolbarView?.setBounds({ x: 0, y: 0, width, height: Math.min(height, TOOLBAR_HEIGHT) }) } catch { /* destroyed */ }
    const overlayWidth = Math.min(width, win.overlaySize?.width || 416)
    const overlayHeight = Math.max(0, Math.min(height - TOOLBAR_HEIGHT, win.overlaySize?.height ?? 0))
    try {
      win.overlayView?.setBounds({ x: width - overlayWidth, y: TOOLBAR_HEIGHT, width: overlayWidth, height: Math.max(1, overlayHeight) })
      win.overlayView?.setVisible(overlayHeight > 0)
    } catch { /* destroyed */ }
    sendToolbar(win, 'toolbar-viewport', height)
    for (const v of win.views.values()) {
      try { v.webContentsView.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width, height: Math.max(0, height - TOOLBAR_HEIGHT) }) } catch { /* destroyed */ }
    }
  } catch { /* window gone */ }
}

/**
 * Route keyboard focus on Windows. Mouse clicks reach any view regardless of
 * focus, but keyboard events go only to the FOCUSED webContents (and a window
 * regaining focus does not refocus any view, electron#28163). Focusing the
 * clicked view on mousedown makes the toolbar and pages behave like a real
 * browser: click the URL bar and type, click the page and type/scroll.
 *
 * Windows-only by design (issue #7): macOS/Linux already route keyboard input
 * to the clicked view natively; calling webContents.focus() from inside the
 * mousedown input-event there interferes with native click-to-focus and can
 * leave login/page inputs unable to receive typed characters.
 */
export function wireFocusRouting(win: HostWindow, view: WebContentsView, focusKey: string): void {
  if (process.platform !== 'win32') return
  view.webContents.on('input-event', (_event, input) => {
    if (input.type !== 'mouseDown') return
    win.lastFocusedViewId = focusKey
    if (win.window.isFocused()) {
      try { view.webContents.focus() } catch { /* destroyed */ }
    }
  })
}

/** Bind browser muscle-memory shortcuts at the webContents level, including while a page has focus. */
export function wireAddressShortcut(win: HostWindow, view: WebContentsView): void {
  view.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    const key = String(input.key ?? '').toLowerCase()
    const chord = (input.control === true || input.meta === true) && input.alt !== true
    if (chord && key === 'l') {
      event.preventDefault()
      try {
        win.toolbarView?.webContents.focus()
        win.toolbarView?.webContents.send('focus-address', {})
      } catch { /* toolbar gone */ }
      return
    }
    if (key === 'escape' && win.findState.open) {
      event.preventDefault()
      closeFindInWindow(win)
      return
    }
    if (isFindShortcut(input)) {
      event.preventDefault()
      handleToolbarAction(win, 'find-open', {})
      return
    }
    if (isReopenClosedTab(input)) {
      event.preventDefault()
      handleToolbarAction(win, 'reopen-closed-tab', {})
      return
    }
    const zoom = zoomShortcut(input)
    if (zoom !== undefined) {
      event.preventDefault()
      applyZoom(win, zoom)
    }
  })
}

/** Create the toolbar view for a window (best-effort; never fatal). */
export function createToolbar(win: HostWindow, overlay = false): WebContentsView | undefined {
  try {
    ensureToolbarFiles()
    const view = new WebContentsView({
      webPreferences: {
        preload: join(TOOLBAR_DIR, 'preload.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    })
    view.setBackgroundColor('#00000000')
    void view.webContents.loadFile(join(TOOLBAR_DIR, overlay ? 'overlay.html' : 'toolbar.html')).catch(() => { /* toolbar loads async */ })
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    view.webContents.on('ipc-message', (_event, channel, ...args) => {
      if (channel !== 'toolbar-action') return
      // Diagnostics only; the parent never parses stderr.
      process.stderr.write(`[dsh-browser host] toolbar action: ${String(args[0] ?? '')}\n`)
      handleToolbarAction(win, String(args[0] ?? ''), (args[1] ?? {}) as Record<string, unknown>)
    })
    // Once the toolbar page is up, push the current tab strip so it is not
    // empty until the first navigation event.
    view.webContents.on('dom-ready', () => { syncToolbar(win); publishFindState(win); layoutWindow(win) })
    wireFocusRouting(win, view, overlay ? OVERLAY_FOCUS : TOOLBAR_FOCUS)
    wireAddressShortcut(win, view)
    win.window.contentView.addChildView(view)
    if (overlay) view.setVisible(false)
    else win.overlayView = createToolbar(win, true)
    return view
  } catch (error) {
    process.stderr.write(`[dsh-browser host] toolbar creation failed: ${String(error)}\n`)
    return undefined
  }
}

/** Push the window's tab strip state to its toolbar. */
export function syncToolbar(win: HostWindow): void {
  if (win.toolbarView === undefined) return
  const tabs: Array<{ viewId: string; title: string; url: string; active: boolean; loading: boolean; audible: boolean; muted: boolean; favicon?: string }> = []
  for (const [viewId, v] of win.views) {
    let title = ''
    let url = ''
    let loading = false
    let audible = false
    let muted = false
    try {
      const contents = v.webContentsView.webContents
      title = contents.getTitle()
      url = contents.getURL()
      loading = contents.isLoading()
      audible = contents.isCurrentlyAudible()
      muted = contents.isAudioMuted()
    } catch { /* destroyed */ }
    tabs.push({ viewId, title, url, active: viewId === win.visibleViewId, loading, audible, muted, ...win.favicons.has(viewId) ? { favicon: win.favicons.get(viewId) } : {} })
  }
  try {
    sendToolbar(win, 'tabs', { tabs, history: toolbarHistory().slice(0, 200) })
  } catch { /* toolbar not loaded yet */ }
}

/** Set a window's title: dsh-browser [label] — page title — url. */
export function updateWindowTitle(win: HostWindow, viewId: string | undefined, label: string | undefined): void {
  try {
    let title = 'dsh-browser'
    if (label !== undefined && label !== '') title += ` [${label.slice(0, 48)}]`
    const entry = viewId !== undefined ? win.views.get(viewId) : undefined
    if (entry !== undefined) {
      const pageTitle = entry.webContentsView.webContents.getTitle()
      const url = entry.webContentsView.webContents.getURL()
      if (pageTitle !== '') title += ` — ${pageTitle}`
      if (url !== '' && url !== 'about:blank') title += ` — ${url}`
    }
    win.window.setTitle(title)
  } catch { /* destroyed */ }
}

/**
 * Make one view the visible (topmost) one WITHIN its window, leaving the window itself alone.
 *
 * Split out of {@link showViewInWindow} for quiet-mode capture: a screenshot still has to look
 * at the active tab rather than another tab of the same window, but it must not show, restore,
 * raise or focus the window to do it. Everything here is contentView-local.
 * @param win - the window holding the view.
 * @param viewId - the view to reveal.
 * @param label - session/task label, when known, for the window title.
 */
export function revealViewInWindow(win: HostWindow, viewId: string, label?: string): void {
  const entry = win.views.get(viewId)
  if (entry === undefined) return
  // A navigation replaced this view's renderer, and the new one has no
  // display surface yet. Chromium drops CDP synthesized input (Input.*) for a
  // view without a surface, which silently swallowed the FIRST click/keystroke
  // after every navigation — and because the view was already the visible one,
  // the dance below used to be skipped entirely. Force it once.
  const mustRepresent = entry.needsRepresent
  if (mustRepresent) {
    try { entry.webContentsView.setVisible(false) } catch { /* destroyed */ }
  }
  if (win.visibleViewId !== viewId || mustRepresent) {
    // The find session moves with the visible tab. Clear the outgoing page's
    // highlights before hiding it; otherwise closing the bar later reaches only
    // the new visible page and the old tab keeps stale match selection.
    if (win.findState.open && win.visibleViewId !== undefined && win.visibleViewId !== viewId) {
      try { win.views.get(win.visibleViewId)?.webContentsView.webContents.stopFindInPage('clearSelection') } catch { /* page gone */ }
    }
    // Hide every other view in THIS window, then show and RAISE the target
    // (topmost child wins). When the target is already visible, skip the
    // remove/re-add dance — doing it on every operation flickered.
    for (const v of win.views.values()) {
      if (v === entry) continue
      try { v.webContentsView.setVisible(false) } catch { /* destroyed */ }
    }
    entry.webContentsView.setVisible(true)
    try {
      win.window.contentView.removeChildView(entry.webContentsView)
      win.window.contentView.addChildView(entry.webContentsView)
      // A tab switch must not cover floating controls whose height is unchanged.
      if (win.toolbarView !== undefined) win.window.contentView.addChildView(win.toolbarView)
      if (win.overlayView !== undefined) win.window.contentView.addChildView(win.overlayView)
    } catch { /* window closing */ }
    win.visibleViewId = viewId
    entry.needsRepresent = false
    refreshFindInWindow(win)
    syncToolbar(win)
  }
  // Always refresh the title: it reflects the CURRENT page of the visible
  // view, which changes as the agent navigates.
  updateWindowTitle(win, viewId, label)
}

/**
 * Make one view the visible one within its window, and — outside quiet mode — raise the window.
 * @param win - the window holding the view.
 * @param viewId - the view to present.
 * @param label - session/task label, when known, for the window title.
 * @param quiet - `ui.quiet`: present without taking the screen over.
 * @param _needSurface - pre-input barrier flag retained by the RPC protocol. Quiet presentation
 *   opens a new visible window without activation and preserves an existing foreground page.
 */
export function showViewInWindow(win: HostWindow, viewId: string, label?: string, quiet = false, _needSurface = false): void {
  if (quiet) {
    if (win.window.isMinimized()) return
    // Preserve the page the operator is actively reading. Other views remain addressable by
    // their own CDP session, without switching the foreground window's selected page.
    if (win.window.isFocused() && win.visibleViewId !== viewId) return
    revealViewInWindow(win, viewId, label)
    // Quiet means a normal usable window without activation, including on the first open.
    // An invisible surface made the browser look broken even after navigation succeeded.
    if (win.window.getOpacity() === 0) {
      win.window.setOpacity(1)
      win.window.setSkipTaskbar(false)
      win.window.setFocusable(true)
    }
    if (!win.window.isVisible()) win.window.showInactive()
    applyRestoredMaximized(win)
    return
  }
  revealViewInWindow(win, viewId, label)
  try {
    if (win.window.getOpacity() === 0) {
      win.window.setFocusable(true)
      win.window.setOpacity(1)
      win.window.setSkipTaskbar(false)
    }
    if (!win.window.isVisible()) win.window.show()
    win.window.moveTop()
    applyRestoredMaximized(win)
  } catch { /* closing */ }
}

/** Close a session window once its last view is gone (deferred, flicker-free). */
export function scheduleWindowClose(win: HostWindow): void {
  if (win.windowId === SHARED_WINDOW_ID) return // shared fallback persists
  if (win.closeTimer !== undefined) clearTimeout(win.closeTimer)
  win.closeTimer = setTimeout(() => {
    win.closeTimer = undefined
    if (win.views.size > 0) return // a new tab arrived; keep the window
    try { win.window.close() } catch { /* already gone */ }
  }, 250)
}
