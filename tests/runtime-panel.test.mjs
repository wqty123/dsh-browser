import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BrowserRuntime } from '../lib/browser/runtime.js'
import { testScope, tabIn } from './canonical-fixtures.mjs'

// Exercise the real registry/dispatch without starting Cordis or a carrier process.
function runtimeWith(provider) {
  const runtime = Object.create(BrowserRuntime.prototype)
  runtime.providers = new Map(provider === undefined ? [] : [[provider.id, provider]])
  runtime.panelSessions = new Map()
  runtime.panelPages = new Map()
  Object.defineProperty(runtime, 'ctx', { value: { effect: effect => {
    const cleanup = effect()
    return () => cleanup()
  } } })
  return runtime
}

function provider(id, calls) {
  return new Proxy({ id, available: () => true, operationJournal: {
    entries: session => { calls.push([id, 'history', session]); return [] },
    record: () => {},
    clear: () => {},
  }, open: async label => {
    calls.push([id, 'open', label])
    return 'browser:' + id
  } }, { get: (target, name) => name === 'then' ? undefined : name in target ? target[name] : (session, ...args) => {
    calls.push([id, name, session, ...args])
    if (name === 'pageOperation') {
      const operation = args[0]?.operation
      if (operation === 'snapshot') return { ok: true, value: { url: 'https://example.test/', elements: [], truncated: false } }
      if (operation === 'a11y') return { ok: true, value: { url: 'https://example.test/', count: 0, nodes: [], truncated: false } }
      if (operation === 'waitFor') return { ok: true, value: { ready: true, reason: 'condition met' } }
      if (operation === 'detectChallenge') return { ok: true, value: { blocked: false } }
      if (operation === 'setValue') return { ok: true, value: { method: 'input', value: 'x' } }
      if (operation === 'check') return { ok: true, value: { checked: true } }
      if (operation === 'selectOption') return { ok: true, value: { value: 'v', text: 't' } }
      if (operation === 'clearField') return { ok: true, value: { cleared: true } }
      if (operation === 'fillForm') return { ok: true, value: { fields: [], submitted: false } }
      if (operation === 'clickSequence') return { ok: true, value: { clicked: 0 } }
      return { ok: true, value: null }
    }
    return name === 'exists' ? true : id
  } })
}

test('source binding targets the sidebar provider and never the selected carrier', async () => {
  const calls = []
  const runtime = runtimeWith(provider('external', calls))
  const sidebar = provider('sidebar', calls)
  const session = testScope('session-owner', 'browser:sidebar')
  sidebar.open = async label => { calls.push(['sidebar', 'open', label]); return session }
  runtime.registerPanelProvider(async () => sidebar)
  assert.equal(await runtime.bindPanelPage('session-owner', '42'), session)
  assert.equal(await runtime.bindPanelPage('session-owner', '42'), session)
  assert.deepEqual(calls, [
    ['sidebar', 'open', 'session-owner'], ['sidebar', 'bindPage', session, tabIn(session, 'page:42')], ['sidebar', 'exists', session],
  ])
})

test('source binding rejects an unavailable or incapable panel without fallback', async () => {
  const calls = []
  const runtime = runtimeWith(provider('external', calls))
  await assert.rejects(runtime.bindPanelPage('session-owner', '42'), /unavailable/)
  runtime.registerPanelProvider(async () => ({ id: 'unsupported', open: async () => 'unsupported', close: async id => calls.push(['close', id]) }))
  await assert.rejects(runtime.bindPanelPage('session-owner', '42'), /unsupported/)
  assert.deepEqual(calls, [['close', 'unsupported']])
  assert.equal(runtime.panelSessions.size, 0)
})

test('all session operations dispatch to the panel provider even when the default carrier changes', async () => {
  const calls = []
  const builtin = provider('builtin', calls)
  const sidebar = provider('sidebar', calls)
  const runtime = runtimeWith(builtin)
  runtime.registerPanelProvider(async label => {
    assert.equal(label, 'task-1')
    return sidebar
  })
  const session = await runtime.openPanel('task-1')
  assert.equal(session, 'browser:sidebar')
  runtime.providers = new Map([['replacement', provider('replacement', calls)]])
  for (const method of [
    'openUrl', 'listTabs', 'switchTab', 'closeTab', 'reset', 'navigate', 'execute', 'pageOperation',
    'waitFor', 'snapshot', 'a11y', 'reload', 'click', 'clickSequence', 'type', 'scroll',
    'back', 'forward', 'key', 'fillForm', 'setValue', 'check', 'selectOption', 'clearField',
    'screenshot', 'capturePassive', 'detectChallenge',
    'exists', 'download', 'flushAuth', 'restoreAuth',
  ]) {
    const before = calls.length
    await runtime[method](session, {})
    assert.equal(calls.length, before + 1, method)
    const dispatched = ['snapshot', 'a11y', 'waitFor', 'detectChallenge', 'fillForm', 'setValue', 'check', 'selectOption', 'clearField', 'click', 'clickSequence', 'type', 'scroll', 'key', 'navigate', 'reload', 'back', 'forward'].includes(method) ? 'pageOperation' : method
    assert.deepEqual(calls.at(-1).slice(0, 3), ['sidebar', dispatched, session], method)
  }
  await runtime.close(session)
  assert.deepEqual(calls.at(-1).slice(0, 3), ['sidebar', 'close', session])
  assert.equal(runtime.panelSessions.size, 0)
  assert.equal(await runtime.open('task-1'), 'browser:replacement')
})

