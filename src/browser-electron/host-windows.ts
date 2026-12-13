import { BrowserWindow, shell, WebContentsView } from 'electron'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { withTimeoutShared } from './timing.ts'

/** CDP protocol version attached to every view's debugger. */
export const CDP_VERSION = '1.3'

export { MAX_DOWNLOAD_BYTES } from './page-download.ts'

/** Toolbar height in CSS px: nav row + tab strip. Page views sit below it. */
export const TOOLBAR_HEIGHT = 64

/** Temporary dropdown overlay height while history autocomplete is open. */
export const TOOLBAR_OVERLAY_HEIGHT = 176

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
  /** Views by viewId, in creation order (the tab strip's order). */
  readonly views: Map<string, HostView>
  /** The visible (topmost) view id within this window. */
  visibleViewId: string | undefined
  /** The last view the human clicked (focus steering target on refocus). */
  lastFocusedViewId: string | undefined
  /** Deferred close: the last view may be re-created immediately (closeTab keeps one blank tab). */
  closeTimer: ReturnType<typeof setTimeout> | undefined
  /** Whether the autocomplete dropdown is temporarily overlaying the page. */
  toolbarOverlayOpen: boolean
}

/** Fallback group for views whose groupView never arrived (defensive only). */
export const SHARED_WINDOW_ID = 'shared'

/** Focus key for the toolbar view (it is not in win.views). */
export const TOOLBAR_FOCUS = '\u0000toolbar'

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

const TOOLBAR_PRELOAD = `const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('bridge', {
  post: (action, payload) => ipcRenderer.send('toolbar-action', action, payload),
  onTabs: cb => ipcRenderer.on('tabs', (_e, payload) => cb(payload)),
  onDownloads: cb => ipcRenderer.on('downloads', (_e, payload) => cb(payload)),
  onError: cb => ipcRenderer.on('user-action-error', (_e, text) => cb(text)),
  onBanner: cb => ipcRenderer.on('credential-banner', (_e, payload) => cb(payload)),
})
ipcRenderer.on('focus-address', () => {
  const el = document.getElementById('addr')
  if (el) { el.focus(); el.select() }
})
`

