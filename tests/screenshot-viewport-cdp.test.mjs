// Live-browser contract for issue #146: a viewport screenshot of a tall document keeps the
// viewport's shape. CDP's real layout viewport is reported as clientWidth/clientHeight; reading
// the document height instead scales the viewport into a narrow strip.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { SystemBrowserViewHost } from '../lib/browser-electron/system-browser.js'
import { DEFAULT_SETTINGS } from '../lib/browser-electron/settings-store.js'
import { executionAuthorityForSettings } from '../lib/compat/execution-authority.js'

function pngSize(dataUrl) {
  const data = Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ''), 'base64')
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
}

async function captureTallPage(t, extraArgs) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-shot-geometry-'))
  const profile = join(root, 'profile')
  const host = new SystemBrowserViewHost(
    { kind: 'chrome', path: process.env.DSH_TEST_CHROME },
    profile,
    extraArgs,
    profile,
    undefined,
    'headless',
    undefined,
    undefined,
    { managed: true },
  )
  const provider = new ElectronBrowserProvider(host, { history: { enabled: false }, execution: executionAuthorityForSettings(() => DEFAULT_SETTINGS) })
  t.after(() => {
    provider.dispose()
    host.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end('<html><body style="margin:0;height:40000px;background:lime">tall</body></html>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(done => { server.closeAllConnections?.(); server.close(() => done()) }))

  const session = await provider.open()
  await provider.openUrl(session, {
    url: `http://127.0.0.1:${server.address().port}/tall`,
  })
  const geometry = await provider.execute(session, {
    script: '({ width: document.documentElement.clientWidth, height: window.innerHeight, dpr: window.devicePixelRatio })',
  })
  assert.equal(geometry.ok, true)
  const shot = await provider.screenshot(session, { maxWidth: 1280, maxHeight: 960 })
  return { page: geometry.value, shot, pixels: pngSize(shot.dataUrl) }
}

test('a real CDP viewport screenshot keeps the viewport width on a tall page', {
  skip: !process.env.DSH_TEST_CHROME && 'set DSH_TEST_CHROME to a Chromium executable',
  timeout: 30000,
}, async t => {
  const { page, shot, pixels } = await captureTallPage(t, ['--force-device-scale-factor=1'])
  assert.equal(shot.width, page.width, 'the width is the viewport, not the document-scaled width')
  assert.equal(shot.height, page.height, 'the height is the viewport, not the document height')
  assert.equal(pixels.width, page.width)
  assert.equal(pixels.height, page.height)
  assert.ok(pixels.width > 100, `the capture is not a narrow strip (got ${pixels.width}x${pixels.height})`)
})

test('a real DPR2 CDP screenshot still fits the bitmap caps without becoming narrow', {
  skip: !process.env.DSH_TEST_CHROME && 'set DSH_TEST_CHROME to a Chromium executable',
  timeout: 30000,
}, async t => {
  const { page, shot, pixels } = await captureTallPage(t, ['--force-device-scale-factor=2'])
  assert.equal(page.dpr, 2)
  assert.ok(pixels.width <= 1280, `bitmap width ${pixels.width} exceeds the cap`)
  assert.ok(pixels.height <= 960, `bitmap height ${pixels.height} exceeds the cap`)
  assert.ok(Math.abs(pixels.width - shot.width) <= 2, `metadata width ${shot.width}, bitmap width ${pixels.width}`)
  assert.ok(Math.abs(pixels.height - shot.height) <= 2, `metadata height ${shot.height}, bitmap height ${pixels.height}`)
  const viewportShape = page.width / page.height
  const bitmapShape = pixels.width / pixels.height
  assert.ok(Math.abs(bitmapShape - viewportShape) / viewportShape <= 0.03,
    `bitmap shape ${pixels.width}x${pixels.height} does not match viewport ${page.width}x${page.height}`)
  assert.ok(bitmapShape > 1, `the capture is not a narrow strip (got ${pixels.width}x${pixels.height})`)
})
