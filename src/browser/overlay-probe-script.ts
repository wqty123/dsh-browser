/**
 * In-page portal-overlay probe: lists visible overlay roots (listbox/menu/dialog/grid/tree popovers,
 * library poppers) mounted anywhere in the document — typically detached at document.body — with
 * their interactive items and positional selectors, so receipts can cite overlay items by ref.
 * Embedded source, not executed in Node. Expects DEEP_DOM_SOURCE and TARGET_RESOLUTION_SOURCE in scope.
 * @module dsh-browser/browser/overlay-probe-script
 */

export const OVERLAY_PROBE_BODY = `
const __dshOverlayVisible = (node) => {
  if (!node || node.nodeType !== 1) return false
  const style = getComputedStyle(node)
  if (style.display === 'none' || style.visibility === 'hidden') return false
  const rect = node.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}
const __dshOverlayRoots = () => {
  const roots = []
  const seen = new Set()
  const push = (node) => {
    if (!node || seen.has(node) || !__dshOverlayVisible(node)) return
    // Skip overlays nested inside another collected overlay.
    for (const other of seen) if (other.contains(node)) return
    seen.add(node)
    roots.push(node)
  }
  const selectors = '[role="listbox"],[role="menu"],[role="dialog"],[role="grid"],[role="tree"],[aria-modal="true"],[data-radix-popper-content-wrapper],.ant-select-dropdown,.ant-picker-dropdown,.MuiPopper-root,.el-popper'
  for (const root of __dshRoots()) for (const node of root.querySelectorAll(selectors)) push(node)
  return roots
}
const __dshOverlayItemKind = (node) => {
  const role = node.getAttribute && node.getAttribute('role')
  if (role === 'option' || role === 'menuitem' || role === 'menuitemcheckbox' || role === 'menuitemradio' || role === 'gridcell' || role === 'treeitem') return role
  if (node.tagName === 'BUTTON') return 'button'
  if (node.tagName === 'A') return 'link'
  if (node.tagName === 'INPUT') return 'input'
  return 'option'
}
const __dshOverlayProbe = () => {
  const overlays = []
  for (const root of __dshOverlayRoots()) {
    const items = []
    const candidates = [...root.querySelectorAll('[role="option"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="gridcell"],[role="treeitem"],button,a,input')].filter(n => __dshOverlayVisible(n))
    let total = 0
    for (const node of candidates) {
      total += 1
      if (items.length >= 30) continue
      const selector = __dshSelectorFor(node)
      if (selector === '') continue
      const label = String(node.textContent || node.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 80)
      items.push({ selector, rootIndex: __dshRoots().indexOf(typeof node.getRootNode === 'function' ? node.getRootNode() : document), label, kind: __dshOverlayItemKind(node) })
    }
    if (items.length === 0) continue
    overlays.push({ role: root.getAttribute('role') || (root.getAttribute('aria-modal') === 'true' ? 'dialog' : 'popup'), itemCount: total, items })
  }
  return overlays
}
return __dshOverlayProbe()
`
