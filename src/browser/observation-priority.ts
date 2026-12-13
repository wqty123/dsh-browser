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
function __dshObsClipStep(node, box) {
  // Intersect the box with one ancestor's clip rectangles, per axis. Computed overflow
  // values already reflect the visible-to-auto upgrade, so a genuinely visible axis
  // (only possible beside 'clip') must not clip. The padding box is what clips, but the
  // border width is small enough that the border box only overestimates by a few px.
  const style = getComputedStyle(node)
  const ox = style.overflowX
  const oy = style.overflowY
  if (ox === 'visible' && oy === 'visible') return
  const clip = node.getBoundingClientRect()
  if (ox !== 'visible') {
    if (box[0] < clip.x) box[0] = clip.x
    if (box[2] > clip.x + clip.width) box[2] = clip.x + clip.width
  }
  if (oy !== 'visible') {
    if (box[1] < clip.y) box[1] = clip.y
    if (box[3] > clip.y + clip.height) box[3] = clip.y + clip.height
  }
}
function __dshObsClipChain(el, box, depth) {
  // Overflow clipping propagates along the containing-block chain, not the DOM chain:
  // an ancestor clips a positioned control only when the control's containing block is
  // that ancestor or one of its descendants. So ancestors below the containing block
  // are skipped, and once the chain passes through a positioned ancestor the clipping
  // above it is decided by that ancestor's own chain — a control inside a fixed panel
  // escapes an outer overflow wrapper exactly like the panel itself does.
  if (!el || depth > 100) return
  const pos = getComputedStyle(el).position
  const positioned = pos === 'absolute' || pos === 'fixed'
  let node = el.parentElement
  if (!node) {
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null
    node = root && root.nodeType === 11 ? root.host : null
  }
  for (let step = 0; node && step < 100; step += 1) {
    const tag = node.tagName
    if (tag !== 'BODY' && tag !== 'HTML') {
      // The root scroller is the viewport: overflow on body/html propagates there
      // instead of clipping at the body box, and the viewport intersection test
      // already covers it.
      const style = getComputedStyle(node)
      // display:contents generates no box at all, so it neither clips nor anchors a
      // containing block. Non-replaced inline boxes cannot clip and transforms do not
      // apply to them — but a positioned inline element still anchors absolutely
      // positioned descendants, so only the transform path skips it. SVG elements are
      // transformable and clip at their viewport, so they participate fully.
      const display = style.display
      const tag = node.tagName
      // Replaced and form-control elements generate atomic boxes that clip and carry
      // transforms even at display:inline — fieldset included, however it is styled.
      const atomic = tag === 'svg' || tag === 'FIELDSET' || tag === 'BUTTON' || tag === 'INPUT'
        || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'IMG' || tag === 'VIDEO' || tag === 'AUDIO'
        || tag === 'CANVAS' || tag === 'IFRAME' || tag === 'OBJECT' || tag === 'EMBED'
        || tag === 'METER' || tag === 'PROGRESS'
      const boxless = display === 'contents' || (display === 'inline' && !atomic)
      if (display === 'contents') {
        let past = node.parentElement
        if (!past) {
          const pastRoot = typeof node.getRootNode === 'function' ? node.getRootNode() : null
          past = pastRoot && pastRoot.nodeType === 11 ? pastRoot.host : null
        }
        node = past
        continue
      }
      if (positioned) {
        const willChange = (style.willChange || 'auto').split(',')
        const promises = !boxless && willChange.some(entry => {
          const property = entry.trim()
          return property === 'transform' || property === 'filter' || property === 'perspective'
            || property === 'backdrop-filter' || property === '-webkit-transform' || property === '-webkit-filter'
            || property === '-webkit-perspective' || property === '-webkit-backdrop-filter'
        })
        const visual = boxless ? false
          : style.transform !== 'none' || style.filter !== 'none' || style.perspective !== 'none'
            || style.backdropFilter !== 'none'
        const establishes = (pos === 'absolute' && style.position !== 'static')
          || visual || promises
        if (establishes) {
          // The containing block itself still clips — unless it is a non-replaced inline
          // box, whose overflow Chromium ignores — and whatever clips it clips the
          // control too, which is the block's own chain problem, not this one's.
          if (!boxless) __dshObsClipStep(node, box)
          __dshObsClipChain(node, box, depth + step + 1)
          return
        }
      } else {
        if (!boxless) __dshObsClipStep(node, box)
        const nodePos = style.position
        if (nodePos === 'absolute' || nodePos === 'fixed') {
          __dshObsClipChain(node, box, depth + step + 1)
          return
        }
      }
    }
    let parent = node.parentElement
    if (!parent) {
      const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null
      parent = root && root.nodeType === 11 ? root.host : null
    }
    node = parent
  }
}
function __dshObsClip(el, rect) {
  // Intersect an element's box with the clip boxes along its containing-block chain.
  // getBoundingClientRect is layout geometry only: a control inside an overflow-hidden
  // container scrolled out of view keeps a perfectly visible-looking rectangle, so
  // viewport classification and visibility filtering must measure the clipped box.
  const box = [rect.x, rect.y, rect.x + rect.width, rect.y + rect.height]
  __dshObsClipChain(el, box, 0)
  const width = box[2] - box[0]
  const height = box[3] - box[1]
  if (width <= 0 || height <= 0) return { x: box[0], y: box[1], width: 0, height: 0 }
  return { x: box[0], y: box[1], width, height }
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
