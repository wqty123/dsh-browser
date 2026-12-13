/**
 * Page-side viewport-priority helpers shared by the snapshot and a11y collectors.
 *
 * Real pages front-load `<header>`/`<nav>` chrome in DOM order, so a naive
 * first-N cutoff never reaches the controls the user is actually looking at
 * after a scroll. The helpers below classify candidates by viewport intersection
 * and landmark ancestry, fill the observation budget from priority buckets
 * (in-viewport main content first, in-viewport chrome capped, then near-viewport
 * and off-screen content), and summarize what was omitted by landmark region.
 *
 * Inject {@link OBSERVATION_PRIORITY_SOURCE} into a page script, then use
 * `__dshObsClimb(el)`, `__dshObsViewport(rect, vw, vh)`,
 * `__dshObsSelect(candidates, budget, viewportOnly)` and
 * `__dshObsOmitted(omitted)`. No backticks or template interpolations may appear
 * in the source string: it is embedded inside other template literals.
 * @module dsh-browser/browser/observation-priority
 */

export const OBSERVATION_PRIORITY_SOURCE = `
function __dshObsClimb(el) {
  let landmark = null
  let inMainDialog = false
  let node = el
  for (let depth = 0; node && depth < 200; depth += 1) {
    const tag = node.tagName ? String(node.tagName).toLowerCase() : ''
    const role = node.getAttribute ? String(node.getAttribute('role') || '') : ''
    const isDialog = tag === 'dialog' || role === 'dialog'
    const isMain = tag === 'main' || role === 'main'
    if (isDialog || isMain) inMainDialog = true
    if (landmark === null) {
      if (isDialog) landmark = 'dialog'
      else if (isMain) landmark = 'main'
      else if (tag === 'nav' || role === 'navigation') landmark = 'nav'
      else if (tag === 'header' || role === 'banner') landmark = 'header'
      else if (tag === 'footer' || role === 'contentinfo') landmark = 'footer'
      else if (tag === 'aside' || role === 'complementary') landmark = 'aside'
    }
    let parent = node.parentElement
    if (!parent) {
      const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null
      parent = root && root.nodeType === 11 ? root.host : null
    }
    if (!parent) {
      const doc = node.ownerDocument
      parent = doc && doc.defaultView && doc.defaultView.frameElement ? doc.defaultView.frameElement : null
    }
    node = parent
  }
  const chrome = landmark !== null && landmark !== 'main' && landmark !== 'dialog' && !inMainDialog
  return { landmark: landmark || 'other', chrome }
}
function __dshObsViewport(a, vw, vh) {
  const inView = a.w > 0 && a.h > 0 && a.x < vw && a.x + a.w > 0 && a.y < vh && a.y + a.h > 0
  const near = inView || (a.y < vh * 2 && a.y + a.h > -vh)
  const position = a.y + a.h <= 0 ? 'above fold' : a.y >= vh ? 'below fold' : 'in viewport'
  return { inView, near, position }
}
function __dshObsSelect(candidates, budget, viewportOnly) {
  const eligible = viewportOnly ? candidates.filter(c => c.inView) : candidates.slice()
  const p0 = []
  const p1 = []
  const p2 = []
  const p3c = []
  const p3x = []
  for (const c of eligible) {
    if (c.inView && !c.chrome) p0.push(c)
    else if (c.inView) p1.push(c)
    else if (c.near && !c.chrome) p2.push(c)
    else if (!c.chrome) p3c.push(c)
    else p3x.push(c)
  }
  const p1cap = Math.max(10, Math.floor(budget * 0.25))
  const selected = []
  const used = new Set()
  const add = (arr, max) => {
    let added = 0
    for (const c of arr) {
      if (selected.length >= budget || added >= max) break
      if (used.has(c)) continue
      used.add(c)
      selected.push(c)
      added += 1
    }
  }
  add(p0, budget)
  add(p1, p1cap)
  add(p2, budget)
  add(p3c, budget)
  add(p3x, budget)
  add(p1, budget)
  selected.sort((a, b) => a.scanIndex - b.scanIndex)
  const selectedSet = new Set(selected)
  const omitted = eligible.filter(c => !selectedSet.has(c))
  return { selected, omitted, eligibleCount: eligible.length }
}
function __dshObsOmitted(omitted) {
  const counts = new Map()
  for (const c of omitted) {
    const key = c.landmark + '|' + c.position
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  const order = ['dialog', 'nav', 'header', 'main', 'aside', 'footer', 'other']
  const out = []
  for (const entry of counts) {
    const parts = entry[0].split('|')
    out.push({ region: parts[0], count: entry[1], position: parts[1] })
  }
  out.sort((a, b) => order.indexOf(a.region) - order.indexOf(b.region))
  return out
}
`

/**
 * Candidate-scan guardrails for large DOMs: stop collecting once either the
 * candidate count or the elapsed scan budget is exhausted, and report the
 * observation as truncated rather than timing out into quarantine.
 */
export const OBSERVATION_SCAN_MAX_CANDIDATES = 3_000
export const OBSERVATION_SCAN_BUDGET_MS = 1_200
