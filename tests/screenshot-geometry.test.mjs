// Issue #140: a screenshot whose native capture describes another surface must not reach the caller.
// Issue #146: CDP's real viewport keys are `clientWidth`/`clientHeight`; missing them makes a
// viewport capture scale itself by the document height and become a narrow strip.
//
// Measured on a real machine: the page reported a 1254×707 layout viewport, while the native capture
// answered 231×960 — same document (a magenta background set through `execute` was in the image), but
// laid out at a different size. The capture describes the VIEW, and that view is not always the
// page's own surface. The aspect ratio is the DPR-independent test, so a mismatch falls back to a CDP
// clip of the layout viewport instead of returning a mobile-layout picture.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { DEFAULT_SETTINGS } from '../lib/host/settings-store.js'
import { executionAuthorityForSettings } from '../lib/compat/execution-authority.js'

const VIEWPORT = {
  cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1254, clientHeight: 707 },
  cssContentSize: { width: 1254, height: 1500 },
}

function answers(view, sent) {
  view.sendCommand = async (method, params, options) => {
    sent.push({ method, params, options })
    if (method === 'Runtime.evaluate') {
      const expression = params?.expression ?? ''
      if (expression.includes('timeOrigin')) return { result: { value: '1|complete' } }
      if (expression.includes('document.title')) return { result: { value: 'about:blank\u0000Example' } }
      return { result: { value: { ok: true } } }
    }
    if (method === 'Page.getLayoutMetrics') return view.metrics
    if (method === 'Page.captureScreenshot') return { data: Buffer.from('cdp').toString('base64') }
    return {}
  }
}

function hostOf(view, sent) {
  return {
    sent,
    createView() { return view },
    destroyView() {},
    groupView() {},
    onUserAction() {},
    showView() {},
    async presentView() {},
  }
}

/** A self-hosted view: it has `capture` (the native path) and answers CDP commands. */
function makeHost(nativeSize) {
  const sent = []
  const view = {
    id: 'view1',
    metrics: VIEWPORT,
    async capture() {
      return { base64: Buffer.from('native').toString('base64'), mime: 'image/png', width: nativeSize.width, height: nativeSize.height }
    },
  }
  answers(view, sent)
  return hostOf(view, sent)
}

/** An installed-browser view: no native capture, so the screenshot must use CDP. */
function makeCdpHost(metrics) {
  const sent = []
  const view = { id: 'view1', metrics }
  answers(view, sent)
  return hostOf(view, sent)
}

test('a native capture that disagrees with the page viewport is replaced by a CDP viewport clip', async () => {
  const host = makeHost({ width: 231, height: 960 })
  const provider = new ElectronBrowserProvider(host, { execution: executionAuthorityForSettings(() => DEFAULT_SETTINGS) })
  const session = await provider.open()
  host.sent.length = 0
  await provider.screenshot(session)
  const shot = host.sent.find(entry => entry.method === 'Page.captureScreenshot')
  assert.ok(shot !== undefined, 'the mismatched native image is not returned; the page is re-captured')
  assert.deepEqual(shot.params.clip, { x: 0, y: 0, width: 1254, height: 707, scale: 1 })
})

test('a native capture that matches the page viewport is kept', async () => {
  const host = makeHost({ width: 1254, height: 707 })
  const provider = new ElectronBrowserProvider(host, { execution: executionAuthorityForSettings(() => DEFAULT_SETTINGS) })
  const session = await provider.open()
  host.sent.length = 0
  const shot = await provider.screenshot(session)
  assert.equal(host.sent.some(entry => entry.method === 'Page.captureScreenshot'), false, 'no second capture for a right one')
  assert.equal(typeof shot.dataUrl, 'string')
})

test('a capture with a different device scale factor but the same shape is kept', async () => {
  const host = makeHost({ width: 2508, height: 1414 })
  const provider = new ElectronBrowserProvider(host, { execution: executionAuthorityForSettings(() => DEFAULT_SETTINGS) })
  const session = await provider.open()
  host.sent.length = 0
  await provider.screenshot(session)
  assert.equal(host.sent.some(entry => entry.method === 'Page.captureScreenshot'), false, 'aspect ratio is the test, not pixel equality')
})

