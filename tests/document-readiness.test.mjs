import { test } from 'node:test'
import assert from 'node:assert/strict'
import { documentReady, mainDocument } from '../lib/browser-electron/document-readiness.js'
import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { makeHost } from './helpers/provider-host.mjs'

const frame = { id: 'main', loaderId: 'document-one', url: 'https://example.com/' }

test('document identity requires a main frame and loader and rejects network error documents', () => {
  assert.deepEqual(mainDocument({ frameTree: { frame } }), frame)
  for (const value of [undefined, {}, { frameTree: {} }, { frameTree: { frame: { ...frame, loaderId: '' } } }]) {
    assert.throws(() => mainDocument(value), { code: 'BROWSER_DOCUMENT_UNACKNOWLEDGED' })
  }
  assert.throws(() => mainDocument({ frameTree: { frame: { ...frame, unreachableUrl: frame.url } } }), { code: 'BROWSER_NAVIGATION_FAILED' })
})

function handle(value, after = frame) {
  return { async sendCommand(method, params, options) {
    assert.deepEqual(options, { present: false, initialize: false })
    if (method === 'Page.createIsolatedWorld') {
      assert.equal(params.frameId, frame.id)
      return { executionContextId: 42 }
    }
    if (method === 'Runtime.evaluate') {
      assert.equal(params.contextId, 42)
      assert.equal(params.expression, 'document.readyState')
      return { result: { value } }
    }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: after } }
    throw new Error(method)
  } }
}

test('only interactive or complete in the acknowledged document is ready', async () => {
  for (const value of ['interactive', 'complete']) assert.equal(await documentReady(handle(value), frame), true)
  assert.equal(await documentReady(handle('loading'), frame), false)
  for (const value of ['unknown', '', undefined, { ok: true }]) {
    await assert.rejects(documentReady(handle(value), frame), { code: 'BROWSER_DOCUMENT_UNACKNOWLEDGED' })
  }
})

test('a positive readiness wait stays inside the page until DOMContentLoaded', async () => {
  let evaluation
  const waitingHandle = { async sendCommand(method, params, options) {
    assert.deepEqual(options, { present: false, initialize: false })
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 }
    if (method === 'Runtime.evaluate') {
      evaluation = params
      return { result: { value: 'interactive' } }
    }
    if (method === 'Page.getFrameTree') return { frameTree: { frame } }
    throw new Error(method)
  } }
  assert.equal(await documentReady(waitingHandle, frame, undefined, 250), true)
  assert.equal(evaluation.awaitPromise, true)
  assert.match(evaluation.expression, /DOMContentLoaded/)
  assert.match(evaluation.expression, /250/)
})

test('a loader replaced during evaluation cannot acknowledge readiness', async () => {
  await assert.rejects(documentReady(handle('complete', { ...frame, loaderId: 'document-two' }), frame), { code: 'BROWSER_NAVIGATION_SUPERSEDED' })
})

test('missing execution contexts and evaluation exceptions fail explicitly', async () => {
  const missing = handle('complete')
  const send = missing.sendCommand
  missing.sendCommand = (method, params, options) => method === 'Page.createIsolatedWorld' ? {} : send(method, params, options)
  await assert.rejects(documentReady(missing, frame), { code: 'BROWSER_DOCUMENT_UNACKNOWLEDGED' })
  const failed = handle('complete')
  failed.sendCommand = (method, params, options) => method === 'Runtime.evaluate'
    ? { exceptionDetails: { text: 'execution context destroyed' } } : send(method, params, options)
  await assert.rejects(documentReady(failed, frame), { code: 'BROWSER_DOCUMENT_UNACKNOWLEDGED' })
})

test('a caller deadline reaches every readiness command instead of the bridge 15s fallback', async () => {
  const deadlines = []
  const bounded = { async sendCommand(method, params, options) {
    deadlines.push([method, options?.deadline])
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 }
    if (method === 'Runtime.evaluate') return { result: { value: 'complete' } }
    if (method === 'Page.getFrameTree') return { frameTree: { frame } }
    throw new Error(method)
  } }
  const deadline = Date.now() + 28_000
  assert.equal(await documentReady(bounded, frame, undefined, 0, deadline), true)
  assert.deepEqual(deadlines.map(([method]) => method).sort(), ['Page.createIsolatedWorld', 'Page.getFrameTree', 'Runtime.evaluate'])
  assert.ok(deadlines.every(([, value]) => value === deadline), 'all three commands carry the operation deadline')
})

test('an initial navigation supplies the operation deadline to all readiness commands', async () => {
  const seen = []
  const host = makeHost({ command(method, params, options) {
    const readiness = method === 'Page.getFrameTree' || method === 'Page.createIsolatedWorld'
      || (method === 'Runtime.evaluate' && String(params?.expression ?? '').includes('readyState'))
    if (readiness) seen.push([method, options?.deadline])
    return undefined
  } })
  const provider = new ElectronBrowserProvider(host)
  const session = await provider.open()
  seen.length = 0
  await provider.openUrl(session, { url: 'https://deadline.example/' })
  assert.ok(seen.length >= 4, 'frame tree, isolated world and readiness evaluate all ran')
  for (const [method, deadline] of seen) assert.equal(typeof deadline, 'number', `${method} carries the navigation deadline`)
  provider.dispose()
})
