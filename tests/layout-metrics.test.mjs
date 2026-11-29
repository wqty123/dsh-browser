// What the screenshot path reads when it needs the page's size (issues #140 and #146).
//
// CDP's viewport boxes do NOT use the same key spelling as its content box: the content box is
// `width`/`height`, while a layout viewport is `clientWidth`/`clientHeight` beside `pageX`/`pageY`.
// Missing that spelling makes a viewport capture fall back to the document height, so a viewport
// screenshot of a tall page is scaled into a narrow strip (issue #146).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { layoutCssZoom, layoutDeviceScale, layoutSize } from '../src/browser-electron/provider-core.ts'

test('the layout size prefers CSS boxes and takes the viewport height from the layout viewport', () => {
  assert.deepEqual(layoutSize({
    cssContentSize: { width: 1029, height: 3200 },
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1029, clientHeight: 768 },
    contentSize: { width: 1, height: 1 },
    layoutViewport: { pageX: 0, pageY: 0, clientWidth: 1, clientHeight: 1 },
  }), { width: 1029, height: 3200, viewportHeight: 768, viewportWidth: 1029 })
})

test('the device-pixel boxes are never used when the CSS ones are present', () => {
  const size = layoutSize({
    cssContentSize: { width: 1029, height: 3200 },
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1029, clientHeight: 768 },
    contentSize: { width: 2058, height: 6400 },
    layoutViewport: { pageX: 0, pageY: 0, clientWidth: 2058, clientHeight: 1536 },
  })
  assert.equal(size.width, 1029)
  assert.equal(size.viewportHeight, 768)
})

test('a missing viewport falls back to the document height, and a missing document is unknown', () => {
  assert.deepEqual(layoutSize({ cssContentSize: { width: 800, height: 600 } }), { width: 800, height: 600, viewportHeight: 600, viewportWidth: 800 })
  assert.equal(layoutSize({}), undefined)
  assert.equal(layoutSize({ cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } }), undefined, 'width comes from the document, not the viewport')
})

test('the older width/height viewport spelling remains accepted', () => {
  assert.deepEqual(layoutSize({
    cssContentSize: { width: 1029, height: 3200 },
    cssLayoutViewport: { width: 1029, height: 768 },
  }), { width: 1029, height: 3200, viewportHeight: 768, viewportWidth: 1029 })
})

test('the raster scale comes from the device-pixel and CSS viewport pair', () => {
  assert.equal(layoutDeviceScale({
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 620, clientHeight: 405 },
    layoutViewport: { pageX: 0, pageY: 0, clientWidth: 1240, clientHeight: 810 },
  }), 2)
  assert.equal(layoutDeviceScale({ cssLayoutViewport: { clientWidth: 620, clientHeight: 405 } }), 1)
})

test('browser zoom converts CSS pixels to capture DIPs', () => {
  const metrics = {
    cssLayoutViewport: { clientWidth: 1157, clientHeight: 907 },
    layoutViewport: { clientWidth: 2084, clientHeight: 1634 },
    cssVisualViewport: { clientWidth: 1157.77783203125, clientHeight: 907.77783203125, zoom: 0.8999999761581421 },
  }
  assert.equal(layoutCssZoom(metrics), 0.8999999761581421)
  assert.ok(Math.abs(layoutDeviceScale(metrics) - 1.8) < 0.003)
  assert.equal(layoutCssZoom({}), 1)
})