test('a viewport screenshot is scaled by the viewport, never by the document size', async () => {
  const host = makeCdpHost({
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1029, clientHeight: 769 },
    cssContentSize: { width: 4096, height: 5145 },
  })
  const provider = new ElectronBrowserProvider(host, { execution: executionAuthorityForSettings(() => DEFAULT_SETTINGS) })
  const session = await provider.open()
  host.sent.length = 0
  const shot = await provider.screenshot(session, { maxWidth: 1280, maxHeight: 960 })
  const capture = host.sent.find(entry => entry.method === 'Page.captureScreenshot')
  assert.deepEqual(capture.params.clip, { x: 0, y: 0, width: 1029, height: 769, scale: 1 })
  assert.deepEqual({ width: shot.width, height: shot.height }, { width: 1029, height: 769 })
})

test('a high-DPI viewport is downscaled to the bitmap caps', async () => {
  const host = makeCdpHost({
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1029, clientHeight: 769 },
    layoutViewport: { pageX: 0, pageY: 0, clientWidth: 2058, clientHeight: 1538 },
    cssContentSize: { width: 1029, height: 5145 },
    contentSize: { width: 2058, height: 10290 },
  })
  const provider = new ElectronBrowserProvider(host, { execution: executionAuthorityForSettings(() => DEFAULT_SETTINGS) })
  const session = await provider.open()
  host.sent.length = 0
  const shot = await provider.screenshot(session, { maxWidth: 1280, maxHeight: 960 })
  const capture = host.sent.find(entry => entry.method === 'Page.captureScreenshot')
  assert.deepEqual(capture.params.clip, { x: 0, y: 0, width: 1029, height: 769, scale: 1280 / 2058 })
  assert.deepEqual({ width: shot.width, height: shot.height }, { width: 1280, height: 957 })
})

test('a capped screenshot reports the CSS viewport that its bitmap pixels must be mapped back to', async () => {
  const host = makeCdpHost({
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 980, clientHeight: 1119 },
    layoutViewport: { pageX: 0, pageY: 0, clientWidth: 1225, clientHeight: 1398.75 },
    cssContentSize: { width: 980, height: 4000 },
    contentSize: { width: 1225, height: 5000 },
  })
  const provider = new ElectronBrowserProvider(host, { execution: executionAuthorityForSettings(() => DEFAULT_SETTINGS) })
  const session = await provider.open()
  host.sent.length = 0
  const shot = await provider.screenshot(session, { maxWidth: 1280, maxHeight: 960 })
  assert.deepEqual({ width: shot.width, height: shot.height }, { width: 841, height: 960 })
  assert.equal(shot.viewportWidth, 980)
  assert.equal(shot.viewportHeight, 1119)
  assert.ok(Math.abs(980 / shot.width - 1.1653) < 0.0001)
})

test('browser zoom converts the viewport clip to DIPs before applying bitmap caps', async () => {
  const host = makeCdpHost({
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1000, clientHeight: 500 },
    layoutViewport: { pageX: 0, pageY: 0, clientWidth: 1000, clientHeight: 500 },
    cssVisualViewport: { clientWidth: 1000, clientHeight: 500, zoom: 0.5 },
    cssContentSize: { width: 1000, height: 5000 },
    contentSize: { width: 1000, height: 5000 },
  })
  const provider = new ElectronBrowserProvider(host, { execution: executionAuthorityForSettings(() => DEFAULT_SETTINGS) })
  const session = await provider.open()
  host.sent.length = 0
  const shot = await provider.screenshot(session, { maxWidth: 500, maxHeight: 960 })
  const capture = host.sent.find(entry => entry.method === 'Page.captureScreenshot')
  assert.deepEqual(capture.params.clip, { x: 0, y: 0, width: 500, height: 250, scale: 0.5 })
  assert.deepEqual({ width: shot.width, height: shot.height }, { width: 500, height: 250 })
})

