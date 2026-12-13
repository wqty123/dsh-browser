import { ElectronAutofillHost } from './autofill-host.ts'
import {
  assignments,
  CDP_VERSION,
  COMMAND_TIMEOUT_MS,
  FOCUS_SETTLE_MS,
  layoutWindow,
  normalizeUrl,
  primeRenderer,
  reply,
  RENDERER_PRIME_TIMEOUT_MS,
  revealViewInWindow,
  scheduleWindowClose,
  sendUserAction,
  setCredentialToolbarHandler,
  setInteractiveCloseHandler,
  setRpcSocket,
  setToolbarHistoryProvider,
  invalidateToolbarHistoryCache,
  setWindowCloseHandler,
  SHARED_WINDOW_ID,
  showViewInWindow,
  syncToolbar,
  TOOLBAR_DIR,
  TOOLBAR_FOCUS,
  TOOLBAR_HEIGHT,
  updateWindowTitle,
  windows,
  windowFor,
  windowOfView,
  wireAddressShortcut,
  wireFocusRouting,
  withTimeout,
} from './host-windows.ts'
import type { HostView, HostWindow } from './host-windows.ts'

import { hostMessages } from '../../assets/browser-messages.mjs'
import { LOOPBACK_IPV4, BROWSER_PROFILE_DIR } from '../../assets/browser-policy.mjs'
/**
 * Self-hosted Electron browser host (child side): the Electron main process
 * spawned by {@link RemoteElectronViewHost}. Owns one `BrowserWindow` PER
 * SESSION (each session's views live in their own window) plus a browser
 * toolbar (address bar, back/forward/reload, tab strip) that makes the
 * built-in browser usable as a real browser by the human — every window has
 * its own toolbar. Views are `WebContentsView`s driven over
 * `webContents.debugger` (CDP); user toolbar actions are routed back to the
 * parent so the agent and the human always share one tab/navigation model.
 *
 * Protocol (one JSON object per line, both directions):
 *   <- { id, op: 'ping' } | { id, op: 'createView', viewId } |
 *      { id, op: 'destroyView', viewId } | { id, op: 'showView', viewId } |
 *      { id, op: 'groupView', viewId, windowId, label? } |
 *      { id, op: 'command', viewId, method, params } |
 *      { id, op: 'focus', viewId } |
 *      { id, op: 'userActionError', windowId, message }
 *   -> { id: 0, op: 'hello', token } (our FIRST message — proves we know the
 *      parent's stdin token; the parent refuses the connection otherwise)
 *   -> { id, ok: true, result? } | { id, ok: false, err }
 *   -> { id: 0, op: 'userAction', action } (fire-and-forget; no reply)
 *
 * The parent never parses stderr, so diagnostics may go there freely.
 * @module dsh-browser/browser-electron/host-main
 */

import { app, BrowserWindow, dialog, Menu, session, shell, WebContentsView } from 'electron'
import {
  AUTOMATION_CONTROLLED_SWITCH,
  AUTOMATION_CONTROLLED_VALUE,
  cleanUserAgent,
  webdriverGuardCommand,
} from './stealth.ts'
import {
  overlayScript,
  overlayDisposeScript,
  referenceMenuTemplate,
  standaloneScript,
  REFERENCE_INTENT_CHANNEL,
  MAX_REFERENCE_COMMENT,
  MAX_REFERENCE_TEXT,
} from '../browser-reference/entry.ts'
import { validateFrozenCapture } from '../browser-reference/page-script.ts'
import { createInterface } from 'node:readline'
import { createConnection } from 'node:net'
import { mkdirSync, watch, writeFileSync } from 'node:fs'
import { downloadSystemBrowserPage } from './system-browser-download.ts'
import { electronRuntimeDiagnosticLines } from './runtime-diagnostics.ts'
import { createRpcLineReader } from './rpc-input.ts'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { withTimeoutShared } from './timing.ts'
import { dshHome } from '../host/paths.ts'
import { CdpNetworkBuffer, CDP_NETWORK_ENABLE_PARAMS } from './cdp-network-buffer.ts'
import { ElectronStabilityRuntime, type StabilityBrowserWindow, type StabilityEvent, type StabilityHostWindow, type StabilityWebContents } from './host-stability-runtime.ts'
import { HistoryStore, visitedHistoryPath } from '../host/history-store.ts'
import { SettingsStore, settingsPath } from '../host/settings-store.ts'
import { upsertDownloadToast, type DownloadToastItem } from './download-toast.ts'

const networkHistory = new CdpNetworkBuffer()
const toolbarHistoryStore = new HistoryStore()
const toolbarSettings = new SettingsStore()
setToolbarHistoryProvider(() => {
  const history = toolbarSettings.get().history
  toolbarHistoryStore.updateLimits({ maxEntries: history.maxEntries, maxAgeDays: history.maxAgeDays })
  return toolbarHistoryStore.list({ limit: 200 })
})

// The parent process owns visit writes; the file is the shared truth. Watching its
// directory refreshes open toolbars after quick navigations or retention edits,
// where no tab event would otherwise arrive before the user's next autocomplete key.
try {
  const historyFile = visitedHistoryPath()
  const watchedFiles = new Set([basename(historyFile), basename(settingsPath())])
  mkdirSync(dirname(historyFile), { recursive: true })
  const watcher = watch(dirname(historyFile), { persistent: false }, (_event, filename) => {
    if (filename !== undefined && !watchedFiles.has(String(filename))) return
    invalidateToolbarHistoryCache()
    for (const win of windows.values()) syncToolbar(win)
  })
  watcher.on('error', () => { /* autocomplete falls back to the tab-event snapshots */ })
} catch { /* history autocomplete still refreshes on tab events */ }
const downloadToastRowsByWindow = new Map<string, DownloadToastItem[]>()
let downloadToastSeq = 0

const stability = new ElectronStabilityRuntime({
  dialog,
  shell,
  sendUserAction,
  log: line => process.stderr.write(`[dsh-browser host] ${line}\n`),
})

