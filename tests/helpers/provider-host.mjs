import { testTab } from '../canonical-fixtures.mjs'

/**
 * A fake ElectronBrowserViewHost. `sendCommand` simulates the CDP surface the
 * provider drives; per-test knobs live on the returned host (views, showCalls,
 * events, page.wait, and a configurable `evaluate` override).
 */
export function makeHost(overrides = {}) {
  let counter = 0
  const views = new Map()
  const showCalls = []
  const groupCalls = []
  const events = { terminate: 0, move: 0, press: 0, release: 0, keyDown: 0, keyUp: 0, focus: 0, order: [], navigateHistory: 0, reload: 0, history: { entries: [], currentIndex: -1 }, insertText: '', insertTextCalls: 0, keyDownParams: null, evaluates: [] }
  const mouseSequence = []
  const page = { url: 'about:blank', wait: { urlOk: true, loadedOk: true, foundOk: true, textPresent: false, gonePresent: false, href: 'about:blank', readyState: 'complete' } }
  let userActionHandler = null
  const host = {
    views,
    showCalls,
    groupCalls,
    mouseSequence,
    events,
    page,
    createView(identity) {
      const id = identity ?? testTab('fixture', `view${++counter}`)
      let url = 'about:blank'
      let loader = 0
      const handle = {
        id,
        sendCommand: async (method, params, options) => {
          if (typeof overrides.command === 'function') {
            const answer = await overrides.command(method, params, options)
            if (answer !== undefined) return answer
          }
          if (method === 'Page.navigate') { url = params.url; loader++; return { frameId: id, loaderId: String(loader) } }
          if (method === 'Page.reload') { events.reload++; loader++; return {} }
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id, loaderId: String(loader), url } } }
          if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 }
          if (method === 'Input.dispatchMouseEvent') {
            mouseSequence.push(params.type)
            if (params.type === 'mouseMoved') { events.move++; return {} }
            if (params.type === 'mousePressed') { events.press++; return {} }
            events.release++
            if (events.release === 1 && overrides.failFirstRelease) throw new Error('release fails')
            return {}
          }
          if (method === 'Input.insertText') { events.insertTextCalls += 1; events.insertText = params.text; return {} }
          if (method === 'Input.dispatchKeyEvent') {
            if (params.type === 'keyDown') { events.keyDown++; events.keyDownParams = params; events.order.push('keyDown') }
            if (params.type === 'char') events.insertText += params.text || ''
            if (params.type === 'keyUp') { events.keyUp++; events.order.push('keyUp') }
            return {}
          }
          if (method === 'Page.getNavigationHistory') return { entries: events.history.entries, currentIndex: events.history.currentIndex }
          if (method === 'Page.navigateToHistoryEntry') {
            events.navigateHistory++; loader++
            events.history.currentIndex = events.history.entries.findIndex(entry => entry.id === params.entryId)
            return {}
          }
          if (method === 'Runtime.terminateExecution') { events.terminate++; return {} }
          if (method === 'Page.stopLoading') return {}
          if (method === 'Runtime.evaluate') {
            const expr = params.expression || ''
            // Every evaluate is recorded, so a test can assert that one did NOT happen — which is
            // the only way to see the blank-tab short-circuit, since its whole effect is the round
            // trip that is never made.
            events.evaluates.push(expr)
            if (expr === 'document.readyState' || expr.includes('DOMContentLoaded')) return { result: { value: overrides.readyState?.() ?? 'complete' } }
            if (expr.includes('urlOk')) return { result: { value: page.wait } }
            // Only the bare URL probe (currentUrl) is exact; bigger scripts
            // merely CONTAIN location.href and must reach the overrides.
            if (expr.trim() === 'location.href') return { result: { value: url } }
            if (expr.includes('NON_TEXT_INPUTS')) return { result: { value: overrides.focused?.() ?? { editable: true, active: 'INPUT' } } }
            if (typeof overrides.evaluate === 'function') {
              const answer = await overrides.evaluate(method, params)
              if (answer !== undefined) return answer
            }
            if (expr.includes('const cap =')) return { result: { value: { url, title: 'Fixture', elements: [], truncated: false } } }
            if (expr.includes('const includeHidden') && expr.includes('const maxNodes')) return { result: { value: { url, title: 'Fixture', count: 0, nodes: [], truncated: false } } }
            return { result: { value: { ok: true, content: 'x' } } }
          }
          return {}
        },
        download: overrides.download ?? (async () => {}),
        ...(overrides.capture !== undefined ? { capture: overrides.capture } : {}),
        // Keyboard input only reaches a page whose view holds web focus; a
        // host that cannot focus a view at all omits the method (`noFocus`).
        ...(overrides.noFocus ? {} : { focus: async () => { events.focus++; events.order.push('focus') } }),
      }
      views.set(id, handle)
      return handle
    },
    destroyView(h) { views.delete(h.id) },
    showView(handle, label) { showCalls.push({ id: handle.id, label }) },
    groupView(handle, windowId, label) { groupCalls.push({ viewId: handle.id, windowId, label }) },
    onUserAction(handler) { userActionHandler = handler },
    userAction(action) { userActionHandler?.(action) },
    ...(overrides.available !== undefined ? { available: overrides.available } : {}),
    ...(overrides.presentView !== undefined ? { presentView: overrides.presentView } : {}),
  }
  return host
}
