/**
 * Page scripts for the Web sidebar automation carrier.
 *
 * They run inside the sandboxed proxied guest through the authenticated command channel. Unlike
 * CDP trusted input, DOM input here is synthetic by construction; the carrier declares that limit
 * rather than pretending generated events are OS input.
 * @module dsh-builtin-browser/host/web-panel-page-scripts
 */

import type { BrowserA11yRequest, BrowserClickSequenceRequest, BrowserContentRequest, BrowserElementTarget, BrowserFillRequest, BrowserGetValueRequest, BrowserScrapeRequest, BrowserSetValueRequest, BrowserSnapshotRequest, BrowserTypeRequest, BrowserWaitRequest } from '../browser/types.ts'
import { DEEP_DOM_SOURCE } from '../browser/deep-dom.ts'
import { TARGET_RESOLUTION_SOURCE } from '../browser/target-resolution.ts'
import { challengeDetectSource } from '../browser/anti-bot.ts'

const LOGICAL_URL = '(window.__dshGuestLocation && window.__dshGuestLocation.href) || location.href'

function valueLiteral(value: unknown): string {
  return JSON.stringify(value ?? null)
}

function targetPrelude(target: BrowserElementTarget | undefined): string {
  return `${DEEP_DOM_SOURCE}\n${TARGET_RESOLUTION_SOURCE}\nconst __targetSpec = ${valueLiteral(target)};\n`
}

function resolveTargetStatement(): string {
  return `let node = __targetSpec ? __dshResolveTarget(__targetSpec) : null;`
}

function targetOrPointScript(target: BrowserElementTarget | undefined, x: number | undefined, y: number | undefined, body: string): string {
  return `(() => {${targetPrelude(target)}
    ${resolveTargetStatement()}
    let point = null
    if (node) {
      node.scrollIntoView({ block: 'center', inline: 'center' })
      const rect = node.getBoundingClientRect()
      point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    } else if (${valueLiteral(x)} !== null && ${valueLiteral(y)} !== null) {
      point = { x: Number(${valueLiteral(x)}), y: Number(${valueLiteral(y)}) }
      node = document.elementFromPoint(point.x, point.y)
    }
    if (!point || !node) throw new Error('no element at that target')
    ${body}
  })()`
}

const EVENT_HELPERS = `
  const fireMouse = (node, type, x, y) => node.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, button: 0, buttons: type === 'mouseup' || type === 'click' ? 0 : 1 }))
  const firePointer = (node, type, x, y) => {
    if (typeof PointerEvent === 'function') node.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' || type === 'click' ? 0 : 1, pointerType: 'mouse', isPrimary: true }))
  }
  const clickAt = (node, x, y) => {
    firePointer(node, 'pointerover', x, y)
    fireMouse(node, 'mouseover', x, y)
    firePointer(node, 'pointerdown', x, y)
    fireMouse(node, 'mousedown', x, y)
    try { node.focus && node.focus({ preventScroll: true }) } catch {}
    firePointer(node, 'pointerup', x, y)
    fireMouse(node, 'mouseup', x, y)
    if (typeof node.click === 'function' && !node.disabled) node.click()
  }
  const nativeSetter = (node, property) => {
    const proto = Object.getPrototypeOf(node)
    const descriptor = proto && Object.getOwnPropertyDescriptor(proto, property)
    return descriptor && typeof descriptor.set === 'function' ? descriptor.set : null
  }
  const setControlValue = (node, value, append) => {
    const text = String(value)
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
      const setter = nativeSetter(node, 'value')
      const next = append === true ? String(node.value || '') + text : text
      if (setter) setter.call(node, next)
      else node.value = next
    } else if (node instanceof HTMLSelectElement) {
      node.value = text
    } else if (node.isContentEditable) {
      if (append === true) node.textContent = String(node.textContent || '') + text
      else node.textContent = text
    } else throw new Error('target is not editable')
    node.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, composed: true, inputType: 'insertText', data: text }))
    node.dispatchEvent(new Event('change', { bubbles: true, composed: true }))
    return node.isContentEditable ? String(node.textContent || '') : String(node.value || '')
  }
`

export function clickScript(request: { readonly target?: BrowserElementTarget; readonly x?: number; readonly y?: number }): string {
  return targetOrPointScript(request.target, request.x, request.y, `${EVENT_HELPERS}
    clickAt(node, point.x, point.y)
    return null
  `)
}