const autofill = new ElectronAutofillHost({
  evaluate: (viewId, expression) => {
    const win = windowOfView(viewId)
    const entry = win?.views.get(viewId)
    if (entry === undefined) return
    void entry.webContentsView.webContents.debugger.sendCommand('Runtime.evaluate', { expression, returnByValue: true }).catch(() => {})
  },
  showBanner: (windowId, banner) => {
    const win = windows.get(windowId)
    try { win?.toolbarView?.webContents.send('credential-banner', banner) } catch { /* toolbar not loaded */ }
  },
  log: line => process.stderr.write(`[dsh-browser host] ${line}\n`),
})

setCredentialToolbarHandler((win, action, payload) => {
  if (action === 'credential-banner') {
    void autofill.bannerAction(win.windowId, payload)
    return true
  }
  if (action === 'credential-fill') {
    const viewId = win.visibleViewId
    const entry = viewId === undefined ? undefined : win.views.get(viewId)
    if (viewId !== undefined && entry !== undefined) {
      void autofill.fillActive({ viewId, windowId: win.windowId, url: entry.webContentsView.webContents.getURL() })
    }
    return true
  }
  return false
})

setInteractiveCloseHandler((win, viewId) => {
  const entry = win.views.get(viewId)
  if (entry === undefined) return false
  return stability.closeInteractively(
    entry.webContentsView.webContents as unknown as StabilityWebContents,
    win.windowId,
    viewId,
  )
})
setWindowCloseHandler((win, event) => stability.handleWindowClose(
  win as unknown as StabilityHostWindow,
  event as StabilityEvent,
))

// Report the binary actually running this child, even when ELECTRON_PATH
// intentionally selects a different version from the plugin's dependency.
// The parent mirrors stderr to the host log; discovery stays filesystem-only.
for (const line of electronRuntimeDiagnosticLines(process.versions)) {
  process.stderr.write(line + '\n')
}

/**
 * The spawn token the parent sent via stdin (first line). Must be echoed in
 * our hello. Read from stdin so the token never appears in argv (WMI /
 * Process Explorer / /proc/*).
 */

// Isolate this host's profile from the DSH app's default Electron userData:
// several Electron instances sharing Roaming\Electron fight over the GPU
// cache/session locks, which can leave the window without a display surface
// (capturePage then fails). A dedicated userData also persists cookies across
// host restarts (on top of dsh_browser_auth) unless an ephemeral userData dir
// is passed via DSH_BROWSER_USER_DATA_DIR. Must run before app is ready.
try {
  const overrideUserData = process.env.DSH_BROWSER_USER_DATA_DIR
  const userDataDir = typeof overrideUserData === 'string' && overrideUserData !== '' && isAbsolute(overrideUserData)
    ? overrideUserData
    : join(dshHome(), BROWSER_PROFILE_DIR)
  app.setPath('userData', userDataDir)
} catch (error) {
  process.stderr.write(`[dsh-browser host] userData setup failed: ${String(error)}\n`)
}

/**
 * Read the spawn token. The parent sends it two ways:
 *   1. stdin (first line) — the secure channel on Unix/macOS;
 *   2. DSH_BROWSER_RPC_TOKEN env — the fallback on Windows, where Electron is
 *      a GUI-subsystem process and never receives piped stdin (the parent
 *      sets it in the spawn env for exactly this reason).
 *
 * stdin WINS over env, which is what the ordering here has to express. It used to read env
 * first and only consult stdin when that came up empty, so the stdin branch never ran while
 * env was set — every spawn was told both ways, so the documented preference was silently
 * the other way round. The env value is kept as the default for the common case where stdin
 * delivers nothing; the interface below overwrites it when a line arrives.
 */
let RPC_TOKEN = process.env.DSH_BROWSER_RPC_TOKEN ?? ''
/** True once a line actually arrived on stdin (as opposed to env being present). */
let tokenFromStdin = false
/**
 * The one and only stdin reader.
 *
 * It is created here and reused by the hello path inside `whenReady` below: two
 * `createInterface` calls on the same stream both consume its lines, so the second one saw
 * nothing at all. A single reader means whoever needs the token from stdin waits on it.
 */
const stdinLines = process.stdin !== null && process.stdin.readable
  ? createInterface({ input: process.stdin, terminal: false })
  : undefined
if (stdinLines !== undefined) {
  stdinLines.on('line', (line) => {
    if (tokenFromStdin) return
    tokenFromStdin = true
    const token = line.trim()
    if (token !== '') RPC_TOKEN = token
  })
  stdinLines.on('close', () => {
    if (RPC_TOKEN === '') {
      process.stderr.write('[dsh-browser host] warning: no token received on stdin or env\n')
    }
  })
}