test('no panel provider or unsupported Web panel never falls back to the default provider', async () => {
  const calls = []
  const runtime = runtimeWith(provider('builtin', calls))
  assert.equal(await runtime.openPanel('task-1'), undefined)
  runtime.registerPanelProvider(async () => undefined)
  assert.equal(await runtime.openPanel('task-1'), undefined)
  assert.deepEqual(calls, [])
})

test('a panel session does not require any default provider', async () => {
  const calls = []
  const runtime = runtimeWith()
  runtime.registerPanelProvider(async () => provider('sidebar', calls))
  const session = await runtime.openPanel('task')
  assert.deepEqual(await runtime.a11y(session, {}), { url: 'https://example.test/', count: 0, nodes: [], truncated: false })
  assert.deepEqual(calls.at(-1).slice(0, 3), ['sidebar', 'pageOperation', session])
  assert.throws(() => runtime.exists('unknown-session'), /no browser provider/)
})

test('panel provider discovery errors propagate without trying a default carrier', async () => {
  const calls = []
  const runtime = runtimeWith(provider('builtin', calls))
  runtime.registerPanelProvider(async () => { throw new Error('bridge refused') })
  await assert.rejects(runtime.openPanel('task'), /bridge refused/)
  assert.deepEqual(calls, [])
})

test('disposing panel registration removes its sessions and opener', async () => {
  const runtime = runtimeWith()
  const dispose = runtime.registerPanelProvider(async () => provider('sidebar', []))
  await runtime.openPanel('task')
  assert.equal(runtime.panelSessions.size, 1)
  dispose()
  assert.equal(runtime.panelSessions.size, 0)
  assert.equal(await runtime.openPanel('task'), undefined)
})

test('an open racing disposal closes the new session and rejects rather than leaking it', async () => {
  const calls = []
  const sidebar = provider('sidebar', calls)
  let ready
  let started
  const opening = new Promise(resolve => { ready = resolve })
  const reached = new Promise(resolve => { started = resolve })
  sidebar.open = async () => { started(); return opening }
  const runtime = runtimeWith()
  const dispose = runtime.registerPanelProvider(async () => sidebar)
  const pending = runtime.openPanel('task')
  await reached
  dispose()
  ready('browser:sidebar')
  await assert.rejects(pending, /disposed during open/)
  assert.deepEqual(calls, [['sidebar', 'close', 'browser:sidebar']])
  assert.equal(runtime.panelSessions.size, 0)
})

for (const channel of ['chrome', 'edge']) {
  test(`the viewer includes sidebar sessions independently of selected ${channel}`, async () => {
    const external = { id: channel, available: () => true, capturePassive() {}, watchableSessions: () => ['external', 'sidebar'] }
    const sidebar = { id: 'sidebar', open: async () => 'sidebar', capturePassive() {}, exists: () => true, close: async () => {} }
    const runtime = runtimeWith(external)
    runtime.providerId = channel
    runtime.registerPanelProvider(async () => sidebar)
    await runtime.openPanel('task')
    assert.deepEqual(runtime.watchableSessions(), ['sidebar', 'external'])
    assert.equal(new Set(runtime.watchableSessions()).size, 2, 'sessions exposed by both providers are deduplicated')
    external.capturePassive = undefined
    assert.deepEqual(runtime.watchableSessions(), ['sidebar'])
    external.available = () => false
    assert.deepEqual(runtime.watchableSessions(), ['sidebar'], 'an unavailable selected carrier cannot hide a live panel')
    sidebar.exists = () => false
    assert.deepEqual(runtime.watchableSessions(), [], 'retired shell sessions are not advertised')
  })
}

test('viewer enumeration handles panel-only, closed and non-preview sessions', async () => {
  const runtime = runtimeWith()
  assert.deepEqual(runtime.watchableSessions(), [])
  const sidebar = { id: 'sidebar', open: async () => 'sidebar', capturePassive() {}, close: async () => {} }
  runtime.registerPanelProvider(async () => sidebar)
  const session = await runtime.openPanel('task')
  assert.deepEqual(runtime.watchableSessions(), [session])
  sidebar.capturePassive = undefined
  assert.deepEqual(runtime.watchableSessions(), [])
  sidebar.capturePassive = () => {}
  await runtime.close(session)
  assert.deepEqual(runtime.watchableSessions(), [])
})