export function clickSequenceScript(request: BrowserClickSequenceRequest): string {
  return `(async () => {${EVENT_HELPERS}
    const points = ${valueLiteral(request.points)}
    const interval = Math.max(0, Number(${valueLiteral(request.intervalMs ?? 40)}) || 40)
    let clicked = 0
    for (const point of points) {
      const node = document.elementFromPoint(point.x, point.y)
      if (!node) return { clicked, failedAt: clicked, error: 'no element at point' }
      clickAt(node, point.x, point.y)
      clicked += 1
      if (clicked < points.length) await new Promise(resolve => setTimeout(resolve, interval))
    }
    return { clicked }
  })()`
}

export function typeScript(request: BrowserTypeRequest): string {
  return `(async () => {${targetPrelude(request.target)}${EVENT_HELPERS}
    const text = String(${valueLiteral(request.text)})
    ${resolveTargetStatement()}
    const editable = node || document.activeElement
    if (!editable) throw new Error('no editable target is focused')
    if (node) {
      node.scrollIntoView({ block: 'center', inline: 'center' })
      try { node.focus({ preventScroll: true }) } catch { node.focus && node.focus() }
    }
    const keyEvents = ${valueLiteral(request.keyEvents === true)}
    const inputTypes = typeof InputEvent === 'function'
    const before = editable.isContentEditable ? String(editable.textContent || '') : String(editable.value || '')
    if (keyEvents) {
      for (const char of text) {
        editable.dispatchEvent(new KeyboardEvent('keydown', { key: char, bubbles: true, cancelable: true, composed: true }))
        editable.dispatchEvent(new KeyboardEvent('keypress', { key: char, bubbles: true, cancelable: true, composed: true }))
        setControlValue(editable, char, true)
        editable.dispatchEvent(new KeyboardEvent('keyup', { key: char, bubbles: true, cancelable: true, composed: true }))
      }
    } else {
      setControlValue(editable, text, true)
    }
    const after = editable.isContentEditable ? String(editable.textContent || '') : String(editable.value || '')
    const sensitive = editable instanceof HTMLInputElement && String(editable.type || '').toLowerCase() === 'password'
    return {
      ...sensitive ? { sensitive: true } : {},
      readbackVerified: sensitive ? after.length === before.length + text.length : after === before + text,
      ...sensitive ? {} : { actualValue: after.slice(-2000) },
    }
  })()`
}

export function keyScript(key: string): string {
  return `(() => {
    const key = String(${valueLiteral(key)})
    const node = document.activeElement || document.body || document.documentElement
    if (!node) throw new Error('no focused element')
    const codes = { Enter: 'Enter', Tab: 'Tab', Escape: 'Escape', Backspace: 'Backspace', Delete: 'Delete', ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', ' ': 'Space' }
    const init = { key, code: codes[key] || key, bubbles: true, cancelable: true, composed: true }
    node.dispatchEvent(new KeyboardEvent('keydown', init))
    node.dispatchEvent(new KeyboardEvent('keypress', init))
    if (key.length === 1) {
      const editable = node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement ? node : node instanceof HTMLElement && node.isContentEditable ? node : null
      if (editable) {
        try { editable.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: key })) } catch {}
        if (editable instanceof HTMLInputElement || editable instanceof HTMLTextAreaElement) {
          const start = typeof editable.selectionStart === 'number' ? editable.selectionStart : editable.value.length
          const end = typeof editable.selectionEnd === 'number' ? editable.selectionEnd : start
          editable.value = editable.value.slice(0, start) + key + editable.value.slice(end)
          try { editable.setSelectionRange(start + 1, start + 1) } catch {}
        } else {
          try { document.execCommand('insertText', false, key) } catch {}
        }
        editable.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: key }))
      }
    }
    if (key === 'Enter' && node instanceof HTMLElement && typeof node.click === 'function' && /^(BUTTON|A)$/.test(node.tagName)) node.click()
    node.dispatchEvent(new KeyboardEvent('keyup', init))

    return null
  })()`
}

export function scrollScript(request: { readonly deltaX?: number; readonly deltaY?: number; readonly selector?: string; readonly toTop?: boolean; readonly toBottom?: boolean }): string {
  return `(() => {
    if (${valueLiteral(request.selector ?? null)} !== null) {
      const node = document.querySelector(String(${valueLiteral(request.selector ?? '')}))
      if (!node) throw new Error('scroll selector was not found')
      node.scrollIntoView({ block: 'center', inline: 'center' })
    } else if (${valueLiteral(request.toTop === true)}) window.scrollTo(0, 0)
    else if (${valueLiteral(request.toBottom === true)}) window.scrollTo(0, Math.max(document.body ? document.body.scrollHeight : 0, document.documentElement ? document.documentElement.scrollHeight : 0))
    else window.scrollBy(Number(${valueLiteral(request.deltaX ?? 0)}) || 0, Number(${valueLiteral(request.deltaY ?? 0)}) || 0)
    return null
  })()`
}