/** Handle one command. */
async function handle(op: string, msg: { id: number; viewId?: string; windowId?: string; method?: string; params?: Record<string, unknown>; sessionId?: string; url?: string; savePath?: string; cookies?: unknown[]; label?: string; format?: string; quality?: number; maxWidth?: number; maxHeight?: number; message?: string; quiet?: boolean; needSurface?: boolean }): Promise<void> {
  try {
    switch (op) {
      case 'ping':
        reply(msg.id, { ok: true })
        return
      case 'groupView': {
        const viewId = msg.viewId
        const windowId = msg.windowId
        if (viewId === undefined || typeof windowId !== 'string') throw new Error('groupView missing viewId/windowId')
        // May arrive before or after createView; createView consumes it.
        assignments.set(viewId, { windowId, ...typeof msg.label === 'string' ? { label: msg.label } : {} })
        reply(msg.id, { ok: true })
        return
      }
      case 'createView': {
        const viewId = msg.viewId
        if (viewId === undefined) throw new Error('createView missing viewId')
        // Idempotent against a duplicate createView for the same id (e.g. two
        // concurrent parent-side recoveries after a host death): re-creating
        // would stack a second WebContentsView in the window and leak the
        // first — the duplicate call simply confirms the existing view.
        if (windowOfView(viewId) !== undefined) {
          reply(msg.id, { ok: true })
          return
        }
        const assignment = assignments.get(viewId)
        const win = windowFor(assignment?.windowId, viewIds => {
          for (const id of viewIds) networkHistory.clear(id)
        })
        const view = new WebContentsView()
        const stabilityContext = {
          contents: view.webContents as unknown as StabilityWebContents,
          parentWindow: win.window as unknown as StabilityBrowserWindow,
          windowId: win.windowId,
          sharedWindow: win.windowId === SHARED_WINDOW_ID,
        }
        // Route ordinary target=_blank navigations into the session/tab model,
        // while bounded popup windows survive where window.opener is part of
        // the page's contract (OAuth/SSO). External schemes are handed off
        // only after one explicit user approval per scheme.
        view.webContents.setWindowOpenHandler(details => stability.handleWindowOpen(details, stabilityContext))
        stability.attach(view.webContents as unknown as StabilityWebContents, stabilityContext)
        // Attach the debugger BEFORE the view can be seen: an attach failure
        // then leaves nothing in the window (no visible ghost view).
        view.webContents.debugger.attach(CDP_VERSION)
        view.webContents.debugger.on('message', (_event, method, params) => {
          networkHistory.handleEvent(viewId, method, params)
          if (method === 'Runtime.bindingCalled' && (params as { name?: unknown })?.name === '__dshBrowserAutofill') {
            const payload = (params as { payload?: unknown }).payload
            if (typeof payload === 'string' && payload.length < 65536) {
              try {
                const message = JSON.parse(payload) as Record<string, unknown>
                if (message !== null && typeof message === 'object' && !Array.isArray(message)) {
                  void autofill.handleMessage({ viewId, windowId: win.windowId, url: view.webContents.getURL() }, message)
                }
              } catch { /* malformed binding payloads are ignored */ }
            }
          }
        })
        // CDP commands sent to a renderer-less view never settle. Prime before
        // the first one; loading about:blank is host-internal, while the guard
        // below still precedes every caller-controlled navigation.
        await primeRenderer(view)
        // Issue #416: register the navigator.webdriver guard before the view
        // can navigate anywhere caller-controlled, so no document ever exposes
        // the marker. A failed registration leaves a view that works exactly as
        // before the parity change, so it must not fail view creation.
        const guard = webdriverGuardCommand()
        void view.webContents.debugger.sendCommand(guard.method, guard.params)
          .catch(() => { /* stealth parity is best-effort; see above */ })
        // Zero-settings in-page autofill: installed before the first caller-controlled
        // navigation so no document ever runs without it. Best-effort like the stealth guard.
        const autofillInstall = autofill.install(viewId)
        void (async () => {
          try {
            await view.webContents.debugger.sendCommand('Page.enable')
            await view.webContents.debugger.sendCommand('Runtime.enable')
            await view.webContents.debugger.sendCommand('Runtime.addBinding', { name: '__dshBrowserAutofill' })
            await view.webContents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: autofillInstall.source })
          } catch { /* autofill is best-effort */ }
        })()
        // Metadata-only Network events: zero resource buffering keeps the CDP domain lightweight.
        await withTimeout(
          view.webContents.debugger.sendCommand('Network.enable', CDP_NETWORK_ENABLE_PARAMS),
          COMMAND_TIMEOUT_MS,
          'Network.enable',
        )
        // New views start hidden: only the shown one may be visible.
        view.setVisible(false)
        win.window.contentView.addChildView(view)
        win.views.set(viewId, { webContentsView: view, needsRepresent: false })
        // Keep the window title and the toolbar tab strip live as the page
        // changes (navigations, title updates).
        view.webContents.on('page-title-updated', () => { updateWindowTitle(win, viewId, undefined); syncToolbar(win) })
        view.webContents.on('did-navigate', () => {
          // The renderer process was just replaced: mark the view so the next
          // show forces a fresh display surface (see showViewInWindow).
          const current = win.views.get(viewId)
          if (current !== undefined) current.needsRepresent = true
          updateWindowTitle(win, viewId, undefined)
          syncToolbar(win)
        })
        view.webContents.on('did-navigate-in-page', () => syncToolbar(win))
        view.webContents.on('did-start-loading', () => syncToolbar(win))
        view.webContents.on('did-stop-loading', () => syncToolbar(win))
        view.webContents.on('media-started-playing', () => syncToolbar(win))
        view.webContents.on('media-paused', () => syncToolbar(win))
        wireFocusRouting(win, view, viewId)
        wireAddressShortcut(win, view)
        const first = win.views.size === 1
        if (first) {
          view.setVisible(true)
          win.visibleViewId = viewId
        }
        layoutWindow(win)
        if (first) updateWindowTitle(win, viewId, undefined)
        syncToolbar(win)
        reply(msg.id, { ok: true })
        return
      }
      case 'destroyView': {
        const viewId = msg.viewId
        if (viewId === undefined) throw new Error('destroyView missing viewId')
        const win = windowOfView(viewId)
        if (win !== undefined) {
          const entry = win.views.get(viewId)
          win.views.delete(viewId)
          if (win.visibleViewId === viewId) win.visibleViewId = undefined
          try { entry?.webContentsView.webContents.debugger.detach() } catch { /* already detached */ }
          try { entry?.webContentsView.webContents.close() } catch { /* destroyed */ }
          try { if (entry !== undefined) win.window.contentView.removeChildView(entry.webContentsView) } catch { /* destroyed */ }
          // The visible tab was destroyed: show the next one in this window.
          if (win.visibleViewId === undefined && win.views.size > 0) {
            const next = win.views.keys().next().value as string | undefined
            if (next !== undefined) showViewInWindow(win, next)
          } else if (win.visibleViewId === undefined) {
            // No views left — reset the window title so it doesn't
            // retain the old page's title.
            updateWindowTitle(win, undefined, undefined)
          }
          syncToolbar(win)
          // Close the window with its last view — deferred because the
          // provider re-creates a blank tab right after closing the last one.
          scheduleWindowClose(win)
        }
        assignments.delete(viewId)
        networkHistory.clear(viewId)
        autofill.dropView(viewId)
        reply(msg.id, { ok: true })
        return
      }
      case 'showView': {
        const viewId = msg.viewId
        if (viewId === undefined) throw new Error('showView missing viewId')
        const win = windowOfView(viewId)
        if (win !== undefined) showViewInWindow(win, viewId, typeof msg.label === 'string' ? msg.label : undefined, msg.quiet === true, msg.needSurface === true)
        reply(msg.id, { ok: true })
        return
      }
      case 'userActionError': {
        const windowId = msg.windowId
        const message = msg.message
        if (typeof windowId !== 'string' || typeof message !== 'string') throw new Error('userActionError missing windowId/message')
        const win = windows.get(windowId)
        if (win !== undefined) {
          try { win.toolbarView?.webContents.send('user-action-error', message) } catch { /* toolbar not loaded */ }
        }
        reply(msg.id, { ok: true })
        return
      }
      case 'getNetworkHistory': {
        const viewId = msg.viewId
        if (viewId === undefined) throw new Error('getNetworkHistory missing viewId')
        if ((msg as { reset?: unknown }).reset === true) networkHistory.clear(viewId)
        reply(msg.id, { ok: true, result: { entries: networkHistory.entries(viewId) } })
        return
      }
      case 'command': {
        const viewId = msg.viewId
        if (viewId === undefined) throw new Error('command missing viewId')
        const win = windowOfView(viewId)
        const entry = win?.views.get(viewId)
        if (win === undefined || entry === undefined) throw new Error(`command: unknown view ${viewId}`)
        const method = msg.method
        if (typeof method !== 'string') throw new Error('command missing method')
        const result = await withTimeout(
          (entry.webContentsView.webContents.debugger as { sendCommand(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown> }).sendCommand(method, msg.params ?? {}, typeof msg.sessionId === 'string' ? msg.sessionId : undefined),
          COMMAND_TIMEOUT_MS,
          `CDP ${method}`,
        )
        reply(msg.id, { ok: true, result })
        return
      }
      case 'focus': {
        const viewId = msg.viewId
        if (viewId === undefined) throw new Error('focus missing viewId')
        const win = windowOfView(viewId)
        const entry = win?.views.get(viewId)
        if (win === undefined || entry === undefined) throw new Error(`focus: unknown view ${viewId}`)
        // Keys go to the view that holds web focus. A view that was never
        // clicked holds none, so the FIRST dsh_browser_key of a session was dropped
        // by the renderer while CDP still answered the dispatch with success —
        // and `document.hasFocus()` inside the page even read true.
        const contents = entry.webContentsView.webContents
        const hadWebFocus = contents.isFocused()
        // Electron webContents.focus() can activate its BrowserWindow. CDP input uses the
        // target page's DOM focus and does not require that operating-system activation.
        if (msg.quiet !== true) contents.focus()
        // Focus lands asynchronously, and a key dispatched in the same turn as
        // the request is still dropped, so hold the reply until the renderer can
        // take input. Only on the call where focus actually had to move.
        if (!hadWebFocus) await new Promise(resolve => setTimeout(resolve, FOCUS_SETTLE_MS))
        reply(msg.id, { ok: true, focused: contents.isFocused() })
        return
      }
      case 'capture': {
        const viewId = msg.viewId
        if (viewId === undefined) throw new Error('capture missing viewId')
        const win = windowOfView(viewId)
        const entry = win?.views.get(viewId)
        if (win === undefined || entry === undefined) throw new Error(`capture: unknown view ${viewId}`)
        // Two complementary paths, because each has a failure mode:
        //  - capturePage: fast and reliable with several WebContentsViews in
        //    the window, but needs a live display surface (fails when the
        //    window is minimized/occluded/unpainted).
        //  - CDP Page.captureScreenshot: works without a display surface, but
        //    can hang when another hidden WebContentsView exists in the window.
        // Try capturePage first (show/focus/restore + one retry), then CDP.
        // PNG/JPEG + downscale are applied on the NativeImage here, so the
        // body never needs a second round-trip.
        const wantFormat = msg.format === 'jpeg' ? 'jpeg' : 'png'
        const wantQuality = typeof msg.quality === 'number' ? msg.quality : 80
        const maxW = typeof msg.maxWidth === 'number' ? msg.maxWidth : 0
        const maxH = typeof msg.maxHeight === 'number' ? msg.maxHeight : 0
        // Quiet mode: a screenshot is not a reason to take the screen over. Skipping the
        // raise below is what makes a minimized window survive a screenshot: capturePage on
        // a hidden view returns an empty image, and the CDP fallback captures without needing
        // a display surface. The default path keeps the raise, because there a screenshot is
        // how the human follows what the agent is doing.
        const quiet = msg.quiet === true
        let mime = 'image/png'
        if (quiet) {
          // The active tab has to be the visible one INSIDE the window, or the capture may read
          // another tab. Keep that switch contentView-local: show/restore/focus are precisely
          // what quiet mode forbids.
          if (!win.window.isVisible() || win.window.getOpacity() === 0) revealViewInWindow(win, viewId)
        } else {
          try {
            if (!win.window.isVisible()) win.window.show()
          } catch { /* closing */ }
          try { win.window.restore() } catch { /* not minimized */ }
          win.window.focus()
        }
        let base64 = ''
        let renderedSize: { width: number; height: number } | undefined
        try {
          let image
          try {
            image = await withTimeout(
              entry.webContentsView.webContents.capturePage(),
              COMMAND_TIMEOUT_MS,
              'capturePage',
            )
          } catch (error) {
            process.stderr.write(`[dsh-browser host] capturePage failed: ${String(error)}\n`)
            await new Promise(resolve => setTimeout(resolve, 400))
            image = await withTimeout(
              entry.webContentsView.webContents.capturePage(),
              COMMAND_TIMEOUT_MS,
              'capturePage',
            )
          }
          // Downscale to fit the requested box, preserving aspect ratio.
          const size = image.getSize()
          let w = size.width ?? 0
          let h = size.height ?? 0
          if (maxW > 0 && w > maxW) { h = Math.round(h * maxW / w); w = maxW }
          if (maxH > 0 && h > maxH) { w = Math.round(w * maxH / h); h = maxH }
          if (w > 0 && h > 0 && (w !== size.width || h !== size.height)) image = image.resize({ width: w, height: h })
          // What the caller actually receives: after the downscale, not the captured size.
          // Recorded here because this is the last point that knows both.
          if (w > 0 && h > 0) renderedSize = { width: w, height: h }
          const buf = wantFormat === 'jpeg' ? image.toJPEG(wantQuality) : image.toPNG()
          if (wantFormat === 'jpeg') mime = 'image/jpeg'
          if (buf.length > 0) base64 = buf.toString('base64')
        } catch (error) {
          process.stderr.write(`[dsh-browser host] capturePage retry failed: ${String(error)}\n`)
          base64 = ''
        }
        if (base64 === '') {
          // CDP fallback. Page.captureScreenshot can hang when OTHER views
          // (especially hidden attach-first ones) are in the window, so
          // temporarily detach the siblings AND the toolbar, capture in
          // single-view state, then restore them (target stays on top).
          const siblings = [...win.views.values()].filter(v => v !== entry)
          const toolbar = win.toolbarView
          for (const v of siblings) {
            try { win.window.contentView.removeChildView(v.webContentsView) } catch { /* already gone */ }
          }
          if (toolbar !== undefined) {
            try { win.window.contentView.removeChildView(toolbar) } catch { /* already gone */ }
          }
          try {
            const shot = await withTimeout(
              entry.webContentsView.webContents.debugger.sendCommand('Page.captureScreenshot', {}),
              COMMAND_TIMEOUT_MS,
              'Page.captureScreenshot',
            )
            const data = (shot as { data?: unknown }).data
            if (typeof data === 'string' && data.length > 0) base64 = data
          } finally {
            if (toolbar !== undefined) {
              try { win.window.contentView.addChildView(toolbar) } catch { /* destroyed */ }
            }
            for (const v of siblings) {
              try { win.window.contentView.addChildView(v.webContentsView) } catch { /* destroyed */ }
            }
            try {
              win.window.contentView.removeChildView(entry.webContentsView)
              win.window.contentView.addChildView(entry.webContentsView)
            } catch { /* closing */ }
          }
        }
        if (base64 === '') {
          throw new Error('capture produced no image (view not painted)')
        }
        // The measured size travels with the image. Without it the native path — which is the
        // default self-hosted one — could never answer `dsh_browser_screenshot`'s width/height,
        // because the seam's only channel was {base64, mime} and the provider had nothing to
        // forward. The caller's `maxWidth`/`maxHeight` are applied here, so this is the only
        // place that knows what came back.
        reply(msg.id, { ok: true, result: { base64, mime, width: renderedSize?.width, height: renderedSize?.height } })
        return
      }
      case 'download': {
        const viewId = msg.viewId
        const url = msg.url
        const savePath = msg.savePath
        if (viewId === undefined || typeof url !== 'string' || typeof savePath !== 'string') {
          throw new Error('download missing viewId/url/savePath')
        }
        const win = windowOfView(viewId)
        const entry = win?.views.get(viewId)
        if (win === undefined || entry === undefined) throw new Error(`download: unknown view ${viewId}`)
        // Fetch in a fresh isolated JavaScript world. That keeps hostile main-world monkey-patching
        // out of the transfer while preserving the document's own browser fetch semantics exactly:
        // cookies, CORS, redirects and its referrer policy all remain Chromium's responsibility.
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(new Error('download timed out')), COMMAND_TIMEOUT_MS)
        const debuggerHost = entry.webContentsView.webContents.debugger
        try {
          const transfer = await withTimeout(
            downloadSystemBrowserPage({
              sendCommand: async (method, params) => await debuggerHost.sendCommand(method, params ?? {}) as Record<string, unknown>,
            }, url, savePath, { signal: controller.signal }),
            COMMAND_TIMEOUT_MS,
            'download network read',
          )
          reply(msg.id, { ok: true, result: { path: savePath, transfer } })
        } finally {
          clearTimeout(timer)
          controller.abort()
        }
        return
      }
      case 'flushAuth': {
        const viewId = msg.viewId
        if (viewId === undefined) throw new Error('flushAuth missing viewId')
        const win = windowOfView(viewId)
        const entry = win?.views.get(viewId)
        if (win === undefined || entry === undefined) throw new Error(`flushAuth: unknown view ${viewId}`)
        // Export the session's cookies so login state can be saved/restored
        // across browser hosts (or shared with another machine).
        //
        // Scoped to this view's own page. The jar is SHARED on purpose: views here are built
        // without a partition and every window drives the same browser, so signing in once
        // works everywhere. What must not be shared is the HANDING OVER — an unfiltered read
        // would put every domain every task has visited, plus whatever the human is signed
        // into, in front of one task's caller. Least exposure, not isolation. An unknown page
        // refuses rather than widening.
        //
        // Bounded like every other op: a renderer that stops answering here would hold the
        // serial queue forever, and the parent's plain timeout does not restart the host.
        const pageUrl = entry.webContentsView.webContents.getURL()
        if (pageUrl === '' || pageUrl === 'about:blank') {
          throw new Error('flushAuth: this view has no page loaded, so the cookie scope is unknown — reading everything would expose other sessions')
        }
        const cookies = await withTimeout(
          entry.webContentsView.webContents.session.cookies.get({ url: pageUrl }),
          COMMAND_TIMEOUT_MS,
          'cookies.get',
        )
        const exported = cookies.map(c => {
          // Electron types the cookie domain as optional; a missing domain
          // cannot be exported meaningfully, so default to '' (matches the
          // shim's string typing and keeps the export shape stable).
          const domain = c.domain ?? ''
          const host = domain.startsWith('.') ? domain.slice(1) : domain
          // IPv6 literal domains need brackets in a URL (e.g. http://[::1]/).
          const hostPart = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
          return {
            url: `http${c.secure ? 's' : ''}://${hostPart}${c.path}`,
            name: c.name,
            value: c.value,
            domain,
            path: c.path,
            secure: c.secure,
            httpOnly: c.httpOnly,
            expirationDate: c.expirationDate,
          }
        })
        reply(msg.id, { ok: true, result: { cookies: exported } })
        return
      }
      case 'restoreAuth': {
        const viewId = msg.viewId
        const cookies = msg.cookies
        if (viewId === undefined) throw new Error('restoreAuth missing viewId')
        const win = windowOfView(viewId)
        const entry = win?.views.get(viewId)
        if (win === undefined || entry === undefined) throw new Error(`restoreAuth: unknown view ${viewId}`)
        if (!Array.isArray(cookies)) throw new Error('restoreAuth missing cookies array')
        let restored = 0
        for (const c of cookies as Array<{ url?: string; name?: string; value?: string; domain?: string; path?: string; secure?: boolean; httpOnly?: boolean; expirationDate?: number }>) {
          if (typeof c.url !== 'string' || typeof c.name !== 'string' || typeof c.value !== 'string') continue
          // Bounded per cookie: this runs once for every cookie, so a single hang held the
          // serial queue open forever with no path to recovery.
          await withTimeout(
            entry.webContentsView.webContents.session.cookies.set({
              url: c.url,
              name: c.name,
              value: c.value,
              ...typeof c.domain === 'string' ? { domain: c.domain } : {},
              ...typeof c.path === 'string' ? { path: c.path } : {},
              ...typeof c.secure === 'boolean' ? { secure: c.secure } : {},
              ...typeof c.httpOnly === 'boolean' ? { httpOnly: c.httpOnly } : {},
              ...typeof c.expirationDate === 'number' ? { expirationDate: c.expirationDate } : {},
            }),
            COMMAND_TIMEOUT_MS,
            'cookies.set',
          )
          restored++
        }
        reply(msg.id, { ok: true, result: { restored } })
        return
      }
      default:
        throw new Error(`unknown op ${op}`)
    }
  } catch (error) {
    reply(msg.id, { ok: false, err: String(error) })
  }
}

