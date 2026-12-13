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
 * `__dshObsClip(el, rect)`,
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
function __dshObsClip(el, rect) {
  // Intersect an element's box with the clip boxes of its scroll/clipping ancestors.
  // getBoundingClientRect is layout geometry only: a control inside an overflow-hidden
  // container scrolled out of view keeps a perfectly visible-looking rectangle, so
  // viewport classification and visibility filtering must measure the clipped box.
  // Clipping follows the containing-block chain, not the raw ancestor chain. An
  // overflow ancestor clips a positioned control only when the control's containing
  // block is that ancestor or one of its descendants: ancestors below the containing
  // block do not clip (the control renders outside them), the containing block itself
  // does, and scroll containers above it still do because the whole containing block
  // moves inside them. A fixed control's containing block is the viewport unless an
  // ancestor establishes one through transform/filter/perspective (or will-change
  // promising one of them), in which case the same chain rule applies.
  const elPosition = getComputedStyle(el).position
  let belowBlock = elPosition === 'absolute' || elPosition === 'fixed'
  let x1 = rect.x
  let y1 = rect.y
  let x2 = rect.x + rect.width
  let y2 = rect.y + rect.height
  let node = el.parentElement
  if (!node) {
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null
    node = root && root.nodeType === 11 ? root.host : null
  }
  for (let depth = 0; node && depth < 100; depth += 1) {
    const style = getComputedStyle(node)
    if (belowBlock) {
      const establishes = elPosition === 'fixed'
        ? style.transform !== 'none' || style.filter !== 'none' || style.perspective !== 'none'
          || /transform|filter|perspective/.test(style.willChange || '')
        : style.position !== 'static'
      if (establishes) {
        // The containing block itself still clips; only ancestors below it are skipped.
        belowBlock = false
      } else {
        let skip = node.parentElement
        if (!skip) {
          const skipRoot = typeof node.getRootNode === 'function' ? node.getRootNode() : null
          skip = skipRoot && skipRoot.nodeType === 11 ? skipRoot.host : null
        }
        node = skip
        continue
      }
    }
    {
      const ox = style.overflowX
      const oy = style.overflowY
      if (ox !== 'visible' || oy !== 'visible') {
        const clip = node.getBoundingClientRect()
        // Overflow clipping applies inside the padding box; the border width is small
        // enough that using the border box here only overestimates the clip by a few px.
        // The axes are independent: computed values already reflect the visible-to-auto
        // upgrade, so a genuinely visible axis (only possible beside 'clip') must not clip.
        if (ox !== 'visible') {
          if (x1 < clip.x) x1 = clip.x
          if (x2 > clip.x + clip.width) x2 = clip.x + clip.width
        }
        if (oy !== 'visible') {
          if (y1 < clip.y) y1 = clip.y
          if (y2 > clip.y + clip.height) y2 = clip.y + clip.height
        }
        if (x2 - x1 <= 0 || y2 - y1 <= 0) return { x: x1, y: y1, width: 0, height: 0 }
      }
    }
    let parent = node.parentElement
    if (!parent) {
      const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null
      parent = root && root.nodeType === 11 ? root.host : null
    }
    node = parent
  }
  return { x: x1, y: y1, width: Math.max(0, x2 - x1), height: Math.max(0, y2 - y1) }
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