export function setValueScript(request: BrowserSetValueRequest): string {
  return `(() => {${targetPrelude(request.target)}${EVENT_HELPERS}
    ${resolveTargetStatement()}
    if (!node) throw new Error('target was not found')
    node.scrollIntoView({ block: 'center', inline: 'center' })
    try { node.focus({ preventScroll: true }) } catch { node.focus && node.focus() }
    const actual = setControlValue(node, ${valueLiteral(request.value)}, ${valueLiteral(request.append === true)})
    const sensitive = node instanceof HTMLInputElement && String(node.type || '').toLowerCase() === 'password'
    const expected = ${valueLiteral(request.append === true)} ? null : String(${valueLiteral(request.value)})
    if (${valueLiteral(request.submit === true)} && node.form) {
      if (typeof node.form.requestSubmit === 'function') node.form.requestSubmit()
      else node.form.submit()
    }
    return {
      method: node instanceof HTMLSelectElement ? 'select' : node instanceof HTMLTextAreaElement ? 'textarea' : node instanceof HTMLInputElement ? 'input' : 'contenteditable',
      value: sensitive ? '[hidden password]' : actual,
      ...sensitive ? { sensitive: true } : {},
      readbackVerified: expected === null ? true : sensitive ? actual.length === expected.length : actual === expected,
      inputType: node instanceof HTMLInputElement ? String(node.type || 'text') : String(node.tagName || '').toLowerCase(),
      ...${valueLiteral(request.submit === true)} ? { submitted: !!node.form } : {},
    }
  })()`
}

export function clearValueScript(request: { readonly target: BrowserElementTarget }): string {
  return `(() => {${targetPrelude(request.target)}${EVENT_HELPERS}
    ${resolveTargetStatement()}
    if (!node) throw new Error('target was not found')
    try { node.focus({ preventScroll: true }) } catch { node.focus && node.focus() }
    setControlValue(node, '', false)
    return { cleared: true }
  })()`
}

export function checkScript(request: { readonly target: BrowserElementTarget; readonly checked?: boolean }): string {
  return `(() => {${targetPrelude(request.target)}
    ${resolveTargetStatement()}
    if (!node || !(node instanceof HTMLInputElement) || !['checkbox', 'radio'].includes(String(node.type || '').toLowerCase())) throw new Error('target is not a checkbox or radio input')
    const wanted = ${valueLiteral(request.checked !== false)}
    if (node.checked !== wanted) node.click()
    node.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    node.dispatchEvent(new Event('change', { bubbles: true, composed: true }))
    return { checked: node.checked === true }
  })()`
}

export function selectOptionScript(request: { readonly target: BrowserElementTarget; readonly value?: string; readonly label?: string; readonly index?: number }): string {
  return `(() => {${targetPrelude(request.target)}
    ${resolveTargetStatement()}
    if (!node || !(node instanceof HTMLSelectElement)) throw new Error('target is not a select')
    const wantedValue = ${valueLiteral(request.value ?? null)}
    const wantedLabel = ${valueLiteral(request.label ?? null)}
    const wantedIndex = ${valueLiteral(request.index ?? null)}
    let option = null
    if (wantedIndex !== null) option = node.options[wantedIndex] || null
    if (!option && wantedValue !== null) option = Array.from(node.options).find(row => row.value === wantedValue) || null
    if (!option && wantedLabel !== null) option = Array.from(node.options).find(row => row.text === wantedLabel || row.label === wantedLabel) || null
    if (!option) throw new Error('select option was not found')
    node.value = option.value
    node.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    node.dispatchEvent(new Event('change', { bubbles: true, composed: true }))
    return { value: option.value, text: option.text }
  })()`
}

export function getValueScript(request: BrowserGetValueRequest): string {
  return `(() => {${targetPrelude(request.target)}
    ${resolveTargetStatement()}
    if (!node) throw new Error('target was not found')
    const sensitive = node instanceof HTMLInputElement && String(node.type || '').toLowerCase() === 'password'
    const value = node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement ? String(node.value || '') : node.isContentEditable ? String(node.textContent || '') : String(node.textContent || '')
    return { value: sensitive ? '[hidden password]' : value, ...sensitive ? { sensitive: true } : {} }
  })()`
}