/**
 * Chromium's native-window occlusion tracker (Windows only) asks DWM whether a
 * window is covered by another window and, when it is, moves the WebContents to
 * `Visibility::HIDDEN`. That is the wrong model for this host: the shared
 * browser window normally sits *behind* whatever the human is working in, and
 * that is exactly the state the agent drives it from. A hidden WebContents
 * produces no frames at all (`requestAnimationFrame` never fires) and
 * `RenderWidgetHostImpl::CanReceiveInput()` returns false, so every
 * `Input.dispatchMouseEvent`/`dispatchKeyEvent` sent over CDP is dropped on the
 * floor while the CDP call itself still answers `{}` — clicks and keys that
 * silently do nothing, with no error anywhere. Keep the window's visibility
 * state application-controlled instead; the parent already shows/raises views
 * explicitly, and `webContentsView.setVisible()` remains the single source of
 * truth for whether a view renders.
 */
function keepWindowsNonOccluding(): void {
  if (process.platform !== 'win32') return
  const DISABLED = 'CalculateNativeWinOcclusion'
  const current = app.commandLine.getSwitchValue('disable-features') ?? ''
  const features = current
    .split(',')
    .map(part => part.trim())
    .filter(part => part !== '')
  if (!features.includes(DISABLED)) features.push(DISABLED)
  app.commandLine.appendSwitch('disable-features', features.join(','))
}
keepWindowsNonOccluding()