const TOOLBAR_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
:root { color-scheme: light dark; }
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { height: 100%; overflow: hidden; font-family: system-ui, "Segoe UI", sans-serif; font-size: 12px; }
body { display: flex; flex-direction: column; background: #2b2d31; color: #e8e8e8; position: relative; }
#loadbar { position: absolute; left: 0; top: 0; width: 0; height: 2px; background: #59a8ff; opacity: 0; z-index: 4; transition: opacity .15s; }
#loadbar.on { opacity: 1; width: 100%; animation: loadslide 1s linear infinite; }
@keyframes loadslide { from { transform: translateX(-100%) scaleX(.35); } to { transform: translateX(100%) scaleX(.35); } }
.nav { display: flex; align-items: center; gap: 4px; padding: 4px 6px; height: 32px; position: relative; z-index: 2; }
button.tool { background: transparent; border: none; color: inherit; width: 28px; height: 24px; border-radius: 4px; cursor: pointer; font-size: 13px; line-height: 1; flex: 0 0 auto; }
button.tool:hover { background: rgba(255,255,255,.12); }
.addrwrap { flex: 1; min-width: 0; position: relative; height: 24px; }
#addr { width: 100%; min-width: 0; height: 24px; border: 1px solid rgba(255,255,255,.18); border-radius: 12px; background: rgba(255,255,255,.08); color: inherit; padding: 0 12px; font-size: 12px; outline: none; }
#suggest { display: none; position: absolute; left: 0; right: 0; top: 27px; z-index: 8; overflow: hidden; border: 1px solid rgba(255,255,255,.16); border-radius: 7px; background: #202226; box-shadow: 0 8px 24px rgba(0,0,0,.45); }
#suggest.open { display: block; }
.srow { padding: 3px 9px; cursor: pointer; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.srow .st, .srow .su { display: inline; }
.srow .su { margin-left: 7px; }
.srow.active, .srow:hover { background: rgba(255,255,255,.13); }
.srow .st { font-size: 12px; }
.srow .su { color: #9ca7b8; font-size: 10px; overflow: hidden; text-overflow: ellipsis; }
#addr:focus { border-color: #4a90d9; background: rgba(255,255,255,.14); }
#newtab { font-size: 15px; }
.strip { display: flex; align-items: stretch; gap: 2px; padding: 0 6px 4px; height: 30px; overflow-x: auto; }
.strip::-webkit-scrollbar { height: 4px; }
.tab { display: flex; align-items: center; gap: 6px; max-width: 180px; min-width: 90px; height: 24px; padding: 0 4px 0 10px; border-radius: 6px; background: rgba(255,255,255,.06); cursor: pointer; white-space: nowrap; flex: 0 0 auto; }
.tab:hover { background: rgba(255,255,255,.12); }
.tab.active { background: #3d4148; }
.tab .tt { overflow: hidden; text-overflow: ellipsis; flex: 1; }
.tab .x { width: 15px; height: 15px; border-radius: 3px; text-align: center; line-height: 15px; font-size: 10px; flex: 0 0 auto; }
.tab .x:hover { background: rgba(255,255,255,.25); }
.tab .audio { width: 16px; height: 16px; border-radius: 3px; text-align: center; line-height: 16px; font-size: 11px; flex: 0 0 auto; }
.tab .audio:hover { background: rgba(255,255,255,.25); }
#dls { position: absolute; right: 8px; bottom: 4px; z-index: 7; display: none; max-width: 300px; padding: 5px 7px; border: 1px solid rgba(255,255,255,.16); border-radius: 6px; background: #202226; box-shadow: 0 5px 18px rgba(0,0,0,.4); font-size: 11px; }
#dls.open { display: flex; align-items: center; gap: 7px; }
#dls .dname { max-width: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#dls button { border: 0; border-radius: 4px; background: #3c6ea8; color: white; padding: 2px 6px; font-size: 10px; cursor: pointer; }
#err { height: 0; overflow: hidden; font-size: 11px; color: #ff9090; padding: 0 8px; transition: height .15s; }
#err.show { height: 17px; }
#banner { display: none; align-items: center; gap: 6px; padding: 3px 8px; font-size: 11px; background: rgba(74,144,217,.16); }
#banner.show { display: flex; }
#banner .text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#banner button { background: rgba(255,255,255,.14); border: none; color: inherit; border-radius: 4px; padding: 2px 8px; cursor: pointer; font-size: 11px; }
#banner button:hover { background: rgba(255,255,255,.28); }
</style>
</head>
<body>
  <div id="loadbar"></div>
  <div class="nav">
    <button class="tool" id="back" title="Back">&#9664;</button>
    <button class="tool" id="fwd" title="Forward">&#9654;</button>
    <button class="tool" id="reload" title="Reload">&#10227;</button>
    <div class="addrwrap"><input id="addr" placeholder="Search or enter address" spellcheck="false"><div id="suggest"></div></div>
    <button class="tool" id="fillkey" title="Fill saved sign-in">&#128273;</button>
    <button class="tool" id="newtab" title="New tab">&#43;</button>
  </div>
  <div class="strip" id="strip"></div>
  <div id="dls"></div>
  <div id="banner"><span class="text" id="bannertext"></span><button id="bannerok"></button><button id="bannerno">Not now</button></div>
  <div id="err"></div>
<script>
// The body runs inside an IIFE on purpose. The preload above exposes
// window.bridge via contextBridge.exposeInMainWorld(), which installs a
// NON-CONFIGURABLE global property. A top-level const/let named bridge here
// would hit HasRestrictedGlobalProperty and throw a SyntaxError at PARSE time
// — an early error, so the whole script is discarded: nothing gets bound, the
// address bar and nav buttons go silently dead, and the user sees no error.
// Function scope sidesteps that check (the tb name below stops the collision
// from returning by habit) and keeps these bindings off the page global.
// Keep this block free of backticks — it lives inside a TS template literal.
(() => {
const tb = window.bridge
const addr = document.getElementById('addr')
const strip = document.getElementById('strip')
const errBox = document.getElementById('err')
const suggest = document.getElementById('suggest')
const loadbar = document.getElementById('loadbar')
const dls = document.getElementById('dls')
const reloadBtn = document.getElementById('reload')
let showErrT = 0
let historyEntries = []
let suggestions = []
let suggestIndex = -1
let suggestOpen = false
let activeLoading = false
let activeViewId = ''
let downloadHideT = 0
function showErr(text) {
  errBox.textContent = String(text)
  errBox.classList.add('show')
  clearTimeout(showErrT)
  showErrT = setTimeout(() => errBox.classList.remove('show'), 5000)
}
function post(action, payload) { tb.post(action, payload || {}) }
function selectAddress() {
  if (typeof addr.focus === 'function') addr.focus()
  if (typeof addr.select === 'function') addr.select()
}
function rankHistory(query) {
  const q = String(query || '').trim().toLowerCase()
  if (q === '') return []
  const seen = {}
  const rows = []
  for (const entry of historyEntries) {
    const url = String(entry && entry.url || '')
    if (url === '' || seen[url]) continue
    seen[url] = true
    const title = String(entry && entry.title || '')
    const ul = url.toLowerCase()
    const tl = title.toLowerCase()
    const bare = ul.replace(new RegExp('^https?://'), '')
    let host = bare
    try { host = new URL(url).hostname.toLowerCase() } catch (error) {}
    let score = 0
    if (ul.indexOf(q) === 0) score = 120
    else if (bare.indexOf(q) === 0) score = 110
    else if (host.indexOf(q) === 0) score = 100
    else if (tl.indexOf(q) === 0) score = 80
    else if (tl.indexOf(q) !== -1) score = 45
    else if (bare.indexOf(q) !== -1) score = 25
    if (score > 0) rows.push({ url: url, title: title, score: score })
  }
  rows.sort((a, b) => b.score - a.score)
  return rows.slice(0, 8)
}
function hideSuggestions() {
  const wasOpen = suggestOpen
  suggestOpen = false
  suggestIndex = -1
  suggestions = []
  suggest.classList.remove('open')
  suggest.textContent = ''
  if (wasOpen) post('autocomplete-overlay', { open: false })
}
function chooseSuggestion(row) {
  if (!row) return
  addr.value = row.url
  hideSuggestions()
  post('navigate', { url: row.url })
  addr.blur()
}
function renderSuggestions() {
  suggestions = rankHistory(addr.value)
  suggestIndex = -1
  suggest.textContent = ''
  if (suggestions.length === 0) { hideSuggestions(); return }
  if (!suggestOpen) {
    suggestOpen = true
    post('autocomplete-overlay', { open: true })
  }
  for (const row of suggestions) {
    const el = document.createElement('div')
    el.className = 'srow'
    const st = document.createElement('div')
    st.className = 'st'
    st.textContent = row.title !== '' ? row.title : row.url
    const su = document.createElement('div')
    su.className = 'su'
    su.textContent = row.url
    el.appendChild(st)
    el.appendChild(su)
    el.onmousedown = e => {
      if (e && typeof e.preventDefault === 'function') e.preventDefault()
      chooseSuggestion(row)
    }
    suggest.appendChild(el)
  }
  suggest.classList.add('open')
}
function markSuggestion() {
  for (let i = 0; i < suggest.children.length; i += 1) {
    suggest.children[i].className = 'srow' + (i === suggestIndex ? ' active' : '')
  }
}
document.getElementById('back').onclick = () => post('back')
document.getElementById('fwd').onclick = () => post('forward')
document.getElementById('reload').onclick = () => post(activeLoading ? 'stop' : 'reload', activeLoading && activeViewId !== '' ? { viewId: activeViewId } : {})
document.getElementById('newtab').onclick = () => {
  const v = addr.value.trim()
  post('new-tab', v !== '' ? { url: v } : {})
  addr.value = ''
  hideSuggestions()
}
addr.addEventListener('keydown', e => {
  if (e.isComposing || e.keyCode === 229) return
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (suggestions.length > 0) {
      if (e && typeof e.preventDefault === 'function') e.preventDefault()
      suggestIndex = e.key === 'ArrowDown'
        ? (suggestIndex + 1) % suggestions.length
        : (suggestIndex <= 0 ? suggestions.length - 1 : suggestIndex - 1)
      markSuggestion()
    }
    return
  }
  if (e.key === 'Escape') { hideSuggestions(); return }
  if (e.key === 'Enter') {
    if (suggestIndex >= 0 && suggestions[suggestIndex]) { chooseSuggestion(suggestions[suggestIndex]); return }
    const v = addr.value.trim()
    if (v !== '') { post('navigate', { url: v }); addr.blur(); hideSuggestions() }
  }
})
addr.addEventListener('input', renderSuggestions)
addr.addEventListener('focus', selectAddress)
addr.addEventListener('click', selectAddress)
addr.addEventListener('blur', () => setTimeout(hideSuggestions, 120))
if (typeof document.addEventListener === 'function') {
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key || '').toLowerCase() === 'l') {
      if (typeof e.preventDefault === 'function') e.preventDefault()
      selectAddress()
    }
  })
}
tb.onTabs(payload => {
  const tabs = (payload && payload.tabs) || []
  historyEntries = (payload && payload.history) || []
  strip.textContent = ''
  for (const t of tabs) {
    const el = document.createElement('div')
    el.className = 'tab' + (t.active ? ' active' : '')
    const tt = document.createElement('span')
    tt.className = 'tt'
    tt.textContent = (t.title && t.title !== '') ? t.title : ((t.url && t.url !== '' && t.url !== 'about:blank') ? t.url : 'New tab')
    tt.title = t.url || ''
    el.appendChild(tt)
    if (t.audible || t.muted) {
      const audio = document.createElement('span')
      audio.className = 'audio'
      audio.textContent = t.muted ? '\\u{1f507}' : '\\u{1f50a}'
      audio.title = t.muted ? 'Unmute tab' : 'Mute tab'
      audio.onclick = e => { e.stopPropagation(); post('toggle-mute', { viewId: t.viewId }) }
      el.appendChild(audio)
    }
    const x = document.createElement('span')
    x.className = 'x'
    x.textContent = '\\u2715'
    x.onclick = e => { e.stopPropagation(); post('close', { viewId: t.viewId }) }
    el.appendChild(x)
    el.onclick = () => post('activate', { viewId: t.viewId })
    strip.appendChild(el)
  }
  const act = tabs.find(t => t.active)
  activeViewId = act && act.viewId ? String(act.viewId) : ''
  activeLoading = !!(act && act.loading)
  reloadBtn.textContent = activeLoading ? '\\u00d7' : '\\u27f3'
  reloadBtn.title = activeLoading ? 'Stop loading' : 'Reload'
  if (activeLoading) loadbar.classList.add('on')
  else loadbar.classList.remove('on')
  if (act && document.activeElement !== addr) addr.value = act.url || ''
})
if (tb.onDownloads) tb.onDownloads(payload => {
  const rows = (payload && payload.downloads) || []
  const row = rows.find(d => d.state === 'progressing') || rows[0]
  dls.textContent = ''
  clearTimeout(downloadHideT)
  downloadHideT = 0
  if (!row) { dls.classList.remove('open'); return }
  const name = document.createElement('span')
  name.className = 'dname'
  name.textContent = row.filename || 'download'
  const state = document.createElement('span')
  const total = Number(row.total || 0)
  const received = Number(row.received || 0)
  state.textContent = row.state === 'completed'
    ? 'done'
    : row.state === 'progressing' && total > 0
      ? Math.floor(received * 100 / total) + '%'
      : row.state === 'progressing'
        ? Math.max(0, Math.floor(received / 1024)) + ' KB'
        : String(row.state || '')
  dls.appendChild(name)
  dls.appendChild(state)
  if (row.state === 'completed' && row.path) {
    const show = document.createElement('button')
    show.textContent = 'Show in folder'
    show.onclick = () => post('show-download', { path: row.path })
    dls.appendChild(show)
  }
  dls.classList.add('open')
  if (!rows.some(d => d.state === 'progressing')) {
    downloadHideT = setTimeout(() => dls.classList.remove('open'), row.state === 'completed' ? 8000 : 5000)
  }
})
tb.onError(text => showErr(text))
document.getElementById('fillkey').onclick = () => post('credential-fill')
const bannerBox = document.getElementById('banner')
const bannerText = document.getElementById('bannertext')
const bannerOk = document.getElementById('bannerok')
let bannerId = ''
tb.onBanner(payload => {
  if (!payload || typeof payload.id !== 'string') {
    bannerId = ''
    bannerBox.classList.remove('show')
    return
  }
  bannerId = payload.id
  const origin = String(payload.origin || '')
  const username = String(payload.username || '')
  if (payload.kind === 'update') {
    bannerText.textContent = 'Update the saved password for ' + username + ' on ' + origin + '?'
    bannerOk.textContent = 'Update'
  } else if (payload.kind === 'otpauth') {
    bannerText.textContent = 'Attach two-factor codes to the saved login for ' + origin + '?'
    bannerOk.textContent = 'Attach 2FA'
  } else {
    bannerText.textContent = 'Save the password for ' + username + ' on ' + origin + '?'
    bannerOk.textContent = 'Save'
  }
  bannerBox.classList.add('show')
})
bannerOk.onclick = () => { if (bannerId !== '') post('credential-banner', { id: bannerId, choice: 'confirm' }) }
document.getElementById('bannerno').onclick = () => { if (bannerId !== '') post('credential-banner', { id: bannerId, choice: 'dismiss' }) }
})()
</script>
</body>
</html>
`

/** Temp dir for the toolbar files; written once per process. */
export const TOOLBAR_DIR = join(tmpdir(), `dsh-browser-toolbar-${process.pid}`)
let toolbarFilesReady = false

/** Write the toolbar's html + preload to disk once. */
export function ensureToolbarFiles(): void {
  if (toolbarFilesReady) return
  toolbarFilesReady = true
  mkdirSync(TOOLBAR_DIR, { recursive: true })
  writeFileSync(join(TOOLBAR_DIR, 'preload.js'), TOOLBAR_PRELOAD)
  writeFileSync(join(TOOLBAR_DIR, 'toolbar.html'), TOOLBAR_HTML)
}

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

/** Route one toolbar interaction to the parent (which owns the session model). */
function handleToolbarAction(win: HostWindow, action: string, payload: Record<string, unknown>): void {
  const windowId = win.windowId
  switch (action) {
    case 'navigate': {
      const url = normalizeUrl(String(payload.url ?? ''))
      if (url === '') return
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
    case 'show-download': {
      const path = String(payload.path ?? '')
      if (path !== '' && isAbsolute(path)) {
        try { shell.showItemInFolder(path) } catch { /* path already gone */ }
      }
      return
    }
    case 'autocomplete-overlay': {
      const open = payload.open === true
      if (win.toolbarOverlayOpen !== open) {
        win.toolbarOverlayOpen = open
        if (open && win.toolbarView !== undefined) {
          try {
            win.window.contentView.removeChildView(win.toolbarView)
            win.window.contentView.addChildView(win.toolbarView)
          } catch { /* window closing */ }
        }
        layoutWindow(win)
      }
      return
    }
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
  const w = new BrowserWindow({ width: 1400, height: 900, show: false, title: 'dsh-browser' })
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  w.on('closed', () => {
    const closing = windows.get(key)
    windows.delete(key)
    // A BrowserWindow does not destroy its child views: their webContents (the
    // renderer process, its timers and audio) outlive the window unless closed
    // explicitly, so release them here instead of leaking a renderer per window.
    if (closing !== undefined) {
      const destroyedViewIds = [...closing.views.keys()]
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
  const win: HostWindow = { windowId: key, window: w, toolbarView: undefined, views: new Map(), visibleViewId: undefined, lastFocusedViewId: undefined, closeTimer: undefined, toolbarOverlayOpen: false }
  w.on('close', event => {
    windowCloseHandler?.(win, event)
  })
  // Keep every view (and the toolbar) filling the window as the human
  // resizes it; otherwise pages stay at their original size and break.
  w.on('resize', () => layoutWindow(win))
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
    const wc = last === TOOLBAR_FOCUS ? win.toolbarView?.webContents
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

/** Position the toolbar and every page view within a window. */
export function layoutWindow(win: HostWindow): void {
  try {
    const size = win.window.getContentSize() ?? [0, 0]
    const width = size[0] ?? 0
    const height = size[1] ?? 0
    try { win.toolbarView?.setBounds({ x: 0, y: 0, width, height: TOOLBAR_HEIGHT + (win.toolbarOverlayOpen ? TOOLBAR_OVERLAY_HEIGHT : 0) }) } catch { /* destroyed */ }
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

/** Bind Ctrl/Cmd+L at the webContents level so it also works while a page has focus. */
export function wireAddressShortcut(win: HostWindow, view: WebContentsView): void {
  view.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    if (String(input.key ?? '').toLowerCase() !== 'l') return
    if ((input.control !== true && input.meta !== true) || input.alt === true) return
    event.preventDefault()
    try {
      win.toolbarView?.webContents.focus()
      win.toolbarView?.webContents.send('focus-address', {})
    } catch { /* toolbar gone */ }
  })
}

/** Create the toolbar view for a window (best-effort; never fatal). */
export function createToolbar(win: HostWindow): WebContentsView | undefined {
  try {
    ensureToolbarFiles()
    const view = new WebContentsView({
      webPreferences: {
        preload: join(TOOLBAR_DIR, 'preload.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    })
    void view.webContents.loadFile(join(TOOLBAR_DIR, 'toolbar.html')).catch(() => { /* toolbar loads async */ })
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    view.webContents.on('ipc-message', (_event, channel, ...args) => {
      if (channel !== 'toolbar-action') return
      // Diagnostics only; the parent never parses stderr.
      process.stderr.write(`[dsh-browser host] toolbar action: ${String(args[0] ?? '')}\n`)
      handleToolbarAction(win, String(args[0] ?? ''), (args[1] ?? {}) as Record<string, unknown>)
    })
    // Once the toolbar page is up, push the current tab strip so it is not
    // empty until the first navigation event.
    view.webContents.on('dom-ready', () => syncToolbar(win))
    wireFocusRouting(win, view, TOOLBAR_FOCUS)
    wireAddressShortcut(win, view)
    win.window.contentView.addChildView(view)
    return view
  } catch (error) {
    process.stderr.write(`[dsh-browser host] toolbar creation failed: ${String(error)}\n`)
    return undefined
  }
}

/** Push the window's tab strip state to its toolbar. */
export function syncToolbar(win: HostWindow): void {
  if (win.toolbarView === undefined) return
  const tabs: Array<{ viewId: string; title: string; url: string; active: boolean; loading: boolean; audible: boolean; muted: boolean }> = []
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
    tabs.push({ viewId, title, url, active: viewId === win.visibleViewId, loading, audible, muted })
  }
  try {
    win.toolbarView.webContents.send('tabs', { tabs, history: toolbarHistory().slice(0, 200) })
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
    } catch { /* window closing */ }
    win.visibleViewId = viewId
    entry.needsRepresent = false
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
  } catch { /* closing */ }
}

/** Close a session window once its last view is gone (deferred, flicker-free). */
export function scheduleWindowClose(win: HostWindow): void {
  if (win.windowId === SHARED_WINDOW_ID) return // shared fallback persists
  if (win.closeTimer !== undefined) clearTimeout(win.closeTimer)
  win.closeTimer = setTimeout(() => {
    win.closeTimer = undefined
    if (win.views.size > 0) return // a new tab arrived; keep the window
    try { win.toolbarView?.webContents.close() } catch { /* already gone */ }
    try { win.window.close() } catch { /* already gone */ }
  }, 250)
}

