import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebPanelAutomationHub } from '../src/host/web-panel-automation.ts'
import { WebPanelProvider } from '../src/host/web-panel-provider.ts'
import { a11yScript, snapshotScript } from '../src/host/web-panel-page-scripts.ts'
import { connectWebPanelAutomation } from '../src/client/browser/web-panel-automation.ts'

function installPage(hub, over = {}) {
  const page = {
    owner: 'owner', pageId: 'iframe:one', url: 'https://example.test/', documentId: 'doc-1', loadId: 1,
    ready: true, seenAt: Date.now(), ...over,
  }
  hub.pages.set(page.owner + '' + page.pageId, page)
  return page
}

async function settleCommands(hub) {
  for (let i = 0; i < 20 && hub.commands.size === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(hub.commands.size, 1)
  return [...hub.commands.values()][0]
}

test('web panel provider evaluates scripts through the authenticated page command hub', async () => {
  const hub = new WebPanelAutomationHub()
  installPage(hub)
  const provider = new WebPanelProvider(hub)
  const session = await provider.open('owner')
  provider.sessions.get(session).pageId = 'iframe:one'
  provider.sessions.get(session).documentId = 'doc-1'

  const pending = provider.execute(session, { script: 'document.title', args: ['unused'] })
  const command = await settleCommands(hub)
  assert.equal(command.owner, 'owner')
  assert.equal(command.pageId, 'iframe:one')
  assert.equal(command.documentId, 'doc-1')
  assert.equal(command.spec.kind, 'evaluate')
  assert.equal(command.spec.script, 'document.title')
  command.resolve({ value: 'Example' })
  assert.deepEqual(await pending, { ok: true, value: 'Example' })
})

test('web panel provider returns page exceptions as execute failures', async () => {
  const hub = new WebPanelAutomationHub()
  installPage(hub)
  const provider = new WebPanelProvider(hub)
  const session = await provider.open('owner')
  provider.sessions.get(session).pageId = 'iframe:one'
  provider.sessions.get(session).documentId = 'doc-1'

  const pending = provider.execute(session, { script: 'missing()' })
  const command = await settleCommands(hub)
  command.resolve({ exception: 'ReferenceError: missing is not defined' })
  const result = await pending
  assert.equal(result.ok, false)
  assert.match(result.exception, /missing is not defined/)
})

test('web panel pageEpoch uses the server-minted document and load identities', async () => {
  const hub = new WebPanelAutomationHub()
  installPage(hub, { documentId: 'doc-epoch', loadId: 9, url: 'https://example.test/final' })
  const provider = new WebPanelProvider(hub)
  const session = await provider.open('owner')
  provider.sessions.get(session).pageId = 'iframe:one'
  const result = await provider.pageOperation(session, { operation: 'pageEpoch' })
  assert.deepEqual(result, { ok: true, value: { frameId: 'doc-epoch', loaderId: '9', url: 'https://example.test/final' } })
})

test('web panel observations use implicit wrapping label text for controls', () => {
  for (const script of [snapshotScript({}, 80), a11yScript({}, 500)]) {
    assert.match(script, /el\.closest\('label'\)/)
    assert.ok(script.includes('labelText || el.name'), 'the wrapping label is considered before the control name fallback')
  }
})

test('web panel provider explicitly refuses newTab instead of silently reusing its single tab', async () => {
  const provider = new WebPanelProvider(new WebPanelAutomationHub())
  const session = await provider.open('owner')
  await assert.rejects(provider.openUrl(session, { url: 'https://example.test/next', newTab: true }), error => {
    assert.equal(error.code, 'BROWSER_TAB_UNSUPPORTED')
    assert.match(error.message, /one browsing tab/)
    return true
  })
  assert.equal(provider.capabilities.carrier.nativeTabs, false)
  assert.ok(provider.capabilities.limitations.includes('single-tab'))
})

test('an aborted automation poll cancels its delivery waiter promptly without replying', async () => {
  const hub = new WebPanelAutomationHub()
  const controller = new AbortController()
  const body = JSON.stringify({ operation: 'poll', owner: 'owner', pageId: 'iframe:one', url: 'https://example.test/', documentId: 'doc-1', loadId: 1, ready: true, results: [] })
  let writes = 0
  const request = { method: 'POST', async *[Symbol.asyncIterator]() { yield Buffer.from(body) } }
  const response = { writeHead() { writes += 1 }, end() { writes += 1 } }
  const pending = hub.route(request, response, controller.signal)
  for (let i = 0; i < 100 && hub.deliveryWaiters.size === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 1))
  assert.equal(hub.deliveryWaiters.size, 1, 'route is waiting for a delivery')
  controller.abort()
  const settled = await Promise.race([pending.then(() => 'settled'), new Promise(resolve => setTimeout(() => resolve('timeout'), 100))])
  assert.equal(settled, 'settled', 'abort resolves the long poll instead of waiting its 8s budget')
  assert.equal(writes, 0, 'an aborted poll never writes a response')
  assert.equal(hub.deliveryWaiters.size, 0, 'the aborted waiter is removed')
})

test('waitForPage rejects a stale page but recovers on a fresh heartbeat without sticky timeout', async () => {
  const hub = new WebPanelAutomationHub()
  hub.pages.set('owneriframe:one', { owner: 'owner', pageId: 'iframe:one', url: 'https://example.test/', documentId: 'doc-1', loadId: 1, ready: true, seenAt: Date.now() - 11_000 })
  await assert.rejects(hub.waitForPage('owner', { timeoutMs: 20 }), /within its deadline/)
  hub.pages.set('owneriframe:one', { owner: 'owner', pageId: 'iframe:one', url: 'https://example.test/', documentId: 'doc-1', loadId: 1, ready: true, seenAt: Date.now() })
  const page = await hub.waitForPage('owner', { timeoutMs: 50 })
  assert.equal(page.documentId, 'doc-1', 'a later fresh heartbeat is accepted after a deadline')
})

test('the Web automation client wakes a throttled poll on visibilitychange without waiting for timers', async t => {
  const docListeners = new Map()
  const handlers = {
    addEventListener(type, listener) { docListeners.set(type, listener) },
    removeEventListener(type) { docListeners.delete(type) },
  }
  const previous = { document: globalThis.document, window: globalThis.window, fetch: globalThis.fetch }
  let calls = 0, aborts = 0
  const fakeFetch = (_url, init) => new Promise((_resolve, reject) => {
    calls += 1
    init.signal.addEventListener('abort', () => { aborts += 1; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) }, { once: true })
  })
  globalThis.document = { visibilityState: 'hidden', ...handlers }
  globalThis.window = { addEventListener() {}, removeEventListener() {} }
  globalThis.fetch = fakeFetch
  const controller = new AbortController()
  t.after(() => { controller.abort(); for (const [key, value] of Object.entries(previous)) if (value === undefined) delete globalThis[key]; else globalThis[key] = value })
  connectWebPanelAutomation({ owner: 'owner', pageId: 'iframe:one', state: () => ({ url: 'https://example.test/', documentId: 'doc-1', loadId: 1, ready: true }), run: async () => ({}) }, controller.signal)
  assert.equal(calls, 1, 'initial long poll started while hidden')
  assert.equal(docListeners.has('visibilitychange'), true, 'client subscribes to visibility changes')
  globalThis.document.visibilityState = 'visible'
  docListeners.get('visibilitychange')()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(aborts, 1, 'the held long poll is aborted immediately')
  assert.equal(calls, 2, 'a fresh poll starts without waiting for the throttled timer')
  controller.abort()
  assert.equal(docListeners.has('visibilitychange'), false, 'visibility listener is removed on dispose')
})