// Stealth parity with the system-Chrome carrier (issue #416): the automation
// marker must be off in the built-in browser too. The switch must reach the
// command line before any renderer starts, so it is appended at module scope
// beside the occlusion switch above, not inside `whenReady`.
app.commandLine.appendSwitch(AUTOMATION_CONTROLLED_SWITCH, AUTOMATION_CONTROLLED_VALUE)


// ---------------------------------------------------------------------------
// Human reference entries (design §3.1 / §11.3): ONE owner per page.
// A typed preload gives the page a narrow intent channel; the page-side
// overlay is low-trust and never receives activeTab/screenshot authority.
// ---------------------------------------------------------------------------
const REFERENCE_PRELOAD = `const { contextBridge, ipcRenderer } = require('electron')
try {
  contextBridge.exposeInMainWorld('__dshRef', {
    intent: payload => ipcRenderer.send('dsh-reference-intent', payload),
  })
} catch (error) { /* another preload already owns this name */ }
`
const REFERENCE_PRELOAD_PATH = join(TOOLBAR_DIR, 'reference-preload.js')

function isToolbarContents(contents: import('electron').WebContents): boolean {
  try { return contents.getURL().endsWith('/toolbar.html') } catch { return false }
}

/** Find the session/window id whose view owns these webContents. */
function windowIdForContents(contents: import('electron').WebContents): string | undefined {
  for (const [key, win] of windows) {
    for (const entry of win.views.values()) {
      try {
        if (entry.webContentsView.webContents === contents) return key
      } catch { /* view was destroyed mid-iteration */ }
    }
  }
  return undefined
}

