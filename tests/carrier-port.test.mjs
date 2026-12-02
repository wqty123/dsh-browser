import assert from 'node:assert/strict'
import test from 'node:test'
import { ElectronBrowserProvider, ELECTRON_CARRIER_CAPABILITIES } from '../lib/browser-electron/provider.js'
import { testTab } from './canonical-fixtures.mjs'
import { Context } from '@deepseek-ai/cordis'
import { BrowserRuntime } from '../lib/browser/runtime.js'
import { SessionOperationJournal } from '../lib/browser/session-journal.js'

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
      if (request.operation === 'setValue') return { ok: true, value: { method: 'input', value: 'x' } }
      if (request.operation === 'check') return { ok: true, value: { checked: true } }
      if (request.operation === 'selectOption') return { ok: true, value: { value: 'cn', text: 'China' } }
      if (request.operation === 'clearField') return { ok: true, value: { cleared: true } }
      if (request.operation === 'fillForm') return { ok: true, value: { fields: [{ ok: true, target: 'name' }], submitted: false } }
      if (request.operation === 'click' || request.operation === 'scroll' || request.operation === 'key' || request.operation === 'navigate' || request.operation === 'reload' || request.operation === 'back' || request.operation === 'forward') return { ok: true, value: null }
      if (request.operation === 'clickSequence') return { ok: true, value: { clicked: 2 } }
      if (request.operation === 'type') return { ok: true, value: {} }
      return { ok: false, exception: 'unexpected operation' }
    },
  })
  assert.deepEqual(await ctx.browser.snapshot('browser:session'), { url: 'https://example.test/', elements: [], truncated: false })
  assert.deepEqual(await ctx.browser.a11y('browser:session', { maxNodes: 25 }), { url: 'https://example.test/', count: 0, nodes: [], truncated: false })
  assert.deepEqual(await ctx.browser.waitFor('browser:session', { url: 'https://example.test/' }), { ready: true, reason: 'condition met' })
  assert.deepEqual(await ctx.browser.detectChallenge('browser:session'), { blocked: false, reason: 'no challenge' })
  assert.deepEqual(await ctx.browser.pageEpoch('browser:session'), { frameId: 'frame', loaderId: 'loader', url: 'https://example.test/' })
  assert.deepEqual(await ctx.browser.fillSavedLogin('browser:session', { credentialId: 'cred', origin: 'https://example.test' }), { ok: true, value: { filled: 2, username: true, password: true } })
  assert.deepEqual(await ctx.browser.setValue('browser:session', { target: { by: 'css', value: '#x' }, value: 'x' }), { method: 'input', value: 'x' })
  assert.deepEqual(await ctx.browser.check('browser:session', { target: { by: 'css', value: '#x' } }), { checked: true })
  assert.deepEqual(await ctx.browser.selectOption('browser:session', { target: { by: 'css', value: '#x' }, optionText: 'China' }), { value: 'cn', text: 'China' })
  assert.deepEqual(await ctx.browser.clearField('browser:session', { target: { by: 'css', value: '#x' } }), { cleared: true })
  assert.deepEqual(await ctx.browser.fillForm('browser:session', { fields: [] }), { fields: [{ ok: true, target: 'name' }], submitted: false })
  await ctx.browser.click('browser:session', { x: 1, y: 2 })
  assert.deepEqual(await ctx.browser.clickSequence('browser:session', { points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] }), { clicked: 2 })
  assert.deepEqual(await ctx.browser.type('browser:session', { text: 'hello' }), {})
  await ctx.browser.scroll('browser:session', { deltaY: 10 })
  await ctx.browser.key('browser:session', { key: 'Enter' })
  await ctx.browser.navigate('browser:session', { url: 'https://example.test/' })
  await ctx.browser.reload('browser:session')
  await ctx.browser.back('browser:session')
  await ctx.browser.forward('browser:session')
  assert.deepEqual(operations, ['snapshot', 'a11y', 'waitFor', 'detectChallenge', 'pageEpoch', 'fillSavedLogin', 'setValue', 'check', 'selectOption', 'clearField', 'fillForm', 'click', 'clickSequence', 'type', 'scroll', 'key', 'navigate', 'reload', 'back', 'forward'])
})