export function fillFormScript(request: BrowserFillRequest): string {
  return `(() => {${DEEP_DOM_SOURCE}\n${EVENT_HELPERS}
    const spec = ${valueLiteral(request)}
    const results = []
    const visibleText = node => String(node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase()
    const labelFor = node => {
      const aria = String(node.getAttribute('aria-label') || '').toLowerCase()
      const labels = node.labels ? Array.from(node.labels).map(row => visibleText(row)).join(' ') : ''
      return [aria, labels, String(node.placeholder || '').toLowerCase()].join(' ')
    }
    let last = null
    for (const field of spec.fields) {
      const target = field.selector || field.name || field.label || field.placeholder || ''
      try {
        let nodes = []
        if (field.selector) nodes = Array.from(document.querySelectorAll(String(field.selector)))
        if (nodes.length === 0 && field.name) nodes = Array.from(document.querySelectorAll('[name=' + JSON.stringify(String(field.name)) + ']'))
        if (nodes.length === 0) {
          const wanted = String(field.label || field.placeholder || '').toLowerCase()
          nodes = Array.from(document.querySelectorAll('input,textarea,select,[contenteditable="true"]')).filter(node => wanted !== '' && labelFor(node).includes(wanted))
        }
        const node = nodes[Math.max(0, Number(field.index) || 0)]
        if (!node) throw new Error('field was not found')
        let method = node instanceof HTMLSelectElement ? 'select' : node instanceof HTMLTextAreaElement ? 'textarea' : node instanceof HTMLInputElement ? 'input' : 'contenteditable'
        if (node instanceof HTMLInputElement && ['checkbox', 'radio'].includes(String(node.type || '').toLowerCase())) {
          const wanted = field.value === true || String(field.value).toLowerCase() === 'true'
          if (node.checked !== wanted) node.click()
          method = String(node.type).toLowerCase()
        } else setControlValue(node, field.value, false)
        last = node
        const actual = node.isContentEditable ? String(node.textContent || '') : String(node.value || '')
        const sensitive = node instanceof HTMLInputElement && String(node.type || '').toLowerCase() === 'password'
        results.push({ ok: true, target: String(target), method, readbackVerified: sensitive ? actual.length === String(field.value).length : actual === String(field.value), ...sensitive ? {} : { actualValue: actual.slice(0, 500) }, inputType: node instanceof HTMLInputElement ? String(node.type || 'text') : method })
      } catch (error) {
        results.push({ ok: false, target: String(target), error: String(error && error.message || error) })
      }
    }
    let submitted = false
    if (spec.submit === true && last && last.form) {
      submitted = true
      if (typeof last.form.requestSubmit === 'function') last.form.requestSubmit()
      else last.form.submit()
    }
    return { fields: results, submitted }
  })()`
}

function visibleFilter(): string {
  return `const visible = el => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false
    const rect = el.getBoundingClientRect()
    if ((rect.width <= 0 && rect.height <= 0 && el.getClientRects().length === 0)) return false
    try {
      const style = getComputedStyle(el)
      return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) !== 0
    } catch { return true }
  }`
}

