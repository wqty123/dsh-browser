import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createWebviewAutofill } from '../desktop-bridge/webview-autofill.mjs'
import { autofillInpageScript } from '../src/browser/autofill-inpage-script.ts'
import { embeddedSource } from '../desktop-bridge/autofill-inpage-source.mjs'

async function settle(rounds = 12) {
  for (let index = 0; index < rounds; index++) await new Promise(resolve => setImmediate(resolve))
}

function guestFixture(id = 7) {
  const contents = new EventEmitter()
  const sent = []
  contents.id = id
  contents.getType = () => 'webview'
  contents.getURL = () => 'https://httpbin.org/forms/post'
  contents.getTitle = () => 'form'
  contents.isDestroyed = () => false
  contents.isLoading = () => true
  const debugger_ = new EventEmitter()
  let attached = false
  debugger_.isAttached = () => attached
  debugger_.attach = () => { attached = true }
  let nextContextId = 42
  debugger_.sendCommand = async (method, params = {}) => {
    sent.push({ method, params })
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1', loaderId: 'doc-1' } } }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: nextContextId++ }
    if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: `script-${sent.filter(row => row.method === method).length}` }
    if (method === 'Network.getRequestPostData') return { postData: 'custname=Alice' }
    return {}
  }
  contents.debugger = debugger_
  return { contents, sent }
}

function shellFixture({ registered = true, type = 'window', url = 'dsh-app://app/' } = {}) {
  const scripts = []
  const probes = []
  const outbox = []
  return {
    scripts,
    probes,
    outbox,
    shell: {
      isDestroyed: () => false,
      getType: () => type,
      getURL: () => url,
      on: () => {},
      off: () => {},
      executeJavaScript: async script => {
        if (script.includes('__dshBrowserWebviewAutofillPages')) {
          probes.push(script)
          return registered
        }
        scripts.push(script)
        return outbox.shift() ?? []
      },
    },
  }
}

test('the plain autofill source builder exactly backs the typed injection surface', () => {
  for (const options of [
    { transport: 'binding', token: 'token', capture: 'partial' },
    { transport: 'postmessage', token: 'sidebar-proxied', capture: 'none', extras: '({ loadId: 1 })', proxyRoute: '/guest' },
  ]) assert.equal(autofillInpageScript(options), embeddedSource(options))
})

test('webview guests are armed in a named isolated world with network-observed capture', async () => {
  const { contents, sent } = guestFixture()
  const { shell } = shellFixture()
  const autofill = createWebviewAutofill({ resolveShell: () => shell })
  autofill.attach(contents)
  contents.emit('dom-ready')
  await settle()

  const methods = sent.map(row => row.method)
  assert.deepEqual(methods.slice(0, 4), ['Page.enable', 'Runtime.enable', 'Network.enable', 'Runtime.addBinding'])
  const binding = sent.find(row => row.method === 'Runtime.addBinding')
  assert.equal(binding.params.name, '__dshBrowserAutofill')
  assert.equal(binding.params.executionContextName, 'dsh-browser-autofill')
  const script = sent.find(row => row.method === 'Page.addScriptToEvaluateOnNewDocument')
  assert.equal(script.params.worldName, 'dsh-browser-autofill')
  assert.match(script.params.source, /const CAPTURE = "full"/)
  const world = sent.find(row => row.method === 'Page.createIsolatedWorld')
  assert.deepEqual(world.params, { frameId: 'frame-1', worldName: 'dsh-browser-autofill' })
  const evaluation = sent.filter(row => row.method === 'Runtime.evaluate').at(-1)
  assert.equal(evaluation.params.contextId, 42)
  assert.equal(evaluation.params.expression, script.params.source)
})

test('browser-observed post data reaches only the autofill isolated world', async () => {
  const { contents, sent } = guestFixture()
  const { shell } = shellFixture()
  const autofill = createWebviewAutofill({ resolveShell: () => shell })
  autofill.attach(contents)
  contents.emit('dom-ready')
  await settle()
  const state = autofill._testing.guests.get('7')
  assert.equal(state.autofillContextId, 42)

  contents.debugger.emit('message', {}, 'Network.requestWillBeSent', {
    frameId: 'frame-1', requestId: 'request-1',
    request: { method: 'POST', hasPostData: true, headers: { 'content-type': 'application/x-www-form-urlencoded' } },
  })
  await settle()
  const postData = sent.find(row => row.method === 'Network.getRequestPostData')
  assert.deepEqual(postData.params, { requestId: 'request-1' })
  const delivered = sent.filter(row => row.method === 'Runtime.evaluate').at(-1)
  assert.equal(delivered.params.contextId, 42)
  assert.match(delivered.params.expression, /__dshAutofillDeliver/)
  assert.match(delivered.params.expression, /custname=Alice/)
  assert.match(delivered.params.expression, /\\"kind\\":\\"network\\"/)
})

