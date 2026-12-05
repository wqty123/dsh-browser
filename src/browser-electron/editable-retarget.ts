/**
 * Shared in-page editable-wrapper retargeting. It is embedded source, not executed in Node.
 * A wrapper is retargeted only when it contains exactly one visible editable control; visually
 * hidden sibling editables are treated as decoys and make the action fail closed.
 * @module dsh-browser/browser-electron/editable-retarget
 */
export const EDITABLE_RETARGET_SOURCE = `
const retargetEditableInput = (target, includeSelect) => {
  const control = el => {
    const tag = el.tagName
    const type = (el.type || '').toLowerCase()
    return el.isContentEditable === true || tag === 'TEXTAREA' || (includeSelect === true && tag === 'SELECT')
      || (tag === 'INPUT' && !['hidden', 'checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color'].includes(type))
  }
  if (control(target)) return { el: target, retargeted: false }
  const descendants = []
  const visit = root => {
    for (const el of root.querySelectorAll('input, textarea, select, [contenteditable="true"]')) descendants.push(el)
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) visit(el.shadowRoot)
      if ((el.tagName === 'IFRAME' || el.tagName === 'FRAME') && el !== target) {
        try { if (el.contentDocument) visit(el.contentDocument) } catch (error) { /* cross-origin */ }
      }
    }
  }
  if ((target.tagName === 'IFRAME' || target.tagName === 'FRAME') && target.contentDocument) {
    try { visit(target.contentDocument) } catch (error) { /* cross-origin */ }
  } else if (typeof target.querySelectorAll === 'function') visit(target)
  const editable = descendants.filter(control)
  if (editable.length === 0) return { error: 'not_editable: target is not a text-editable control and contains no editable control; choose the input itself', errorClass: 'not_editable' }
  const visibleEditable = editable.filter(el => {
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return r.width >= 2 && r.height >= 2 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) !== 0
  })
  if (visibleEditable.length < editable.length) return { error: 'decoy_detected: wrapper contains hidden editable control(s); refusing to choose between real and decoy inputs', errorClass: 'decoy_detected' }
  if (visibleEditable.length !== 1) return { error: 'ambiguous: wrapper contains ' + visibleEditable.length + ' editable controls; choose the intended input directly', errorClass: 'ambiguous' }
  return { el: visibleEditable[0], retargeted: true }
}
`