test('visited history projects through the host reader rather than a carrier method', async t => {
  const ctx = new Context()
  new BrowserRuntime(ctx)
  t.after(() => ctx.fiber.dispose())
  assert.throws(() => ctx.browser.visited(), { code: 'BROWSER_VISITED_HISTORY_UNAVAILABLE' })
  const pages = [{ at: 1, url: 'https://example.test/', title: 'Example' }]
  ctx.browser.registerVisitedHistory({ list: () => pages })
  assert.deepEqual(ctx.browser.visited(), pages)
  assert.throws(() => ctx.browser.registerVisitedHistory({ list: () => [] }), { code: 'BROWSER_DUPLICATE_VISITED_HISTORY' })
  assert.equal('visited' in new ElectronBrowserProvider({ createView: () => undefined, destroyView() {} }), false)
})

test('history replay is runtime orchestration and preserves replay marker entries', async t => {
  const ctx = new Context()
  new BrowserRuntime(ctx)
  t.after(() => ctx.fiber.dispose())
  const journal = new SessionOperationJournal()
  const calls = []
  ctx.browser.registerBrowserProvider({
    id: 'replay-primitives',
    available: () => true,
    operationJournal: journal,
    pageOperation: async (_session, request) => {
      const { operation, ...params } = request
      if (operation === 'navigate' || operation === 'click' || operation === 'type' || operation === 'scroll' || operation === 'key') {
        calls.push([operation, params])
        return { ok: true, value: operation === 'type' ? {} : null }
      }
      return { ok: false, exception: 'unexpected operation' }
    },
    execute: async (_session, request) => {
      calls.push(['execute', request])
      return { ok: true, value: 'done' }
    },
  })
  const session = 'browser:session'
  journal.record(session, 'navigate', { url: 'https://example.test/' }, true)
  journal.record(session, 'click', { x: 3, y: 4 }, true)
  journal.record(session, 'execute', { script: 'return 1' }, true)

  await ctx.browser.replay(session, 1)
  await ctx.browser.replay(session, 2)
  await ctx.browser.replay(session, 3)

  assert.deepEqual(calls, [
    ['navigate', { url: 'https://example.test/' }],
    ['click', { x: 3, y: 4 }],
    ['execute', { script: 'return 1' }],
  ])
  const entries = await ctx.browser.history(session)
  assert.deepEqual(entries.map(entry => entry.action), ['navigate', 'click', 'execute', 'replay', 'replay', 'replay'])
  assert.deepEqual(entries.slice(-3).map(entry => [entry.params.seq, entry.params.of]), [[1, 'navigate'], [2, 'click'], [3, 'execute']])
  assert.equal(entries.at(-1).result, 'done')
})

test('history and replay keep unknown-session and non-replayable failures explicit', async t => {
  const ctx = new Context()
  new BrowserRuntime(ctx)
  t.after(() => ctx.fiber.dispose())
  const journal = new SessionOperationJournal()
  ctx.browser.registerBrowserProvider({
    id: 'journal-errors',
    available: () => true,
    operationJournal: journal,
    exists: session => session === 'browser:live',
  })
  journal.record('browser:live', 'download', { url: 'https://example.test/file' }, true)
  await assert.rejects(ctx.browser.history('browser:closed'), { code: 'BROWSER_SESSION_UNKNOWN' })
  await assert.rejects(ctx.browser.replay('browser:closed', 1), { code: 'BROWSER_SESSION_UNKNOWN' })
  await assert.rejects(ctx.browser.replay('browser:live', 99), { code: 'BROWSER_HISTORY_UNKNOWN' })
  await assert.rejects(ctx.browser.replay('browser:live', 1), { code: 'BROWSER_HISTORY_NOT_REPLAYABLE' })
})