/** Install the single merged context menu and the resident selection entry. */
function attachReferenceEntry(contents: import('electron').WebContents): void {
  if (isToolbarContents(contents)) return
  contents.on('context-menu', (_event, params) => {
    const windowId = windowIdForContents(contents)
    if (windowId === undefined) return
    // The browser's ordinary edit items are kept in the SAME menu, so no second
    // adapter can pop another one over it (design §3.1:59). The real params
    // decide which reference actions exist, and the target travels with the
    // action so a collapsed selection cannot change what was clicked (§3.2/§3.3).
    const hasSelection = typeof params.selectionText === 'string' && params.selectionText.trim() !== ''
    const mediaType = typeof params.mediaType === 'string' ? params.mediaType : undefined
    const template = referenceMenuTemplate({
      hasSelection,
      ...mediaType !== undefined ? { mediaType } : {},
    }).map(item => {
      if (item.kind === 'separator') return { type: 'separator' as const }
      if (item.kind === 'role') {
        if (item.role === undefined) return { type: 'separator' as const }
        return { role: item.role, label: item.label }
      }
      const target = item.target === undefined ? undefined : {
        kind: item.target,
        ...item.target === 'image' && typeof params.srcURL === 'string' && params.srcURL !== ''
          ? { srcUrl: params.srcURL } : {},
        ...Number.isFinite(params.x) ? { x: params.x } : {},
        ...Number.isFinite(params.y) ? { y: params.y } : {},
      }
      return {
        id: item.id,
        label: item.label,
        click: () => sendUserAction({
          type: 'capture-reference', windowId, entry: 'native-menu',
          ...target !== undefined ? { target } : {},
        }),
      }
    })
    try { Menu.buildFromTemplate(template).popup() } catch (error) {
      process.stderr.write(`[dsh-browser host] reference menu failed: ${String(error)}\n`)
    }
  })
  contents.on('ipc-message', (_event, channel, ...args) => {
    if (channel !== 'dsh-reference-intent') return
    const intent = args[0] as Record<string, unknown> | undefined
    if (intent === undefined || intent.type !== REFERENCE_INTENT_CHANNEL) return
    // isTrusted is deliberately NOT read: a page overlay is a low-trust entry.
    const windowId = windowIdForContents(contents)
    if (windowId === undefined) return
    // The page trims its own note; the host re-bounds it because a page is
    // low-trust, and ignores anything that is not a string.
    const rawComment = typeof intent.comment === 'string' ? intent.comment.trim() : ''
    const comment = rawComment.slice(0, MAX_REFERENCE_COMMENT)
    // The bar freezes the selection text before the comment field takes focus
    // (focusing it collapses the page selection). Re-bound here: a page is
    // low-trust, and this string becomes the locator when the live selection is
    // already gone.
    const rawSelection = typeof intent.selectionText === 'string' ? intent.selectionText : ''
    const selectionText = rawSelection.trim().slice(0, MAX_REFERENCE_TEXT)
    // The bar freezes the complete ordered capture before its comment field
    // takes focus. Bound and shape-check it here: a page is low-trust.
    const capture = validateFrozenCapture(intent.capture)
    sendUserAction({
      type: 'capture-reference', windowId, entry: 'page-overlay',
      ...comment !== '' ? { comment } : {},
      ...selectionText !== '' ? { selectionText } : {},
      ...capture !== undefined ? { capture } : {},
    })
  })
  contents.on('dom-ready', () => {
    if (isToolbarContents(contents)) return
    void contents.executeJavaScript(standaloneScript(overlayScript(), { label: hostMessages.zh.referenceLabel }))
      .catch(() => { /* an extension-managed page owns its own entry */ })
  })
}

