/**
 * Focused editable-element probe used by keyboard input paths.
 * @module dsh-browser/browser-electron/focused-editable-script
 */

export const FOCUSED_EDITABLE_SCRIPT = `(() => {
  const NON_TEXT_INPUTS = ['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']
  let doc = document
  let el = doc.activeElement
  for (;;) {
    if (el && el.shadowRoot && el.shadowRoot.activeElement) { el = el.shadowRoot.activeElement; continue }
    if (el && (el.tagName === 'IFRAME' || el.tagName === 'FRAME')) {
      let inner = null
      try { inner = el.contentDocument } catch {}
      if (!inner) return { editable: true, active: el.tagName, sensitive: true }
      doc = inner
      el = inner.activeElement
      continue
    }
    break
  }
  const active = el ? el.tagName : 'nothing'
  const readback = (value, sensitive) => sensitive === true ? { valueLength: String(value || '').length, sensitive: true } : { value: String(value || ''), valueLength: String(value || '').length }
  if (doc.designMode === 'on') return { editable: true, active, ...readback(doc.body ? doc.body.innerText : '', false) }
  if (el && el.isContentEditable) return { editable: true, active, ...readback(el.innerText || '', false) }
  if (el && el.tagName === 'TEXTAREA') return { editable: !el.readOnly && !el.disabled, active, ...(el.selectionStart === null || el.selectionStart === undefined ? {} : { selectionStart: el.selectionStart, selectionEnd: el.selectionEnd }), ...readback(el.value, false) }
  if (el && el.tagName === 'INPUT') { const sensitive = String(el.type || '').toLowerCase() === 'password'; return { editable: !el.readOnly && !el.disabled && !NON_TEXT_INPUTS.includes(String(el.type || '').toLowerCase()), active, ...(el.selectionStart === null || el.selectionStart === undefined ? {} : { selectionStart: el.selectionStart, selectionEnd: el.selectionEnd }), ...readback(el.value, sensitive), ...(sensitive ? { sensitive: true } : {}) } }
  if (el && el.tagName.includes('-') && !el.shadowRoot) return { editable: true, active, sensitive: true }
  return { editable: false, active }
})()`
