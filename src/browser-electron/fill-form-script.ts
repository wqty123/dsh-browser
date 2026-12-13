import type { BrowserFillRequest } from '../browser/types.ts'
import { TYPED_INPUT_VALIDATION_SOURCE } from './typed-input-validation.ts'
import { EDITABLE_RETARGET_SOURCE } from './editable-retarget.ts'
import { REQUEST_SUBMIT_SOURCE } from './form-submit-script.ts'
import { TEXTAREA_READBACK_SOURCE } from './textarea-readback-script.ts'
import { COMMIT_EVENTS_SOURCE, OTP_GUARD_SOURCE, READBACK_CLASSIFICATION_SOURCE } from './readback-classification.ts'
import { CONTENTEDITABLE_PREPARE_SOURCE } from './contenteditable-cdp.ts'

export function fillFormScript(request: BrowserFillRequest): string {
    const specs = JSON.stringify(request.fields.map(f => ({
      selector: f.selector ?? null,
      name: f.name ?? null,
      label: f.label ?? null,
      placeholder: f.placeholder ?? null,
      // A field with NO kind is a field with no kind FILTER: absent, not 'text'. Defaulting
      // it to 'text' here made `if (spec.kind)` above always true, so every unspecified
      // field was narrowed to an <input> — dsh_browser_input on a <textarea> reported
      // `no "text" control matched`, and a contenteditable could not match any kind at all.
      // The value stays a string or null (never undefined): the in-page check tests truthiness,
      // and JSON drops an undefined member entirely, which is the same thing here.
      kind: f.kind ?? null,
      rootIndex: f.rootIndex ?? null,
      index: f.index ?? null,
      value: f.value,
    })))
    const submitFlag = request.submit === true
  return `(() => {
      const specs = ${specs}
      const out = []
      ${REQUEST_SUBMIT_SOURCE}
      ${TEXTAREA_READBACK_SOURCE}
      ${READBACK_CLASSIFICATION_SOURCE}
      ${OTP_GUARD_SOURCE}
      ${COMMIT_EVENTS_SOURCE}
      const setNative = (el, proto, value) => {
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
        if (setter) setter.call(el, value)
        else el.value = value
      }
      const visible = (el) => {
        const r = el.getBoundingClientRect()
        const cs = getComputedStyle(el)
        return r.width >= 4 && r.height >= 4 && cs.visibility !== 'hidden' && cs.display !== 'none'
      }
      const describe = (spec) => spec.selector || spec.name || spec.label || spec.placeholder || '(unspecified)'
      const matches = (el, spec) => {
        if (spec.selector) { try { return el.matches(spec.selector) } catch { return false } }
        if (spec.name && el.name === spec.name) return true
        if (spec.placeholder && el.placeholder === spec.placeholder) return true
        if (spec.label) {
          if (el.getAttribute('aria-label') === spec.label) return true
          if (el.id) {
            const lbl = (el.getRootNode().querySelector ? el.getRootNode() : document).querySelector('label[for=' + JSON.stringify(el.id) + ']')
            if (lbl && (lbl.textContent || '').trim() === spec.label) return true
          }
          const wrap = el.closest('label')
          if (wrap && (wrap.textContent || '').trim() === spec.label) return true
        }
        return false
      }
      // Every root this page exposes: the top document plus its shadow trees (recursively)
      // and same-origin iframes. The snapshot and waitFor already walk all of them, so an
      // element inside one is shown to the model and can be waited for — resolving a click or
      // a fill used to look at the top document alone and answer "not found" for something
      // the model had just been handed a reference to. The two must agree about what exists.
      // (Kept in step with the collector in the snapshot script above.)
      const allRoots = () => {
        const roots = []
        const seen = new Set()
        const visit = doc => {
          if (seen.has(doc)) return
          seen.add(doc)
          roots.push(doc)
          for (const el of doc.querySelectorAll('*')) {
            if (el.shadowRoot) visit(el.shadowRoot)
            if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
              try { const d = el.contentDocument; if (d) visit(d) } catch { /* cross-origin */ }
            }
          }
        }
        visit(document)
        return roots
      }
      const roots = allRoots()
      const candidates = (spec) => {
        const useRoots = typeof spec.rootIndex === 'number' && Number.isInteger(spec.rootIndex) && spec.rootIndex >= 0
          ? roots.slice(spec.rootIndex, spec.rootIndex + 1)
          : roots
        const all = spec.selector
          ? useRoots.flatMap(root => [...root.querySelectorAll(spec.selector)])
          : useRoots.flatMap(root => [...root.querySelectorAll('input, textarea, select, [contenteditable="true"]')]).filter(el => matches(el, spec))
        const vis = all.filter(visible)
        const pool = vis.length > 0 ? vis : all
        return typeof spec.index === 'number' && Number.isInteger(spec.index) && spec.index >= 0 ? pool.slice(spec.index, spec.index + 1) : pool
      }
      for (const spec of specs) {
        let els
        try {
          els = candidates(spec)
        } catch (e) {
          // A malformed selector must not abort the whole batch; report the
          // field as failed and continue with the rest.
          out.push({ ok: false, error: String(e), target: describe(spec) })
          continue
        }
        if (els.length === 0) { out.push({ ok: false, error: 'field not found', target: describe(spec) }); continue }
        let el = els[0]
        // The caller may name a kind. Honor it: the branches below read the element's own
        // tag/type, so without this a selector matching two different controls acted on
        // whichever came first — usually right, which is what hid the mistake. A field that
        // names NO kind gets no filter at all: the element's own tag then decides the
        // branch, which is what "kind defaults to text" was always trying to say.
        if (spec.kind) {
          const matchesKind = (node) => {
            const nodeTag = node.tagName
            const nodeType = (node.type || '').toLowerCase()
            if (spec.kind === 'select') return nodeTag === 'SELECT'
            if (spec.kind === 'textarea') return nodeTag === 'TEXTAREA'
            if (spec.kind === 'checkbox' || spec.kind === 'radio') return nodeType === spec.kind
            // 'text': the plain-value branch covers <input> AND <textarea>, and the batch
            // already collects [contenteditable="true"] as a settable control — so all three
            // must match. Requiring nodeTag === 'INPUT' here reported "no text control
            // matched" for a textarea and left the contenteditable branch below unreachable.
            if (nodeTag === 'TEXTAREA') return true
            if (node.isContentEditable === true) return true
            return nodeTag === 'INPUT' && nodeType !== 'checkbox' && nodeType !== 'radio' && nodeType !== 'file'
          }
          const wanted = els.find(matchesKind)
          if (wanted === undefined) {
            out.push({ ok: false, error: 'no "' + spec.kind + '" control matched', target: describe(spec) })
            continue
          }
          els.length = 0
          els.push(wanted)
          // el was bound before the filter narrowed els, so the branches below would still
          // read the first match — the very silent wrong-element behaviour this filter exists
          // to remove.
          el = els[0]
        }
          ${EDITABLE_RETARGET_SOURCE}
          ${CONTENTEDITABLE_PREPARE_SOURCE}
        const beforeTag = el.tagName
        const beforeType = (el.type || '').toLowerCase()
        const directControl = el.isContentEditable === true || beforeTag === 'TEXTAREA' || beforeTag === 'SELECT' || beforeTag === 'INPUT'
        if (!directControl) {
          const retarget = retargetEditableInput(el, true)
          if (retarget.error !== undefined) { out.push({ ok: false, error: retarget.error, errorClass: retarget.errorClass, target: describe(spec) }); continue }
          el = retarget.el
        }
        const tag = el.tagName
        const type = (el.type || '').toLowerCase()

          ${TYPED_INPUT_VALIDATION_SOURCE}
        try {
          if ((tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') && el.disabled === true) { out.push({ ok: false, error: 'not_enabled: target is disabled; enable it or choose another control', errorClass: 'not_enabled', target: describe(spec), inputType: type || tag.toLowerCase() }); continue }
          if ((tag === 'INPUT' || tag === 'TEXTAREA') && el.readOnly === true) { out.push({ ok: false, error: 'not_editable: target is read-only; choose an editable input', errorClass: 'not_editable', target: describe(spec), inputType: type || tag.toLowerCase() }); continue }
          if (tag === 'INPUT') {
            const invalid = typedValueError(el, type, String(spec.value))
            if (invalid !== '') { out.push({ ok: false, error: invalid, errorClass: 'invalid_typed_value', target: describe(spec), inputType: type || 'input' }); continue }
          }
          if (tag === 'SELECT') {
            const wanted = String(spec.value)
            let expectedOption = wanted
            const wantedList = el.multiple ? wanted.split(',').map(x => x.trim()) : []
            if (el.multiple) {
              let hit = false
              for (const o of [...el.options]) {
                o.selected = wantedList.includes(o.value) || wantedList.includes((o.textContent || '').trim())
                if (o.selected) hit = true
              }
              if (!hit) { out.push({ ok: false, error: 'option not found: ' + wanted, target: describe(spec) }); continue }
            } else {
              let opt = [...el.options].find(o => o.value === wanted)
              if (!opt) opt = [...el.options].find(o => (o.textContent || '').trim() === wanted)
              if (!opt) { out.push({ ok: false, error: 'option not found: ' + wanted, target: describe(spec) }); continue }
              setNative(el, HTMLSelectElement.prototype, opt.value)
              expectedOption = opt.value
            }
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
            __dshCommitEvents(el)
            const selectReadback = el.multiple ? wantedList.every(one => [...el.options].some(o => o.selected && (o.value === one || (o.textContent || '').trim() === one))) : String(el.value ?? '') === expectedOption
            out.push({ ok: true, method: 'select', target: describe(spec), readbackVerified: selectReadback, ...selectReadback === false ? { readbackMismatch: 'mismatch' } : {}, actualValue: String(el.value ?? ''), inputType: 'select' })
          } else if (type === 'file') {
            out.push({ ok: false, error: 'file inputs cannot be set from script; use dsh_browser_download or ask the human', target: describe(spec) })
          } else if (type === 'checkbox') {
            const want = spec.value === true || spec.value === 'true' || spec.value === 'on'
            if (el.checked !== want) el.click()
            out.push({ ok: true, method: 'checkbox', target: describe(spec), readbackVerified: el.checked === want, actualValue: String(el.checked), inputType: 'checkbox' })
          } else if (type === 'radio') {
            const wanted = String(spec.value)
            const radio = [...(el.getRootNode().querySelectorAll ? el.getRootNode() : document).querySelectorAll('input[type="radio"][name=' + JSON.stringify(el.name || '') + ']')]
              .filter(r => r.form === el.form)
              .find(r => r.value === wanted || (r === el && (spec.value === true || spec.value === 'true')))
            if (!radio) { out.push({ ok: false, error: 'radio option not found: ' + wanted, target: describe(spec) }); continue }
            if (!radio.checked) radio.click()
            out.push({ ok: true, method: 'radio', target: describe(spec), readbackVerified: radio.checked === true, actualValue: String(radio.checked), inputType: 'radio' })
          } else if (el.isContentEditable) {
            // Rich-text editors reconcile trusted input only: prepare the host here and let
            // the provider fill it through the CDP pipeline after this batch script returns.
            const prepare = __dshPrepareContenteditable(el, false)
            const rect = prepare.host.getBoundingClientRect()
            out.push({ ok: true, method: 'contenteditable', cdp: true, token: prepare.token, focused: prepare.focused, mac: prepare.mac, before: prepare.before, scoped: prepare.scoped, insert: String(spec.value), x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2), target: describe(spec), inputType: 'contenteditable' })
          } else if (tag === 'TEXTAREA') {
            setNative(el, HTMLTextAreaElement.prototype, String(spec.value))
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
            __dshCommitEvents(el)
            const textareaActual = String(el.value ?? '')
            const textareaReadback = textareaValueMatches(textareaActual, String(spec.value))
            out.push({ ok: true, method: 'textarea', target: describe(spec), readbackVerified: textareaReadback, ...textareaReadback === false ? { readbackMismatch: __dshClassifyReadback(String(spec.value), textareaActual) } : {}, actualValue: textareaActual, inputType: 'textarea' })
          } else {
            if (__dshOtpMultiBox(el, String(spec.value).length)) { out.push({ ok: false, error: 'otp_multi_box: target is one box of a multi-box one-time-code input; a multi-character value would be truncated or misfiled. Fill each single-character box separately or type the code instead, and do not retry blindly — repeated or partial codes can invalidate the attempt', errorClass: 'otp_multi_box', target: describe(spec), inputType: type || 'input' }); continue }
            setNative(el, HTMLInputElement.prototype, String(spec.value))
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
            __dshCommitEvents(el)
            const inputActual = String(el.value ?? '')
            const inputReadback = type === 'password' ? inputActual.length === String(spec.value).length : inputActual === String(spec.value)
            out.push({ ok: true, method: 'input', target: describe(spec), readbackVerified: inputReadback, ...inputReadback === false && type !== 'password' ? { readbackMismatch: __dshClassifyReadback(String(spec.value), inputActual) } : {}, ...(type === 'password' ? {} : { actualValue: inputActual }), inputType: type || 'input' })
          }
        } catch (e) {
          out.push({ ok: false, error: String(e), target: describe(spec) })
        }
      }
      let submitted = false
      const fieldsComplete = out.length === specs.length && out.every(row => row.ok === true && row.readbackVerified !== false && row.cdp !== true)
      if (${submitFlag} && fieldsComplete) {
        let last = null
        for (const spec of specs) {
          try { const els = candidates(spec); if (els.length > 0) { last = els[0]; break } } catch { /* skip */ }
        }
        const form = last && (last.form || last.closest('form'))
        if (form) submitted = requestFormSubmit(form)
      }
      return { fields: out, submitted }
    })()`
}
