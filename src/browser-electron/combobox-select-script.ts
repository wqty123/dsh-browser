/**
 * In-page ARIA combobox / custom dropdown selection helpers, shared by setValue and selectOption.
 * Embedded source, not executed in Node. No backticks or template interpolation may appear inside
 * the source: it is embedded inside TypeScript template literals.
 * @module dsh-browser/browser-electron/combobox-select-script
 */

/**
 * Defines `__dshComboSelectOption(el, mode)` where mode is `{ value, text, index }` (null value/text,
 * -1 index when unused). Resolves the combobox trigger at or around the target, opens its detached
 * portal listbox/menu (mounted anywhere in the document, typically at document.body), optionally
 * types the requested text into a searchable inner input, matches an option, clicks it, and reads
 * the selection back from the trigger.
 */
export const COMBOBOX_SELECT_SOURCE = `
const __dshComboVisible = (node) => {
  if (!node || node.nodeType !== 1) return false
  const style = getComputedStyle(node)
  if (style.display === 'none' || style.visibility === 'hidden') return false
  const rect = node.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}
const __dshComboIsTrigger = (node) => {
  if (!node || !node.getAttribute) return false
  const role = node.getAttribute('role') || ''
  const popup = node.getAttribute('aria-haspopup') || ''
  return role === 'combobox' || popup === 'listbox' || popup === 'menu' || popup === 'grid' || popup === 'tree'
}
const __dshComboTrigger = (el) => {
  if (!el) return null
  if (__dshComboIsTrigger(el)) return el
  for (let node = el.parentElement, depth = 0; node && node !== document.body && node !== document.documentElement && depth < 5; node = node.parentElement, depth += 1) {
    if (__dshComboIsTrigger(node)) return node
    // A small wrapper around the real trigger (Ant Design style) still counts; the document
    // itself never does, or every page with one combobox would resolve any target to it.
    if (depth < 2 && node.querySelector && node.querySelector('[role="combobox"]')) return node.querySelector('[role="combobox"]')
  }
  return null
}
const __dshComboOpen = async (trigger) => {
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const controlled = () => {
    for (const attr of ['aria-controls', 'aria-owns']) {
      const id = trigger.getAttribute(attr)
      if (!id) continue
      const node = document.getElementById(id)
      if (node && __dshComboVisible(node)) return node
    }
    return null
  }
  const anyOverlay = () => {
    const candidates = document.querySelectorAll('[role="listbox"],[role="menu"],[role="grid"],[data-radix-popper-content-wrapper],[data-radix-select-viewport]')
    const visible = [...candidates].filter(n => __dshComboVisible(n))
    return visible.length > 0 ? visible[visible.length - 1] : null
  }
  let overlay = controlled()
  if (!overlay) overlay = anyOverlay()
  if (overlay && trigger.getAttribute('aria-expanded') === 'true') return overlay
  for (const type of ['mousedown', 'mouseup', 'click']) trigger.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }))
  if (typeof trigger.focus === 'function') trigger.focus()
  const deadline = Date.now() + 1500
  while (Date.now() < deadline) {
    overlay = controlled() || anyOverlay()
    if (overlay) return overlay
    await sleep(50)
  }
  return null
}
const __dshComboItems = (overlay) => {
  const primary = [...overlay.querySelectorAll('[role="option"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"]')].filter(n => __dshComboVisible(n))
  if (primary.length > 0) return primary
  return [...overlay.querySelectorAll('[role="gridcell"],li[data-value],[data-value]')].filter(n => __dshComboVisible(n))
}
const __dshComboNorm = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim()
const __dshComboMatch = (items, mode) => {
  if (mode.index >= 0) return items[mode.index] || null
  const lower = (s) => __dshComboNorm(s).toLowerCase()
  if (mode.value !== null) {
    for (const it of items) if (String(it.getAttribute('data-value') || it.getAttribute('value') || '') === mode.value) return it
  }
  if (mode.text !== null) {
    for (const it of items) if (__dshComboNorm(it.textContent) === mode.text) return it
    for (const it of items) if (__dshComboNorm(it.getAttribute('aria-label')) === mode.text) return it
    for (const it of items) if (__dshComboNorm(it.getAttribute('data-value')) === mode.text || __dshComboNorm(it.getAttribute('value')) === mode.text) return it
    for (const it of items) if (lower(it.textContent) === lower(mode.text)) return it
    for (const it of items) if (lower(it.textContent).indexOf(lower(mode.text)) === 0 && lower(mode.text) !== '') return it
  }
  return null
}
const __dshComboSelectOption = async (el, mode) => {
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  const trigger = __dshComboTrigger(el)
  if (!trigger) return { ok: false, error: 'not_combobox', errorClass: 'not_combobox' }
  if (trigger.getAttribute('aria-disabled') === 'true' || trigger.disabled === true) return { ok: false, error: 'not_enabled: combobox trigger is disabled', errorClass: 'not_enabled', inputType: 'combobox' }
  const overlay = await __dshComboOpen(trigger)
  if (!overlay) return { ok: false, error: 'combobox_no_listbox: clicking the trigger did not open a visible role=listbox/menu overlay', errorClass: 'no_overlay', inputType: 'combobox' }
  let items = __dshComboItems(overlay)
  let hit = __dshComboMatch(items, mode)
  const search = trigger.tagName === 'INPUT' ? trigger : (trigger.querySelector('input') || overlay.querySelector('input'))
  if (!hit && search && mode.text !== null && mode.text !== '') {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(search, mode.text)
    search.dispatchEvent(new Event('input', { bubbles: true }))
    search.dispatchEvent(new Event('change', { bubbles: true }))
    await sleep(350)
    items = __dshComboItems(overlay)
    hit = __dshComboMatch(items, mode)
  }
  if (!hit) return { ok: false, error: 'option not found: ' + String(mode.text !== null ? mode.text : (mode.value !== null ? mode.value : mode.index)), errorClass: 'option_not_found', inputType: 'combobox' }
  if (typeof hit.scrollIntoView === 'function') hit.scrollIntoView({ block: 'nearest' })
  await sleep(30)
  for (const type of ['mousedown', 'mouseup', 'click']) hit.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }))
  await sleep(150)
  const chosenText = __dshComboNorm(hit.textContent)
  const triggerText = __dshComboNorm(trigger.tagName === 'INPUT' ? trigger.value : trigger.textContent)
  const ariaSelected = hit.getAttribute('aria-selected') === 'true'
  const readback = ariaSelected || (chosenText !== '' && triggerText.indexOf(chosenText) !== -1) || (mode.text !== null && triggerText !== '' && triggerText.indexOf(mode.text) !== -1)
  return {
    ok: true,
    method: 'combobox',
    value: String(hit.getAttribute('data-value') || hit.getAttribute('value') || chosenText),
    text: chosenText,
    readbackVerified: readback,
    inputType: 'combobox',
    listboxClosed: !__dshComboVisible(overlay),
    sensitive: false
  }
}
`
