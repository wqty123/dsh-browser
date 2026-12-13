/**
 * In-page selectOption body: native <select> by value/text/index, or the ARIA combobox portal
 * path for custom dropdowns. Embedded source, not executed in Node.
 * @module dsh-browser/browser-electron/select-option-script
 */
import { COMBOBOX_SELECT_SOURCE } from './combobox-select-script.ts'

/** Build the in-page select body for one option matcher triple. */
export function selectOptionBody(request: { optionValue?: string; optionText?: string; optionIndex?: number }): string {
  return `
      if (el.tagName !== 'SELECT') {
        ${COMBOBOX_SELECT_SOURCE}
        const comboMode = {
          value: ${JSON.stringify(request.optionValue ?? null)},
          text: ${JSON.stringify(request.optionText ?? null)},
          index: ${String(request.optionIndex ?? -1)}
        }
        if (comboMode.text !== null) comboMode.text = comboMode.text.replace(/\\s+/g, ' ').trim()
        const combo = await __dshComboSelectOption(el, comboMode)
        if (combo.errorClass === 'not_combobox') return { ok: false, error: 'element is not a <select> or an ARIA combobox (' + el.tagName + ')' }
        return combo
      }
      const optionValue = ${JSON.stringify(request.optionValue ?? null)}
      const optionText = ${JSON.stringify(request.optionText ?? null)}
      const optionIndex = ${String(request.optionIndex ?? -1)}
      let opt = null
      if (optionValue !== null) opt = [...el.options].find(o => o.value === optionValue)
      if (!opt && optionText !== null) opt = [...el.options].find(o => (o.textContent || '').trim() === optionText)
      if (!opt && optionIndex >= 0) opt = el.options[optionIndex] ?? null
      if (!opt) return { ok: false, error: 'option not found' }
      for (const option of el.options) option.selected = false
      opt.selected = true
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return { ok: true, value: opt.value, text: (opt.textContent || '').trim() }
  `
}
