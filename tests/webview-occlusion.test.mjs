// The modal-over-guest regression: a <webview> paints above the host DOM, so a
// dialog covering the sidebar area can never sit on top of it. The presentation
// watches the host for overlay/resize changes and hides the guest while any
// sampled point of its box is covered. This pins the decision and the sample
// grid.
import { test } from 'node:test'
import assert from 'node:assert/strict'

const { webviewOccluded, occlusionSamplePoints } = await import('../src/client/electron/webview-occlusion.ts')

const RECT = { width: 400, height: 600 }

function element(children = []) {
  const el = {
    children,
    contains(other) {
      return children.includes(other) || children.some(child => child.contains(other))
    },
  }
  for (const child of children) child.parent = el
  return el
}

test('the guest itself, its contents and its ancestors never count as occlusion', () => {
  const child = element()
  const guest = element([child])
  const container = element([guest])
  assert.equal(webviewOccluded(guest, [guest, guest, guest], RECT), false)
  assert.equal(webviewOccluded(guest, [child, guest], RECT), false)
  // While hidden, an uncovered sample returns the container; that restores it.
  assert.equal(webviewOccluded(guest, [container, container], RECT), false)
})

test('a modal covering the whole guest occludes it', () => {
  const guest = element()
  const modal = element()
  assert.equal(webviewOccluded(guest, [modal, modal, modal], RECT), true)
})

test('a cover over part of the guest occludes it (partial cover)', () => {
  const guest = element()
  const container = element([guest])
  const dropdown = element()
  // Only one sampled point is covered — e.g. a dropdown over one edge.
  assert.equal(webviewOccluded(guest, [container, container, dropdown, container], RECT), true)
  assert.equal(webviewOccluded(guest, [dropdown, container, container], RECT), true)
})

test('a still-hidden guest keeps reporting the cover, not an ancestor', () => {
  const guest = element()
  const menu = element()
  // While hidden hit testing skips the guest; a remaining cover still wins.
  assert.equal(webviewOccluded(guest, [menu], RECT), true)
})

test('baseline host elements are ignored while later covers still occlude', () => {
  const guest = element()
  const hostOverlay = element()
  const modal = element()
  const baseline = new Set([hostOverlay])
  const ignore = top => baseline.has(top)
  assert.equal(webviewOccluded(guest, [hostOverlay, hostOverlay, hostOverlay], RECT, ignore), false)
  assert.equal(webviewOccluded(guest, [hostOverlay, modal, hostOverlay], RECT, ignore), true)
  assert.equal(webviewOccluded(guest, [hostOverlay, hostOverlay, hostOverlay], RECT), true)
})

test('a zero-size guest counts as occluded (collapsed sidebar)', () => {
  const guest = element()
  assert.equal(webviewOccluded(guest, [], { width: 0, height: 0 }), true)
  assert.equal(webviewOccluded(guest, [], { width: 0, height: 600 }), true)
})

test('the sample grid covers edges and center, inset from the border', () => {
  const rect = { left: 100, top: 50, width: 400, height: 600 }
  const points = occlusionSamplePoints(rect)
  assert.equal(points.length, 9)
  for (const [x, y] of points) {
    assert.ok(x > rect.left && x < rect.left + rect.width)
    assert.ok(y > rect.top && y < rect.top + rect.height)
  }
  const xs = new Set(points.map(([x]) => x))
  const ys = new Set(points.map(([, y]) => y))
  assert.equal(xs.size, 3)
  assert.equal(ys.size, 3)
})

test('a narrow guest clamps the inset instead of sampling outside', () => {
  const rect = { left: 0, top: 0, width: 16, height: 16 }
  for (const [x, y] of occlusionSamplePoints(rect)) {
    assert.ok(x > rect.left && x < rect.left + rect.width)
    assert.ok(y > rect.top && y < rect.top + rect.height)
  }
})