app.on('certificate-error', (event, contents, url, error, _certificate, callback, isMainFrame) => {
  stability.handleCertificateError(
    event,
    contents as unknown as StabilityWebContents,
    url,
    error,
    callback,
    isMainFrame !== false,
  )
})

app.on('web-contents-created', (_event, contents) => {
  try { attachReferenceEntry(contents) } catch (error) {
    process.stderr.write(`[dsh-browser host] reference entry failed: ${String(error)}\n`)
  }
})

/** Remove the overlay on plugin shutdown; the disposer clears every listener. */
export function disposeReferenceEntries(views: Iterable<import('electron').WebContents>): void {
  for (const contents of views) {
    try { void contents.executeJavaScript(standaloneScript(overlayDisposeScript())) } catch { /* gone */ }
  }
}

/** Wire Chromium downloads into the compact toolbar toast. */
function attachDownloadToast(): void {
  session.defaultSession.on('will-download', (_event, item, contents) => {
    downloadToastSeq += 1
    const id = `download-${downloadToastSeq}`
    let windowId = windowIdForContents(contents)
    if (windowId === undefined && windows.size === 1) windowId = windows.keys().next().value as string | undefined
    if (windowId === undefined) return
    const ownerWindowId = windowId
    const publish = (state: DownloadToastItem['state']): void => {
      let filename = ''
      let received = 0
      let total = 0
      let path = ''
      try { filename = item.getFilename() } catch { /* item gone */ }
      try { received = item.getReceivedBytes() } catch { /* item gone */ }
      try { total = item.getTotalBytes() } catch { /* item gone */ }
      try { path = item.getSavePath() } catch { /* item gone */ }
      const rows = upsertDownloadToast(downloadToastRowsByWindow.get(ownerWindowId) ?? [], {
        id,
        filename,
        state,
        received,
        total,
        ...path !== '' ? { path } : {},
      })
      downloadToastRowsByWindow.set(ownerWindowId, rows)
      const win = windows.get(ownerWindowId)
      try { win?.toolbarView?.webContents.send('downloads', { downloads: rows }) } catch { /* toolbar gone */ }
    }
    publish('progressing')
    item.on('updated', (_updateEvent, updateState) => {
      publish(updateState === 'interrupted' ? 'interrupted' : 'progressing')
    })
    item.once('done', (_doneEvent, doneState) => {
      publish(doneState === 'completed' ? 'completed' : doneState === 'cancelled' ? 'cancelled' : 'interrupted')
    })
  })
}

