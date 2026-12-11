/**
 * Page-side element-target resolution shared by direct semantic operations and the page probe.
 *
 * There is one authority for what `{by, value, index}` means: CSS and XPath keep their ordinary
 * ordered-match semantics; text means visible text or an accessible label, exact before
 * contains, deepest first. Ambiguous visible text is not guessed unless the caller explicitly
 * supplies `index` — silently choosing the first pricing card or navigation item is the failure
 * this contract exists to prevent.
 *
 * The source is a string because it executes inside the page. It expects `DEEP_DOM_SOURCE` to
 * have been evaluated in the same function scope, so `__dshRoots()` is available.
 * @module dsh-browser/browser/target-resolution
 */

export const TARGET_RESOLUTION_SOURCE = `
const __dshTargetNorm = value => String(value == null ? '' : value).replace(/\\s+/g, ' ').trim().toLowerCase()
const __dshTargetVisible = el => {
  if (!el || typeof el.getBoundingClientRect !== 'function') return false
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0 && rect.height <= 0 && el.getClientRects().length === 0) return false
  try {
    const win = el.ownerDocument && el.ownerDocument.defaultView
    const style = win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle(el) : null
    return !style || (style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) !== 0)
  } catch (error) { return true }
}
const __dshTargetCompositeRoles = new Set(['button', 'link', 'checkbox', 'radio', 'combobox', 'listbox', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'searchbox', 'slider', 'spinbutton', 'switch', 'tab', 'textbox', 'treeitem'])
const __dshTargetOwnText = el => {
  const parts = []
  for (const node of el.childNodes || []) if (node.nodeType === 3) parts.push(node.textContent || '')
  return parts.join(' ')
}
const __dshTargetLabelText = el => {
  const aria = el.getAttribute && el.getAttribute('aria-label')
  if (aria && aria.trim() !== '') return aria
  const labelledby = el.getAttribute && el.getAttribute('aria-labelledby')
  if (labelledby) {
    const parts = []
    for (const id of labelledby.split(/\\s+/)) {
      const ref = el.ownerDocument && typeof el.ownerDocument.getElementById === 'function' ? el.ownerDocument.getElementById(id) : null
      if (ref) parts.push(ref.textContent || '')
    }
    if (parts.join('').trim() !== '') return parts.join(' ')
  }
  if (el.getAttribute && el.getAttribute('alt')) return el.getAttribute('alt')
  if (el.getAttribute && el.getAttribute('title')) return el.getAttribute('title')
  if (typeof el.placeholder === 'string' && el.placeholder !== '') return el.placeholder
  const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : ''
  if (tag === 'input' && ['button', 'submit', 'reset'].includes(String(el.type || '').toLowerCase())) return el.value || ''
  return ''
}
const __dshTargetVisibleText = el => {
  const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : ''
  const role = el.getAttribute && el.getAttribute('role')
  const interactive = ['a', 'button', 'input', 'label', 'option', 'select', 'summary', 'textarea'].includes(tag)
    || (typeof role === 'string' && __dshTargetCompositeRoles.has(role))
    || (typeof el.tabIndex === 'number' && el.tabIndex >= 0)
  if (interactive) {
    // Button-like inputs display their value even though they have no descendant text.
    if (tag === 'input' && ['button', 'submit', 'reset'].includes(String(el.type || '').toLowerCase())) return el.value || ''
    // Descendant text is part of a control's visible label ("Click <span>now</span>" is
    // "Click now"). innerText is the browser's rendered-text projection: textContent would
    // include display:none descendants and let hidden copy impersonate another control.
    return typeof el.innerText === 'string' ? el.innerText : (el.textContent || '')
  }
  // Generic spans/divs contribute only their direct text. Their interactive ancestor (when one
  // exists) already carries the composed visible label, and the deepest text node is the right
  // coordinate target for a plain fragment.
  return __dshTargetOwnText(el)
}
const __dshTargetText = el => {
  const visible = __dshTargetVisibleText(el)
  return visible.trim() !== '' ? visible : __dshTargetLabelText(el)
}
// A positional CSS path for one element, in the same shape the snapshot/a11y selector evidence
// uses: tag chain with :nth-of-type disambiguation, anchored at the shadow host when inside one.
const __dshSelectorFor = el => {
  const parts = []
  for (let node = el; node && node.nodeType === 1 && node.tagName !== 'HTML'; node = node.parentElement) {
    let part = String(node.tagName).toLowerCase()
    if (node === el && node.name) part += '[name=' + JSON.stringify(node.name) + ']'
    const parent = node.parentElement || (node.parentNode && node.parentNode.nodeType === 11 ? node.parentNode : null)
    if (parent) {
      const same = Array.from(parent.children).filter(child => child.tagName === node.tagName)
      if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')'
    }
    parts.unshift(part)
  }
  if (parts.length === 0) return ''
  const anchor = el.getRootNode && el.getRootNode().nodeType === 11 ? ':host>' : ':scope>'
  return anchor + parts.join('>')
}
const __dshTargetParent = node => {
  if (node.parentElement) return node.parentElement
  if (node.parentNode && node.parentNode.host) return node.parentNode.host
  return null
}
const __dshTargetDepth = el => {
  let depth = 0
  for (let node = el; node; node = __dshTargetParent(node)) depth += 1
  return depth
}
const __dshTargetDescribe = el => {
  const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : 'element'
  const id = el.id ? '#' + el.id : ''
  const text = __dshTargetNorm(__dshTargetText(el)).slice(0, 70)
  const contexts = []
  for (let parent = __dshTargetParent(el), depth = 0; parent && depth < 8 && contexts.length < 2; parent = __dshTargetParent(parent), depth += 1) {
    const label = parent.id ? '#' + parent.id : (parent.getAttribute && parent.getAttribute('aria-label')) || ''
    const heading = parent.querySelector ? parent.querySelector('h1,h2,h3,[role="heading"]') : null
    const headingText = heading ? __dshTargetNorm(heading.textContent || '').slice(0, 50) : ''
    const parts = []
    if (label) parts.push(label)
    if (headingText) parts.push('heading "' + headingText + '"')
    const contextText = parts.join(' ')
    // Ambiguity errors are a user interface, not a debug dump. Include both the immediate
    // control group and the next enclosing product/card heading when they differ; otherwise
    // two pricing cards can both be described only as "Billing period".
    if (contextText !== '' && !contexts.includes(contextText)) contexts.push(contextText)
  }
  const context = contexts.length > 0 ? ' in ' + contexts.join(' within ') : ''
  return tag + id + (text ? ' "' + text + '"' : '') + context
}
const __dshTargetCandidates = spec => {
  const by = typeof spec.by === 'string' ? spec.by : 'css'
  const value = String(spec.value ?? '')
  const matchIndex = typeof spec.index === 'number' ? spec.index : 0
  if (spec.index !== undefined && (!Number.isInteger(matchIndex) || matchIndex < 0)) {
    throw new Error('target.index must be a non-negative integer, got ' + JSON.stringify(spec.index))
  }
  const allRoots = __dshRoots()
  const roots = typeof spec.rootIndex === 'number' && Number.isInteger(spec.rootIndex) && spec.rootIndex >= 0
    ? allRoots.slice(spec.rootIndex, spec.rootIndex + 1)
    : allRoots
  let els = []
  if (by === 'css') {
    try { document.querySelectorAll(value) }
    catch (error) { throw new Error('invalid CSS selector ' + JSON.stringify(value) + ' (' + String((error && error.message) || error) + ')') }
    for (const root of roots) els.push(...root.querySelectorAll(value))
  } else if (by === 'xpath') {
    try {
      for (const root of roots) {
        const doc = root.nodeType === 9 ? root : (root.ownerDocument || document)
        // XPath cannot evaluate against a DocumentFragment context node. Open shadow roots are
        // still reached by the traversal, but their expressions run from the owning document;
        // duplicates from overlapping roots are removed after collection.
        const contextNode = root.nodeType === 1 ? root : doc
        const snap = doc.evaluate(value, contextNode, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null)
        for (let i = 0; i < snap.snapshotLength; i += 1) {
          const node = snap.snapshotItem(i)
          if (node && node.nodeType === 1) els.push(node)
        }
      }
    } catch (error) { throw new Error('invalid XPath ' + JSON.stringify(value) + ' (' + String((error && error.message) || error) + ')') }
  } else {
    const wanted = __dshTargetNorm(value)
    const entries = []
    for (const root of roots) {
      for (const el of root.querySelectorAll('*')) {
        if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(el.tagName)) continue
        const visibleText = __dshTargetNorm(__dshTargetVisibleText(el))
        if (visibleText !== '') entries.push({ el, text: visibleText, channel: 'visible' })
        const labelText = __dshTargetNorm(__dshTargetLabelText(el))
        if (labelText !== '') entries.push({ el, text: labelText, channel: 'label' })
      }
    }
    // Text filtering happens before the additional visibility check: only plausible labels pay
    // for getBoundingClientRect/computedStyle. innerText is still the visible-text authority;
    // textContent is cheaper but false because it includes hidden descendants. Visible text wins
    // over aria metadata at the same
    // exact/contains level: a user typing the label they see must not be redirected to a
    // different control merely because that control has a broader aria-label.
    const pick = (channel, exact) => entries.filter(entry => entry.channel === channel
      && (exact ? entry.text === wanted : entry.text.includes(wanted))
      && __dshTargetVisible(entry.el))
    const exactVisible = pick('visible', true)
    const exactPool = exactVisible.length > 0 ? exactVisible : pick('label', true)
    const containsVisible = exactPool.length > 0 ? [] : pick('visible', false)
    const pool = exactPool.length > 0
      ? exactPool
      : (containsVisible.length > 0 ? containsVisible : pick('label', false))
    const sorted = pool.sort((a, b) => __dshTargetDepth(b.el) - __dshTargetDepth(a.el))
    els = []
    for (const entry of sorted) {
      const el = entry.el
      // A button and the span carrying its label are one logical target, not two choices.
      // Keep the deepest element for clicking, but collapse ancestors when counting ambiguity.
      if (!els.some(chosen => el.contains(chosen))) els.push(el)
    }
  }
  const unique = []
  const emitted = new Set()
  for (const el of els) {
    if (!emitted.has(el)) {
      emitted.add(el)
      unique.push(el)
    }
  }
  return unique
}
const __dshResolveTarget = spec => {
  const els = __dshTargetCandidates(spec)
  if (els.length === 0) return null
  const hasIndex = typeof spec.index === 'number'
  if (hasIndex) return els[spec.index] ?? null
  const by = typeof spec.by === 'string' ? spec.by : 'css'
  if (by === 'text' && els.length > 1) {
    const shown = els.slice(0, 3).map((el, index) => index + '=' + __dshTargetDescribe(el)).join('; ')
    throw new Error('ambiguous text target ' + JSON.stringify(spec.value) + ': ' + els.length + ' visible matches (' + shown + (els.length > 3 ? '; …' : '') + '). Pass target.index explicitly or narrow the target with CSS instead of letting the browser guess.')
  }
  return els[0] ?? null
}
`