test('isolated-world autofill events cross into chrome and replies return without logging secrets', async () => {
  const { contents, sent } = guestFixture()
  const { shell, scripts, outbox } = shellFixture()
  const autofill = createWebviewAutofill({ resolveShell: () => shell })
  autofill.attach(contents)
  contents.emit('dom-ready')
  await settle()
  const state = autofill._testing.guests.get('7')

  contents.emit('input-event', {}, { type: 'mouseDown' })
  const payload = { token: state.token, kind: 'fill', requestId: 3, userGesture: true, id: 'credential-1' }
  outbox.push([{ guestId: '7', token: state.token, message: { kind: 'fill', requestId: 3, username: 'alice', password: 'secret-password' } }])
  contents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
    name: '__dshBrowserAutofill', executionContextId: 42, payload: JSON.stringify(payload),
  })
  await settle()

  assert.equal(scripts.length, 1)
  assert.match(scripts[0], /CustomEvent\("dsh\.browser\.webview-autofill"/)
  assert.match(scripts[0], /credential-1/)
  assert.doesNotMatch(scripts[0], /secret-password/)
  const delivered = sent.filter(row => row.method === 'Runtime.evaluate').at(-1)
  assert.equal(delivered.params.contextId, 42)
  assert.match(delivered.params.expression, /secret-password/)
  assert.match(delivered.params.expression, /\\"kind\\":\\"fill\\"/)
})

test('the chrome target is the trusted window that registered the exact guest listener', async () => {
  const { contents } = guestFixture()
  const fallback = shellFixture({ registered: false })
  const panel = shellFixture({ registered: true })
  const autofill = createWebviewAutofill({ resolveShell: () => fallback.shell, listContents: () => [contents, panel.shell] })
  autofill.attach(contents)
  contents.emit('dom-ready')
  await settle()
  const state = autofill._testing.guests.get('7')

  contents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
    name: '__dshBrowserAutofill', executionContextId: 42,
    payload: JSON.stringify({ token: state.token, kind: 'profile-record', entries: [{ kind: 'email', value: 'person@example.test' }] }),
  })
  await settle()

  assert.equal(fallback.scripts.length, 0)
  assert.equal(panel.scripts.length, 1)
  assert.match(panel.scripts[0], /CustomEvent\("dsh\.browser\.webview-autofill"/)
  assert.match(panel.probes[0] ?? '', /"7"|\\"7\\"/)
})

test('the chrome-target scan never trusts an untrusted guest window that registers itself', async () => {
  const { contents } = guestFixture()
  const fallback = shellFixture({ registered: false })
  const malicious = shellFixture({ registered: true, type: 'window', url: 'https://evil.example/' })
  const autofill = createWebviewAutofill({ resolveShell: () => fallback.shell, listContents: () => [malicious.shell] })
  autofill.attach(contents)
  contents.emit('dom-ready')
  await settle()
  const state = autofill._testing.guests.get('7')

  contents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
    name: '__dshBrowserAutofill', executionContextId: 42,
    payload: JSON.stringify({ token: state.token, kind: 'profile-record', entries: [{ kind: 'email', value: 'person@example.test' }] }),
  })
  await settle()

  assert.equal(malicious.probes.length, 0)
  assert.equal(malicious.scripts.length, 0)
  assert.equal(fallback.scripts.length, 1)
})

test('a fill message without a recent trusted input gesture never reaches chrome', async () => {
  const { contents } = guestFixture()
  const { shell, scripts } = shellFixture()
  const autofill = createWebviewAutofill({ resolveShell: () => shell })
  autofill.attach(contents)
  contents.emit('dom-ready')
  await settle()
  const state = autofill._testing.guests.get('7')
  const payload = { token: state.token, kind: 'fill', requestId: 4, userGesture: true, id: 'credential-1' }
  contents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
    name: '__dshBrowserAutofill', executionContextId: 42, payload: JSON.stringify(payload),
  })
  await settle()
  assert.equal(scripts.length, 0)
})

