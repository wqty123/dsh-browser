/**
 * In-page value replacement script shared by setValue. Embedded source, not executed in Node.
 * @module dsh-browser/browser-electron/set-value-script
 */
import { TYPED_INPUT_VALIDATION_SOURCE } from './typed-input-validation.ts'
import { EDITABLE_RETARGET_SOURCE } from './editable-retarget.ts'
import { REQUEST_SUBMIT_SOURCE } from './form-submit-script.ts'
import { TEXTAREA_READBACK_SOURCE } from './textarea-readback-script.ts'
import { COMMIT_EVENTS_SOURCE, OTP_GUARD_SOURCE, READBACK_CLASSIFICATION_SOURCE } from './readback-classification.ts'

/** Build the in-page setter body for one already stringified value. */
export function setValueBody(value: string, submit: boolean | undefined, append?: boolean): string {
  return `
      let value = ${JSON.stringify(value)}
      const submitRequested = ${submit === true}
      const appendRequested = ${append === true}
      ${REQUEST_SUBMIT_SOURCE}
      ${TEXTAREA_READBACK_SOURCE}
      ${READBACK_CLASSIFICATION_SOURCE}
      ${OTP_GUARD_SOURCE}
      ${COMMIT_EVENTS_SOURCE}
      const finish = (row) => {
        if (!submitRequested) return row
        if (row.readbackVerified === false) return { ...row, submitted: false }
        const form = el.form || el.closest('form')
        if (!form) return { ...row, submitted: false }
        return { ...row, submitted: requestFormSubmit(form) }
      }
      const setNative = (el, proto, v) => {
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
        if (setter) setter.call(el, v)
        else el.value = v
      }
      ${EDITABLE_RETARGET_SOURCE}
      const beforeTag = el.tagName
      const directControl = el.isContentEditable === true || beforeTag === 'TEXTAREA' || beforeTag === 'SELECT' || beforeTag === 'INPUT'
      if (!directControl) {
        const retarget = retargetEditableInput(el, true)
        if (retarget.error !== undefined) return { ok: false, error: retarget.error, errorClass: retarget.errorClass }
        el = retarget.el
      }
      const tag = el.tagName
      const type = (el.type || '').toLowerCase()
      ${TYPED_INPUT_VALIDATION_SOURCE}
      if ((tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') && el.disabled === true) return { ok: false, error: 'not_enabled: target is disabled; enable it or choose another control', errorClass: 'not_enabled', inputType: type || tag.toLowerCase() }
      if ((tag === 'INPUT' || tag === 'TEXTAREA') && el.readOnly === true) return { ok: false, error: 'not_editable: target is read-only; choose an editable input', errorClass: 'not_editable', inputType: type || tag.toLowerCase() }
      let appendPrefix = ''
      if (appendRequested) {
        if (tag === 'SELECT' || (tag === 'INPUT' && (type === 'checkbox' || type === 'radio'))) return { ok: false, error: 'not_editable: append applies to text-editable inputs, textareas, and contenteditable elements', errorClass: 'not_editable', inputType: type || tag.toLowerCase() }
        appendPrefix = el.isContentEditable ? String(el.textContent ?? '') : String(el.value ?? '')
        value = appendPrefix + value
      }
      if (tag === 'INPUT') {
        const invalid = typedValueError(el, type, value)
        if (invalid !== '') return { ok: false, error: invalid, errorClass: 'invalid_typed_value', inputType: type || 'input' }
      }
      if (tag === 'INPUT' && type === 'checkbox') {
        const wanted = value === 'true' || value === 'on' || value === '1' || value === 'yes'
        if (el.checked !== wanted) el.click()
        return finish({ ok: true, method: 'checkbox', value: String(el.checked), readbackVerified: el.checked === wanted, inputType: 'checkbox', sensitive: false })
      }
      if (tag === 'INPUT' && type === 'radio') {
        const wanted = value !== 'false' && value !== 'off' && value !== '0' && value !== 'no'
        if (wanted && el.checked !== true) el.click()
        if (!wanted && el.checked === true) {
          el.checked = false
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
        }
        return finish({ ok: true, method: 'radio', value: String(el.checked), readbackVerified: el.checked === wanted, inputType: 'radio', sensitive: false })
      }
      if (tag === 'SELECT') {
        const wanted = value
        let opt = [...el.options].find(o => o.value === wanted)
        if (!opt) opt = [...el.options].find(o => (o.textContent || '').trim() === wanted)
        if (!opt) return { ok: false, error: 'option not found: ' + wanted }
        setNative(el, HTMLSelectElement.prototype, opt.value)
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
        __dshCommitEvents(el)
        const selectActual = String(el.value ?? '')
        const selectReadback = selectActual === opt.value
        return finish({ ok: true, method: 'select', value: selectActual, readbackVerified: selectReadback, ...selectReadback === false ? { readbackMismatch: 'mismatch' } : {}, inputType: 'select', sensitive: false })
      }
      if (el.isContentEditable) {
        if (appendRequested) {
          let container = el
          while (container.lastChild && container.lastChild.nodeType === 1) container = container.lastChild
          const lastText = container.lastChild && container.lastChild.nodeType === 3 ? container.lastChild : null
          if (lastText) lastText.appendData(value.slice(appendPrefix.length))
          else container.append(document.createTextNode(value.slice(appendPrefix.length)))
        } else el.textContent = value
        el.dispatchEvent(new Event('input', { bubbles: true }))
        __dshCommitEvents(el)
        const actual = String(el.textContent ?? '')
        const editableReadback = actual === value
        return finish({ ok: true, method: 'contenteditable', value: actual, readbackVerified: editableReadback, ...editableReadback === false ? { readbackMismatch: __dshClassifyReadback(value, actual) } : {}, inputType: 'contenteditable', sensitive: false })
      }
      if (tag === 'TEXTAREA') {
        setNative(el, HTMLTextAreaElement.prototype, value)
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
        __dshCommitEvents(el)
        const actual = String(el.value ?? '')
        const textareaReadback = textareaValueMatches(actual, value)
        return finish({ ok: true, method: 'textarea', value: actual, readbackVerified: textareaReadback, ...textareaReadback === false ? { readbackMismatch: __dshClassifyReadback(value, actual) } : {}, inputType: 'textarea', sensitive: false })
      }
      if (__dshOtpMultiBox(el, value.length)) return { ok: false, error: 'otp_multi_box: target is one box of a multi-box one-time-code input; a multi-character value would be truncated or misfiled. Fill each single-character box separately or type the code instead, and do not retry blindly — repeated or partial codes can invalidate the attempt', errorClass: 'otp_multi_box', inputType: type || 'input' }
      setNative(el, HTMLInputElement.prototype, value)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      __dshCommitEvents(el)
      const actual = String(el.value ?? '')
      const sensitive = type === 'password'
      // Chromium normalizes typed values on assignment (time drops zero seconds, numbers lose
      // padding); compare against the browser-normalized form of the request, not the raw string.
      let wanted = value
      if (actual !== value) {
        try {
          const probeInput = document.createElement('input')
          probeInput.type = el.type || 'text'
          probeInput.value = value
          if (probeInput.value !== '') wanted = probeInput.value
        } catch {}
      }
      const inputReadback = sensitive ? actual.length === value.length : actual === wanted
      return finish({ ok: true, method: 'input', value: sensitive ? '' : actual, readbackVerified: inputReadback, ...inputReadback === false && !sensitive ? { readbackMismatch: __dshClassifyReadback(wanted, actual) } : {}, inputType: type || 'input', sensitive })
  `
}
