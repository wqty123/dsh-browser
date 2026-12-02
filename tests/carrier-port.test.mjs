import assert from 'node:assert/strict'
import test from 'node:test'
import { ElectronBrowserProvider, ELECTRON_CARRIER_CAPABILITIES } from '../lib/browser-electron/provider.js'
import { testTab } from './canonical-fixtures.mjs'
import { Context } from '@deepseek-ai/cordis'
import { BrowserRuntime } from '../lib/browser/runtime.js'

test('Electron provider self-reports CDP automation capabilities without implying host-specific support', () => {
  const provider = new ElectronBrowserProvider({
    createView: identity => ({ id: identity ?? testTab('carrier-port', 'view'), sendCommand: async () => ({}) }),
    destroyView() {},
  })
  assert.equal(provider.capabilities.carrier.cdp, true)
  assert.ok(provider.capabilities.features.includes('browser.interaction'))
  assert.ok(provider.capabilities.features.includes('browser.execute'))
  assert.ok(provider.capabilities.limitations.includes('host-patch-not-implied'))
  assert.ok(provider.capabilities.limitations.includes('operator-policy-gates-not-implied'))
  assert.ok(provider.capabilities.limitations.includes('download-handle-not-implied'))
  assert.equal(provider.capabilities.features.includes('browser.download'), false)
  assert.equal(provider.capabilities.features.includes('maintenance.patch'), false)
  provider.dispose()
})

test('fixed page operations are a mandatory carrier port and never fall back to arbitrary execute', async t => {
  const ctx = new Context()
  new BrowserRuntime(ctx)
  t.after(() => ctx.fiber.dispose())
  let executed = false
  ctx.browser.registerBrowserProvider({
    id: 'legacy-without-page-operation',
    available: () => true,
    execute: async () => { executed = true; return { ok: true, value: 'probe' } },
  })
  await assert.rejects(
    ctx.browser.pageOperation('browser:session', { operation: 'url' }),
    /fixed page operations/,
  )
  assert.equal(executed, false)
})

test('structured scraping is a fixed page operation, not a bespoke carrier method', async t => {
  const ctx = new Context()
  new BrowserRuntime(ctx)
  t.after(() => ctx.fiber.dispose())
  assert.equal(typeof ctx.browser.scrape, 'function')
  assert.equal('scrape' in new ElectronBrowserProvider({ createView: () => undefined, destroyView() {} }), false)
})

test('content projection is a typed fixed page operation, not a bespoke carrier method', async t => {
  const { contentPage } = await import('../lib/browser/page-operations.js')
  const ctx = new Context()
  new BrowserRuntime(ctx)
  t.after(() => ctx.fiber.dispose())
  assert.equal(typeof ctx.browser.content, 'function')
  assert.equal('content' in new ElectronBrowserProvider({ createView: () => undefined, destroyView() {} }), false)
  assert.equal(typeof contentPage, 'function')
  const result = await contentPage({
    pageOperation: async (_session, request) => {
      assert.equal(request.operation, 'content')
      return { ok: true, value: { content: 'hello', truncated: false } }
    },
  }, 'browser:session', { format: 'txt' })
  assert.deepEqual(result, { content: 'hello', truncated: false })
})

test('element value reads are typed fixed page operations, not bespoke carrier methods', async t => {
  const { readPageValue } = await import('../lib/browser/page-operations.js')
  const ctx = new Context()
  new BrowserRuntime(ctx)
  t.after(() => ctx.fiber.dispose())
  assert.equal(typeof ctx.browser.getValue, 'function')
  assert.equal('getValue' in new ElectronBrowserProvider({ createView: () => undefined, destroyView() {} }), false)
  const result = await readPageValue({
    pageOperation: async (_session, request) => {
      assert.equal(request.operation, 'getValue')
      return { ok: true, value: { value: 'abc', selectedText: 'Abc' } }
    },
  }, 'browser:session', { target: { by: 'css', value: '#field' } })
  assert.deepEqual(result, { value: 'abc', selectedText: 'Abc' })
})


test('runtime projection methods compose the fixed operation port instead of requiring provider methods', async t => {
  const ctx = new Context()
  new BrowserRuntime(ctx)
  t.after(() => ctx.fiber.dispose())
  const operations = []
  ctx.browser.registerBrowserProvider({
    id: 'fixed-only',
    available: () => true,
    pageOperation: async (_session, request) => {
      operations.push(request.operation)
      if (request.operation === 'scrape') return { ok: true, value: { count: 1, total: 1, items: [{ title: 'A' }] } }
      if (request.operation === 'content') return { ok: true, value: { content: 'hello', truncated: false } }
      if (request.operation === 'getValue') return { ok: true, value: { value: 'abc' } }
      return { ok: false, exception: 'unexpected operation' }
    },
  })
  assert.deepEqual(await ctx.browser.scrape('browser:session', { item: '.card', fields: [] }), { count: 1, total: 1, items: [{ title: 'A' }] })
  assert.deepEqual(await ctx.browser.content('browser:session', { format: 'txt' }), { content: 'hello', truncated: false })
  assert.deepEqual(await ctx.browser.getValue('browser:session', { target: { by: 'css', value: '#field' } }), { value: 'abc' })
  assert.deepEqual(operations, ['scrape', 'content', 'getValue'])
})


test('page observation, readiness, and challenge projections compose the fixed operation port', async t => {
  const ctx = new Context()
  new BrowserRuntime(ctx)
  t.after(() => ctx.fiber.dispose())
  const operations = []
  ctx.browser.registerBrowserProvider({
    id: 'fixed-observations',
    available: () => true,
    pageOperation: async (_session, request) => {
      operations.push(request.operation)
      if (request.operation === 'snapshot') return { ok: true, value: { url: 'https://example.test/', elements: [], truncated: false } }
      if (request.operation === 'a11y') return { ok: true, value: { url: 'https://example.test/', count: 0, nodes: [], truncated: false } }
      if (request.operation === 'waitFor') return { ok: true, value: { ready: true, reason: 'condition met' } }
      if (request.operation === 'detectChallenge') return { ok: true, value: { blocked: false, reason: 'no challenge' } }
      if (request.operation === 'pageEpoch') return { ok: true, value: { frameId: 'frame', loaderId: 'loader', url: 'https://example.test/' } }
      if (request.operation === 'fillSavedLogin') return { ok: true, value: { filled: 2, username: true, password: true } }
      return { ok: false, exception: 'unexpected operation' }
    },
  })
  assert.deepEqual(await ctx.browser.snapshot('browser:session'), { url: 'https://example.test/', elements: [], truncated: false })
  assert.deepEqual(await ctx.browser.a11y('browser:session', { maxNodes: 25 }), { url: 'https://example.test/', count: 0, nodes: [], truncated: false })
  assert.deepEqual(await ctx.browser.waitFor('browser:session', { url: 'https://example.test/' }), { ready: true, reason: 'condition met' })
  assert.deepEqual(await ctx.browser.detectChallenge('browser:session'), { blocked: false, reason: 'no challenge' })
  assert.deepEqual(await ctx.browser.pageEpoch('browser:session'), { frameId: 'frame', loaderId: 'loader', url: 'https://example.test/' })
  assert.deepEqual(await ctx.browser.fillSavedLogin('browser:session', { credentialId: 'cred', origin: 'https://example.test' }), { ok: true, value: { filled: 2, username: true, password: true } })
  assert.deepEqual(operations, ['snapshot', 'a11y', 'waitFor', 'detectChallenge', 'pageEpoch', 'fillSavedLogin'])
})