test('a submission binding after did-start but before the CDP commit still reaches chrome', async () => {
  const { contents, sent } = guestFixture()
  const { shell, scripts } = shellFixture()
  const autofill = createWebviewAutofill({ resolveShell: () => shell })
  autofill.attach(contents)
  contents.emit('dom-ready')
  await settle()
  const state = autofill._testing.guests.get('7')

  contents.emit('did-start-navigation', {}, 'http://127.0.0.1/post', false, true)
  contents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
    name: '__dshBrowserAutofill', executionContextId: 42,
    payload: JSON.stringify({
      token: state.token,
      kind: 'profile-record',
      entries: [
        { kind: 'name', value: 'Alice Example' },
        { kind: 'tel', value: '5550100123' },
        { kind: 'email', value: 'alice@example.test' },
      ],
    }),
  })
  await settle()
  assert.equal(scripts.length, 1)
  assert.match(scripts[0], /profile-record/)
  assert.match(scripts[0], /Alice Example/)

  contents.debugger.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'frame-2' } })
  await settle()
  const scriptsAdded = sent.filter(row => row.method === 'Page.addScriptToEvaluateOnNewDocument')
  assert.equal(scriptsAdded.length, 2, 'rotation replaces the next-document isolated-world source')
  assert.notEqual(scriptsAdded[0].params.source, scriptsAdded[1].params.source)
  assert.equal(sent.some(row => row.method === 'Page.removeScriptToEvaluateOnNewDocument'), true)
})

test('async chrome replies drain without depending on console-message delivery', async () => {
  const { contents, sent } = guestFixture()
  const { shell, outbox } = shellFixture()
  const autofill = createWebviewAutofill({ resolveShell: () => shell })
  autofill.attach(contents)
  contents.emit('dom-ready')
  await settle()
  const state = autofill._testing.guests.get('7')

  contents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
    name: '__dshBrowserAutofill', executionContextId: 42,
    payload: JSON.stringify({ token: state.token, kind: 'query', context: 'profile', profileKind: 'name', requestId: 9 }),
  })
  await settle()
  const baseline = sent.filter(row => row.method === 'Runtime.evaluate').length
  setTimeout(() => {
    outbox.push([{ guestId: '7', token: state.token, message: { kind: 'profile', requestId: 9, entries: [{ id: 'name-1', value: 'Alice Example' }] } }])
  }, 40)
  const deadline = Date.now() + 2000
  let delivered
  while (Date.now() < deadline) {
    delivered = sent.filter(row => row.method === 'Runtime.evaluate').at(-1)
    if (delivered !== undefined && delivered.params.expression.includes('Alice Example')) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.ok(delivered !== undefined && delivered.params.expression.includes('Alice Example'), 'the asynchronous outbox reply reached the isolated world')
  assert.equal(delivered.params.contextId, 42)
  assert.ok(sent.filter(row => row.method === 'Runtime.evaluate').length > baseline)
})

test('main-frame navigation rotates the token so stale replies cannot reach the next document', async () => {
  const { contents, sent } = guestFixture()
  const { shell } = shellFixture()
  const autofill = createWebviewAutofill({ resolveShell: () => shell })
  autofill.attach(contents)
  contents.emit('dom-ready')
  await settle()
  const state = autofill._testing.guests.get('7')
  const previousToken = state.token

  contents.emit('input-event', {}, { type: 'mouseDown' })
  contents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
    name: '__dshBrowserAutofill', executionContextId: 42,
    payload: JSON.stringify({ token: previousToken, kind: 'query', context: 'otp', requestId: 3 }),
  })
  await settle()
  assert.equal(state.pendingReplies.get(`${previousToken}:3`), 42)

  contents.emit('did-start-navigation', {}, 'https://other.example/login', false, true)
  contents.debugger.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'frame-2' } })
  await settle()
  assert.notEqual(state.token, previousToken)
  assert.equal(state.autofillContextId, 43)

  contents.emit('input-event', {}, { type: 'mouseDown' })
  contents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
    name: '__dshBrowserAutofill', executionContextId: 43,
    payload: JSON.stringify({ token: state.token, kind: 'query', context: 'otp', requestId: 3 }),
  })
  await settle()
  const before = sent.filter(row => row.method === 'Runtime.evaluate').length
  await autofill._testing.deliverReply({ guestId: '7', token: previousToken, message: { kind: 'totp', requestId: 3, code: '123456' } })
  assert.equal(sent.filter(row => row.method === 'Runtime.evaluate').length, before)
  assert.equal(sent.some(row => row.method === 'Runtime.evaluate' && row.params.expression.includes('123456')), false)

  await autofill._testing.deliverReply({ guestId: '7', token: state.token, message: { kind: 'totp', requestId: 3, code: '654321' } })
  const delivered = sent.filter(row => row.method === 'Runtime.evaluate').at(-1)
  assert.equal(delivered.params.contextId, 43)
  assert.match(delivered.params.expression, /654321/)
})
