import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripTypeScriptTypes } from 'node:module'
import { chromiumPage } from './fixtures/chromium-page.mjs'
import { GUEST_ROUTE } from '../assets/browser-policy.mjs'

const skip = process.env.DSH_TEST_CHROME ? false : 'DSH_TEST_CHROME not set'
const root = resolve(fileURLToPath(new URL('..', import.meta.url)))

test('the sidebar divider drag stays smooth after a guest iframe loads', { skip, timeout: 30000 }, async t => {
  const server = createServer((request, response) => {
    const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://fixture.test').pathname)
    response.setHeader('content-type', 'text/javascript; charset=utf-8')
    if (pathname === '/fixture.js') {
      response.end(readFileSync(new URL('./fixtures/sidebar-resize.js', import.meta.url), 'utf8'))
      return
    }
    if (pathname === '/src/client/view/Browser.module.css') {
      response.end('export default new Proxy({}, { get: (_, name) => String(name) })')
      return
    }
    if (pathname.startsWith('/src/') || pathname.startsWith('/assets/')) {
      const file = resolve(join(root, pathname.slice(1)))
      if (!file.startsWith(root)) {
        response.writeHead(403).end('forbidden')
        return
      }
      try {
        const source = readFileSync(file, 'utf8')
        response.end(pathname.endsWith('.ts') ? stripTypeScriptTypes(source, { mode: 'transform' }) : source)
      } catch {
        response.writeHead(404).end('not found')
      }
      return
    }
    response.setHeader('content-type', 'text/html; charset=utf-8')
    if (pathname === '/guest' || pathname.startsWith(GUEST_ROUTE)) {
      response.end('<!doctype html><title>Guest</title><main>Loaded guest</main>')
      return
    }
    response.end(`<!doctype html><html><head><style>
      html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; }
      #main { position: fixed; inset: 0; background: #f4f6f8; }
      #sidebar { position: fixed; top: 0; right: 0; width: 320px; height: 100%; background: white; }
      #viewport { position: absolute; inset: 0; overflow: hidden; }
      #divider { position: fixed; top: 0; right: 320px; width: 8px; height: 100%; cursor: col-resize; background: rgba(30, 90, 180, .35); z-index: 10; }
      .frame { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; }
    </style></head><body><div id="main"></div><div id="sidebar"><div id="viewport"></div></div><div id="divider"></div><script type="module" src="/fixture.js"></script></body></html>`)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.close()
    server.closeAllConnections?.()
    await once(server, 'close')
  })

  const page = await chromiumPage(t)
  await page.command('Emulation.setDeviceMetricsOverride', { width: 800, height: 600, deviceScaleFactor: 1, mobile: false })
  const origin = `http://127.0.0.1:${server.address().port}`
  await page.navigate(`${origin}/`)
  assert.equal(await page.evaluate('typeof window.fixtureState'), 'function')
  assert.equal(await page.evaluate('window.frameLoaded'), true)

  const settle = () => page.evaluate('new Promise(resolve => requestAnimationFrame(() => resolve(true)))')
  const state = () => page.evaluate('window.fixtureState()')
  const dispatch = (type, x, extra = {}) => page.command('Input.dispatchMouseEvent', { type, x, y: 300, button: 'left', buttons: 1, clickCount: 1, ...extra })

  await dispatch('mousePressed', 476)
  await settle()
  const during = await state()
  assert.equal(during.dragging, true)
  assert.equal(during.pointerEvents, 'none')
  assert.equal(during.computedPointerEvents, 'none')
  assert.notEqual(during.hit, 'IFRAME')

  const positions = [460, 440, 420, 400, 380, 360]
  for (const x of positions) await dispatch('mouseMoved', x)
  await settle()
  const dragged = await state()
  assert.equal(dragged.width, 440)
  for (const x of positions) assert.ok(dragged.moves.includes(x), `missing drag position ${x}: ${dragged.moves.join(',')}`)
  assert.ok(dragged.moves.length >= positions.length)

  await dispatch('mouseReleased', 360, { buttons: 0 })
  await settle()
  const finished = await state()
  assert.ok(finished.ups.includes(360), `missing pointerup: ${finished.ups.join(',')}`)
  assert.equal(finished.dragging, false)
  assert.equal(finished.pointerEvents, '')
  assert.equal(finished.hit, 'IFRAME')
})