export function snapshotScript(request: BrowserSnapshotRequest, cap: number): string {
  return `(() => {${DEEP_DOM_SOURCE}\n${TARGET_RESOLUTION_SOURCE}\n${visibleFilter()}
    const scopeSelector = ${valueLiteral(request.selector ?? '')}
    const viewportOnly = ${valueLiteral(request.viewportOnly === true)}
    const cap = ${String(cap)}
    const SELECTOR = 'input, textarea, select, button, a[href], [role="button"], [role="searchbox"], [role="link"], [role="checkbox"], [contenteditable="true"], [tabindex]:not([tabindex="-1"])'
    let roots = [document]
    if (scopeSelector !== '') {
      const scoped = []
      for (const root of __dshRoots()) for (const node of root.querySelectorAll(scopeSelector)) scoped.push(node)
      if (scoped.length > 0) roots = scoped
    }
    const rows = []
    const seen = new Set()
    const scanRoot = root => {
      for (const el of root.querySelectorAll(SELECTOR)) {
        if (seen.has(el) || !visible(el)) continue
        seen.add(el)
        const rect = el.getBoundingClientRect()
        if (viewportOnly && (rect.bottom < 0 || rect.right < 0 || rect.top > innerHeight || rect.left > innerWidth)) continue
        const tag = String(el.tagName || '').toLowerCase()
        const type = String(el.type || '').toLowerCase()
        const kind = tag === 'a' ? 'link' : tag === 'button' || el.getAttribute('role') === 'button' ? 'button' : tag === 'select' ? 'select' : tag === 'textarea' ? 'textarea' : type === 'checkbox' ? 'checkbox' : tag === 'input' || el.isContentEditable || el.getAttribute('role') === 'searchbox' ? 'input' : 'other'
        const associatedLabel = el.labels && el.labels.length ? el.labels[0] : (typeof el.closest === 'function' ? el.closest('label') : null)
        const labelText = associatedLabel ? String(associatedLabel.innerText || associatedLabel.textContent || '').replace(/\s+/g, ' ').trim() : ''
        const label = String(el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || el.placeholder || el.getAttribute('alt') || labelText || el.name || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 120)
        rows.push({ ref: rows.length + 1, kind, label, selector: __dshSelectorFor(el), x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), observationWidth: Math.round(rect.width), observationHeight: Math.round(rect.height), observationInView: !(rect.bottom < 0 || rect.right < 0 || rect.top > innerHeight || rect.left > innerWidth) })
        if (rows.length >= cap) return true
      }
      return false
    }
    let truncated = false
    for (const root of roots) {
      truncated = scanRoot(root)
      if (truncated) break
    }
    const url = ${LOGICAL_URL}
    return {
      url,
      ...document.title ? { title: String(document.title) } : {},
      elements: rows,
      truncated,
      ...(url === 'about:blank' || url === '' ? { blank: true, note: 'the page is blank; nothing has been opened in this browser' } : {}),
    }
  })()`
}

export function a11yScript(request: BrowserA11yRequest, cap: number): string {
  return `(() => {${DEEP_DOM_SOURCE}\n${TARGET_RESOLUTION_SOURCE}\n${visibleFilter()}
    const includeHidden = ${valueLiteral(request.includeHidden === true)}
    const maxNodes = Math.max(10, Math.min(5000, Number(${valueLiteral(request.maxNodes ?? cap)}) || ${String(cap)}))
    const viewportOnly = ${valueLiteral(request.viewportOnly === true)}
    const SELECTOR = 'input, textarea, select, button, a[href], [role], [contenteditable="true"], [tabindex]:not([tabindex="-1"]), h1, h2, h3, label'
    const rows = []
    for (const el of document.querySelectorAll(SELECTOR)) {
      if (!includeHidden && !visible(el)) continue
      const rect = el.getBoundingClientRect()
      if (viewportOnly && (rect.bottom < 0 || rect.right < 0 || rect.top > innerHeight || rect.left > innerWidth)) continue
      const tag = String(el.tagName || '').toLowerCase()
      const type = String(el.type || '').toLowerCase()
      const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag === 'select' ? 'combobox' : tag === 'textarea' || tag === 'input' ? (type === 'checkbox' ? 'checkbox' : type === 'radio' ? 'radio' : 'textbox') : /^h[123]$/.test(tag) ? 'heading' : tag)
      const associatedLabel = el.labels && el.labels.length ? el.labels[0] : (typeof el.closest === 'function' ? el.closest('label') : null)
      const labelText = associatedLabel ? String(associatedLabel.innerText || associatedLabel.textContent || '').replace(/\s+/g, ' ').trim() : ''
      const name = String(el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || el.placeholder || el.getAttribute('alt') || labelText || el.name || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 160)
      const states = []
      if (el.disabled) states.push('disabled')
      if ('checked' in el) states.push(el.checked ? 'checked' : 'unchecked')
      if (el.getAttribute('aria-expanded') === 'true') states.push('expanded')
      rows.push({ ref: rows.length + 1, role, name, ...('value' in el && typeof el.value === 'string' && el.value !== '' && type !== 'password' ? { value: el.value.slice(0, 300) } : {}), states, depth: 0, tag, selector: __dshSelectorFor(el), x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) })
      if (rows.length >= maxNodes) break
    }
    return { url: ${LOGICAL_URL}, ...document.title ? { title: String(document.title) } : {}, count: rows.length, nodes: rows, truncated: rows.length >= maxNodes }
  })()`
}