/**
 * Electron entry: connect back to the parent's RPC server (port from
 * `--rpc-port`) and serve line-delimited JSON-RPC. `ELECTRON_RUN_AS_NODE` is
 * cleared by the parent so `require('electron')` works; this file is loaded as
 * the app entry so `app` is available immediately.
 */
void app.whenReady().then(() => {
  // macOS does not give frameless child windows the system edit menu by
  // default; without one Cmd+C/V/A/Z never reach the address bar or inputs.
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' },
        ],
      },
    ]))
  }
  attachDownloadToast()
  // Issue #416: the default session UA carries an `Electron/<version>` token
  // bot walls key on; strip it once, before any view exists, so every request
  // and `navigator.userAgent` present the plain Chromium UA.
  try {
    const ua = session.defaultSession.getUserAgent()
    session.defaultSession.setUserAgent(cleanUserAgent(ua))
  } catch (error) {
    process.stderr.write(`[dsh-browser host] user-agent cleanup unavailable: ${String(error)}\n`)
  }
  // One narrow preload for every webContents in this session. It only exposes
  // an intent sender; no file, command or CDP capability crosses the boundary.
  try {
    mkdirSync(TOOLBAR_DIR, { recursive: true })
    writeFileSync(REFERENCE_PRELOAD_PATH, REFERENCE_PRELOAD)
    // APPEND, never replace: another part of the shell may already own a
    // preload, and `setPreloads` takes the whole list.
    const existing = session.defaultSession.getPreloads()
    if (!existing.includes(REFERENCE_PRELOAD_PATH)) {
      session.defaultSession.setPreloads([...existing, REFERENCE_PRELOAD_PATH])
    }
  } catch (error) {
    process.stderr.write(`[dsh-browser host] reference preload unavailable: ${String(error)}\n`)
  }
  const portArg = process.argv.indexOf('--rpc-port')
  const port = portArg >= 0 ? Number(process.argv[portArg + 1]) : NaN
  if (!Number.isFinite(port)) {
    process.stderr.write('[dsh-browser host] missing --rpc-port\n')
    app.exit(1)
    return
  }
  const socket = createConnection({ host: LOOPBACK_IPV4, port })
  setRpcSocket(socket)
  socket.setEncoding('utf8')
  // Prove we know the parent's spawn token before anything else; the parent
  // refuses a connection whose first line is not this hello. The token is
  // written to stdin at spawn (moments after process start, long before
  // Electron's whenReady resolves), but guard the ordering anyway: sending an
  // empty hello would read as a spoofed connection and tear the session down.
  const writeHello = (): void => {
    socket.write(JSON.stringify({ id: 0, op: 'hello', token: RPC_TOKEN }) + '\n')
  }
  if (RPC_TOKEN !== '') {
    // Either stdin already delivered a line (it wins) or env supplied the fallback.
    writeHello()
  } else {
    // Neither yet: wait for stdin's first line with a bounded fallback, then send whatever
    // we have — an empty hello is refused by the parent, which then fails cleanly. The
    // reader is the module-level one, NOT a second createInterface on the same stream: two
    // readers of one stdin both consume its lines, so the second one never saw the token.
    const fallback = setTimeout(() => writeHello(), 2_000)
    if (stdinLines !== undefined) {
      const send = (): void => { clearTimeout(fallback); writeHello() }
      stdinLines.once('line', send)
      stdinLines.once('close', send)
    }
  }
  const rl = createRpcLineReader(socket, error => {
    process.stderr.write(`[dsh-browser host] socket error: ${String(error)}\n`)
  })
  // Handle messages STRICTLY in order. Ops depend on each other completing:
  // a `command` for a view must not overtake the `createView` that makes it,
  // and the parent's present-barrier (`showView` then `ping`) is only
  // meaningful if the child cannot answer the ping mid-show. The previous
  // fire-and-forget loop let all of them race, which is how a fresh tab's
  // first click could be dispatched before its view was ever on screen.
  let queue: Promise<void> = Promise.resolve()
  rl.on('line', line => {
    const text = line.trim()
    if (text === '') return
    let msg: { id: number; op?: string; viewId?: string; windowId?: string; method?: string; params?: Record<string, unknown>; sessionId?: string; url?: string; savePath?: string; cookies?: unknown[]; label?: string; format?: string; quality?: number; maxWidth?: number; maxHeight?: number; message?: string; quiet?: boolean; needSurface?: boolean }
    try {
      msg = JSON.parse(text) as typeof msg
    } catch {
      return // non-protocol noise
    }
    if (typeof msg.id !== 'number' || typeof msg.op !== 'string') return
    // Bind the narrowed op now: the check above does not survive into the
    // deferred callback (msg is a mutable binding).
    const op = msg.op
    queue = queue.then(() => handle(op, msg)).catch(() => { /* reply already sent inside handle */ })
  })
  // The parent owns our lifetime: when it closes the socket (dispose) or dies
  // without cleanup, exit so no zombie Electron window is left behind.
  socket.on('close', () => {
    process.stderr.write('[dsh-browser host] parent connection closed, exiting\n')
    // A normal quit, not `app.exit(0)`. exit() skips before-quit/will-quit and does not wait
    // for Chromium to finish writing the profile — the leveldb files holding cookies and site
    // data. This path runs on every dispose, and a session that has just logged in is exactly
    // when the profile holds unwritten state, so a hard exit could leave a half-written leveldb
    // behind, which is what makes a browser profile fail to open on the next launch.
    app.quit()
    // Belt and braces: the parent is already gone, so there is nothing left to serve. If a
    // listener or a window blocks the quit, forcing the exit after a grace period is still
    // strictly better than an orphaned Electron window the user has to close by hand.
    const force = setTimeout(() => app.exit(0), 5000)
    force.unref()
  })
  // Keep the process alive until the parent closes the socket or kills us.
})

// Diagnostics go to stderr, which the parent never parses as protocol.
process.on('uncaughtException', error => {
  process.stderr.write(`[dsh-browser host] uncaught: ${String(error)}\n`)
})
