// Live-browser acceptance for issue #445: controls inside nested cross-origin OOPIFs and
// closed shadow roots are observable with top-document coordinates and actionable through
// their CDP frame sessions. The two loopback hosts are separate origins and force OOPIFs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { SystemBrowserViewHost } from '../lib/browser-electron/system-browser.js'
import { DEFAULT_SETTINGS } from '../lib/host/settings-store.js'
import { executionAuthorityForSettings } from '../lib/compat/execution-authority.js'

async function listen(host, html) {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end(html)
  })
  server.listen(0, host)
  await once(server, 'listening')
  return {
    origin: `http://${host}:${server.address().port}`,
    close: () => new Promise(done => {
      server.closeAllConnections?.()
      server.close(() => done())
    }),
  }
}

function citedTarget(row) {
  return {
    by: 'css',
    value: row.selector,
    ...row.rootIndex !== undefined ? { rootIndex: row.rootIndex } : {},
    ...row.frameTargetId !== undefined ? { frameTargetId: row.frameTargetId } : {},
    ...row.frameId !== undefined ? { frameId: row.frameId } : {},
    ...row.frameOrigin !== undefined ? { frameOrigin: row.frameOrigin } : {},
    ...row.backendNodeId !== undefined ? { backendNodeId: row.backendNodeId } : {},
    ...row.closedShadow !== undefined ? { closedShadow: row.closedShadow } : {},
  }
}