export function waitScript(request: BrowserWaitRequest): string {
  return `(async () => {
    const spec = ${valueLiteral(request)}
    const started = Date.now()
    const timeout = Math.max(0, Number(spec.timeoutMs ?? 30000) || 0)
    const deadline = started + timeout
    const check = () => {
      const href = ${LOGICAL_URL}
      const text = document.body ? String(document.body.innerText || '') : ''
      const loaded = document.readyState === 'interactive' || document.readyState === 'complete'
      const urlOk = !spec.url || href === spec.url || href.startsWith(spec.url)
      const selectorOk = !spec.selector || !!document.querySelector(spec.selector)
      const textOk = !spec.text || text.includes(spec.text)
      const goneOk = !spec.textGone || !text.includes(spec.textGone)
      const timeOk = spec.timeMs === undefined || Date.now() - started >= spec.timeMs
      const dynamic = []
      if (spec.url) dynamic.push(urlOk)
      if (spec.selector) dynamic.push(selectorOk)
      if (spec.text) dynamic.push(textOk)
      if (spec.textGone) dynamic.push(goneOk)
      if (spec.timeMs !== undefined) dynamic.push(timeOk)
      const readyDynamic = dynamic.length === 0 ? true : spec.match === 'any' ? dynamic.some(Boolean) : dynamic.every(Boolean)
      return { ready: loaded && readyDynamic, href, readyState: document.readyState }
    }
    for (;;) {
      const current = check()
      if (current.ready) return { ready: true, reason: 'condition met', satisfied: ['condition met'], missing: [], conditions: [] }
      if (Date.now() >= deadline) return { ready: false, reason: 'condition not met (actual url: ' + current.href + ', readyState: ' + current.readyState + ')', satisfied: [], missing: ['condition not met'], conditions: [] }
      await new Promise(resolve => setTimeout(resolve, 150))
    }
  })()`
}

export function contentScript(request: BrowserContentRequest): string {
  return `(() => {
    const spec = ${valueLiteral(request)}
    const root = spec.selector ? document.querySelector(spec.selector) : document.documentElement
    if (!root) throw new Error('content selector was not found')
    let content = ''
    if (spec.format === 'html') content = root.outerHTML
    else if (spec.format === 'markdown') content = root.innerText || root.textContent || ''
    else if (spec.format === 'json') content = JSON.stringify({ url: ${LOGICAL_URL}, title: document.title || '', text: root.innerText || root.textContent || '' }, null, 2)
    else content = root.innerText || root.textContent || ''
    const max = Math.max(1, Number(spec.maxChars || (spec.format === 'html' || spec.format === 'json' ? 50000 : 20000)))
    return { content: String(content).slice(0, max), truncated: String(content).length > max }
  })()`
}

export function scrapeScript(request: BrowserScrapeRequest): string {
  return `(() => {
    const spec = ${valueLiteral(request)}
    const all = Array.from(document.querySelectorAll(spec.item))
    const offset = Math.max(0, Number(spec.offset) || 0)
    const limit = Math.max(1, Math.min(500, Number(spec.limit) || 500))
    const rows = []
    const fieldRows = Array.isArray(spec.fields) ? spec.fields : Object.entries(spec.fields || {}).map(([name, selector]) => ({ name, selector }))
    for (const item of all.slice(offset, offset + limit)) {
      const row = {}
      for (const field of fieldRows) {
        const text = String(field.selector || '')
        const at = text.lastIndexOf('@')
        const selector = at >= 0 ? text.slice(0, at) : text
        const attr = at >= 0 ? text.slice(at + 1) : ''
        const node = selector ? item.querySelector(selector) : item
        if (!node) { row[field.name] = null; continue }
        row[field.name] = attr ? node.getAttribute(attr) : String(node.innerText || node.textContent || '').trim()
        if (attr === 'href' && row[field.name]) { try { row[field.name] = new URL(row[field.name], ${LOGICAL_URL}).href } catch {} }
      }
      rows.push(row)
    }
    return { items: rows, count: rows.length, total: all.length }
  })()`
}
export function challengeScript(): string {
  return challengeDetectSource()
}

/** Schedule a navigation after the command acknowledgement has left the doomed document. */
export function navigationScript(action: 'navigate' | 'reload' | 'back' | 'forward', url?: string): string {
  if (action === 'navigate') return `(() => { const target = ${valueLiteral(url)}; setTimeout(() => { window.__dshGuestLocation.href = target }, 0); return null })()`
  if (action === 'reload') return '(() => { setTimeout(() => location.reload(), 0); return null })()'
  if (action === 'back') return '(() => { setTimeout(() => history.back(), 0); return null })()'
  return '(() => { setTimeout(() => history.forward(), 0); return null })()'
}