test('a region clip is converted from document CSS pixels to capture DIPs', async () => {
  const host = makeCdpHost({
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1000, clientHeight: 500 },
    layoutViewport: { pageX: 0, pageY: 0, clientWidth: 1000, clientHeight: 500 },
    cssVisualViewport: { clientWidth: 1000, clientHeight: 500, zoom: 0.5 },
    cssContentSize: { width: 1000, height: 5000 },
  })
  const provider = new ElectronBrowserProvider(host, { execution: executionAuthorityForSettings(() => DEFAULT_SETTINGS) })
  const session = await provider.open()
  host.sent.length = 0
  await provider.screenshot(session, { clip: { x: 10, y: 20, width: 100, height: 200 } })
  const capture = host.sent.find(entry => entry.method === 'Page.captureScreenshot')
  assert.deepEqual(capture.params.clip, { x: 5, y: 10, width: 50, height: 100, scale: 1 })
})

test('cancelling a region screenshot during its metrics lookup prevents the capture', async () => {
  const host = makeCdpHost({})
  const view = host.createView()
  let releaseMetrics
  view.sendCommand = async (method, params, options) => {
    host.sent.push({ method, params, options })
    if (method === 'Runtime.evaluate') return { result: { value: { ok: true } } }
    if (method === 'Page.getLayoutMetrics') return await new Promise(resolve => { releaseMetrics = resolve })
    if (method === 'Page.captureScreenshot') return { data: Buffer.from('cdp').toString('base64') }
    return {}
  }
  const provider = new ElectronBrowserProvider(host, { execution: executionAuthorityForSettings(() => DEFAULT_SETTINGS) })
  const session = await provider.open()
  host.sent.length = 0
  const controller = new AbortController()
  const shot = provider.screenshot(session, { clip: { x: 10, y: 20, width: 100, height: 200 } }, controller.signal)
  await new Promise(resolve => setImmediate(resolve))
  controller.abort(new Error('turn stopped'))
  await assert.rejects(shot, /turn stopped/)
  releaseMetrics?.({ cssVisualViewport: { zoom: 1 } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.sent.some(entry => entry.method === 'Page.captureScreenshot'), false)
})

test('a viewport width cap still downscales a wide viewport', async () => {
  const host = makeCdpHost({
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1500, clientHeight: 1000 },
    cssContentSize: { width: 1500, height: 5145 },
  })
  const provider = new ElectronBrowserProvider(host, { execution: executionAuthorityForSettings(() => DEFAULT_SETTINGS) })
  const session = await provider.open()
  host.sent.length = 0
  const shot = await provider.screenshot(session, { maxWidth: 1024, maxHeight: 960 })
  const capture = host.sent.find(entry => entry.method === 'Page.captureScreenshot')
  assert.equal(capture.params.clip.width, 1500)
  assert.equal(capture.params.clip.height, 1000)
  assert.equal(capture.params.clip.scale, 1024 / 1500)
  assert.deepEqual({ width: shot.width, height: shot.height }, { width: 1024, height: 683 })
})

test('a full-page screenshot still scales by the whole document', async () => {
  const host = makeCdpHost({
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1029, clientHeight: 769 },
    cssContentSize: { width: 4096, height: 5145 },
  })
  const provider = new ElectronBrowserProvider(host, { execution: executionAuthorityForSettings(() => DEFAULT_SETTINGS) })
  const session = await provider.open()
  host.sent.length = 0
  await provider.screenshot(session, { fullPage: true, maxWidth: 1280, maxHeight: 960 })
  const capture = host.sent.find(entry => entry.method === 'Page.captureScreenshot')
  assert.equal(capture.params.clip.width, 4096)
  assert.equal(capture.params.clip.height, 5145)
  assert.equal(capture.params.captureBeyondViewport, true, 'scaling must not turn off whole-document rendering')
  assert.ok(capture.params.clip.scale < 1, 'the document is downscaled to fit the requested image bounds')
})