test('nested OOPIFs and closed shadow roots are observed and actionable through CDP', {
  skip: !process.env.DSH_TEST_CHROME && 'set DSH_TEST_CHROME to a Chromium executable',
  timeout: 45000,
}, async t => {
  const rootRows = Array.from({ length: 600 }, (_, index) => `<div class="product"><span class="name">Root Item${index}</span><span class="price">${index}.00</span></div>`).join('')
  const nested = await listen('127.0.0.1', `<html><body><button id="nestedBtn" onclick="this.textContent='nested-clicked'">Nested Pay</button><input id="nestedInput" aria-label="Nested card"></body></html>`)
  const middle = await listen('127.0.0.2', `<html><body><button id="midBtn" onclick="this.textContent='mid-clicked'">Stripe Button</button><input id="midInput" aria-label="Card number"><div id="editor" contenteditable="true" aria-label="Frame editor">old frame text</div><div id="frameCover" style="display:none;position:fixed;left:0;top:0;width:500px;height:320px;background:white;z-index:50"><button id="decoy">Decoy</button></div><div class="product frame-product"><span class="name">Frame Item</span><span class="price">9.99</span></div><iframe id="deep" style="width:300px;height:120px" src="${nested.origin}/deep"></iframe><div id="closedHost"></div><script>const root=document.getElementById('closedHost').attachShadow({mode:'closed'});root.innerHTML='<button id="closedBtn" onclick="this.textContent=\\'closed-clicked\\'">Closed Pay</button><input id="closedInput" aria-label="Closed card">';</script></body></html>`)
  const top = await listen('127.0.0.1', `<html><body><button id="topBtn">Top Button</button><div style="height:0;overflow:hidden">${rootRows}</div><iframe id="pay" style="width:500px;height:320px" src="${middle.origin}/frame"></iframe></body></html>`)
  const root = mkdtempSync(join(tmpdir(), 'dsh-oopif-cdp-'))
  const host = new SystemBrowserViewHost(
    { kind: 'chrome', path: process.env.DSH_TEST_CHROME },
    join(root, 'profile'),
    ['--force-device-scale-factor=1'],
    join(root, 'profile'),
    undefined,
    'headless',
    undefined,
    undefined,
    { managed: true },
  )
  const provider = new ElectronBrowserProvider(host, { execution: executionAuthorityForSettings(() => DEFAULT_SETTINGS) })
  t.after(async () => {
    provider.dispose()
    await host.dispose()
    await Promise.all([top.close(), middle.close(), nested.close()])
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  const session = await provider.open()
  await provider.openUrl(session, { url: `${top.origin}/top` })
  await new Promise(resolve => setTimeout(resolve, 1200))

  const snapshotResult = await provider.pageOperation(session, { operation: 'snapshot' })
  assert.equal(snapshotResult.ok, true, snapshotResult.exception)
  const snapshot = snapshotResult.value
  for (const label of ['Stripe Button', 'Card number', 'Nested Pay', 'Nested card', 'Closed Pay', 'Closed card', 'Frame editor']) {
    assert.ok(snapshot.elements.some(element => String(element.label).includes(label)), `missing ${label}`)
  }
  const stripe = snapshot.elements.find(element => String(element.label).includes('Stripe Button'))
  const nestedPay = snapshot.elements.find(element => String(element.label).includes('Nested Pay'))
  const card = snapshot.elements.find(element => String(element.label).includes('Card number'))
  const editor = snapshot.elements.find(element => String(element.label).includes('Frame editor'))
  const closedPay = snapshot.elements.find(element => String(element.label).includes('Closed Pay'))
  const closedCard = snapshot.elements.find(element => String(element.label).includes('Closed card'))
  assert.equal(stripe.frame, true)
  assert.equal(nestedPay.frame, true)
  assert.notEqual(nestedPay.frameTargetId, stripe.frameTargetId)
  assert.equal(closedPay.closedShadow, true)
  assert.equal(typeof closedPay.backendNodeId, 'number')
  assert.ok(stripe.x > 0 && stripe.y < 100, `unexpected top-document point ${stripe.x},${stripe.y}`)

  const a11yResult = await provider.pageOperation(session, { operation: 'a11y' })
  assert.equal(a11yResult.ok, true, a11yResult.exception)
  assert.ok(a11yResult.value.nodes.some(node => node.name === 'Stripe Button' && node.frame === true))
  assert.ok(a11yResult.value.nodes.some(node => node.name === 'Nested card' && node.frame === true))
  assert.ok(a11yResult.value.nodes.some(node => node.name === 'Closed card' && node.closedShadow === true))

  await provider.click(session, { target: citedTarget(stripe) })
  await provider.pageOperation(session, { operation: 'type', target: citedTarget(card), text: '4242' })
  const typed = await provider.pageOperation(session, { operation: 'getValue', target: citedTarget(card) })
  assert.equal(typed.value.value, '4242')
  await provider.pageOperation(session, { operation: 'clearField', target: citedTarget(card) })
  const cleared = await provider.pageOperation(session, { operation: 'getValue', target: citedTarget(card) })
  assert.equal(cleared.value.value, '')
  await provider.pageOperation(session, { operation: 'setValue', target: citedTarget(editor), value: 'frame rich text' })
  const editorValue = await provider.pageOperation(session, { operation: 'getValue', target: citedTarget(editor) })
  assert.equal(editorValue.value.value, 'frame rich text')
  await provider.pageOperation(session, { operation: 'clearField', target: citedTarget(editor) })
  const clearedEditor = await provider.pageOperation(session, { operation: 'getValue', target: citedTarget(editor) })
  assert.equal(clearedEditor.value.value, '')
  const active = provider.activeTab(provider.session(session))
  const armed = await provider.evaluateFrameCollector(active, editor.frameTargetId, "(document.getElementById('editor').addEventListener('mousedown',()=>{document.getElementById('frameCover').style.display='block'},{once:true}),true)", 1000)
  assert.equal(armed.ok, true)
  await provider.pageOperation(session, { operation: 'setValue', target: citedTarget(editor), value: 'popup survives activation' })
  const popupEditor = await provider.pageOperation(session, { operation: 'getValue', target: citedTarget(editor) })
  assert.equal(popupEditor.value.value, 'popup survives activation')
  const hidePopup = await provider.evaluateFrameCollector(active, editor.frameTargetId, "document.getElementById('frameCover').style.display='none'", 1000)
  assert.equal(hidePopup.ok, true)
  const cover = await provider.evaluateFrameCollector(active, editor.frameTargetId, "document.getElementById('frameCover').style.display='block'", 1000)
  assert.equal(cover.ok, true)
  await assert.rejects(
    provider.pageOperation(session, { operation: 'setValue', target: citedTarget(editor), value: 'must not land' }),
    error => String(error?.message ?? error).includes('covered'),
  )
  const uncover = await provider.evaluateFrameCollector(active, editor.frameTargetId, "document.getElementById('frameCover').style.display='none'", 1000)
  assert.equal(uncover.ok, true)

  await provider.click(session, { target: citedTarget(closedPay) })
  await provider.pageOperation(session, { operation: 'setValue', target: citedTarget(closedCard), value: '9999' })
  const closedValue = await provider.pageOperation(session, { operation: 'getValue', target: citedTarget(closedCard) })
  assert.equal(closedValue.value.value, '9999')

  const afterClick = await provider.pageOperation(session, { operation: 'snapshot' })
  assert.ok(afterClick.value.elements.some(element => String(element.label).includes('mid-clicked')))
  assert.ok(afterClick.value.elements.some(element => String(element.label).includes('closed-clicked')))

  const content = await provider.pageOperation(session, { operation: 'content', format: 'txt' })
  assert.equal(content.ok, true, content.exception)
  assert.match(content.value.content, /mid-clicked/)
  assert.match(content.value.content, /closed-clicked/)

  const scrape = await provider.pageOperation(session, {
    operation: 'scrape',
    item: '.frame-product',
    fields: [{ name: 'name', selector: '.name' }, { name: 'price', selector: '.price' }],
    limit: 10,
  })
  assert.equal(scrape.ok, true, scrape.exception)
  assert.ok(scrape.value.items.some(item => item.name === 'Frame Item' && item.price === '9.99'))

  const paged = await provider.pageOperation(session, {
    operation: 'scrape',
    item: '.product',
    fields: [{ name: 'name', selector: '.name' }],
    offset: 550,
    limit: 5,
  })
  assert.equal(paged.ok, true, paged.exception)
  assert.deepEqual(paged.value.items.map(item => item.name), ['Root Item550', 'Root Item551', 'Root Item552', 'Root Item553', 'Root Item554'])
  assert.equal(paged.value.total, 601)

  await provider.execute(session, { script: "return (()=>{const cover=document.createElement('div');cover.id='coveringOverlay';cover.style.cssText='position:fixed;left:0;top:0;width:700px;height:500px;z-index:9999;background:rgba(255,0,0,.01)';document.body.append(cover);return true})()", trustedInternal: true })
  const rootHit = await provider.execute(session, { script: `document.elementFromPoint(${Math.round(stripe.x)}, ${Math.round(stripe.y)})?.id ?? document.elementFromPoint(${Math.round(stripe.x)}, ${Math.round(stripe.y)})?.tagName`, trustedInternal: true })
  assert.equal(rootHit.value, 'coveringOverlay')
  await assert.rejects(
    provider.click(session, { target: citedTarget(stripe) }),
    error => String(error?.message ?? error).includes('covered'),
  )
  await provider.execute(session, { script: "document.getElementById('coveringOverlay').remove()", trustedInternal: true })

  await provider.execute(session, { script: "document.getElementById('pay').remove()", trustedInternal: true })
  await assert.rejects(
    provider.click(session, { target: citedTarget(stripe) }),
    error => String(error?.message ?? error).includes('stale_ref') || String(error?.code ?? '').includes('STALE'),
  )
})
