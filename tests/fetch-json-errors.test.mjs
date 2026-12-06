import './helpers/register-fixture-compat-probes.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/tool-browser/index.js'

function makeContext(services = {}) {
  const tools = new Map()
  const ctx = {
    tools: { register: tool => { tools.set(tool.name, tool) } },
    systemPrompt: { section: () => undefined },
    effect: () => undefined,
    get: name => services[name],
  }
  return { ctx, tools }
}

function fakeBrowser() {
  return {
    open: async () => 'session-1',
    session: () => 'session-1',
    exists: () => true,
    openUrl: async () => {},
    pageOperation: async (_session, request) => request.operation === 'install' ? { ok: true, value: 'true' } : { ok: true, value: 'null' },
    snapshot: async () => ({ url: 'https://example.com/', title: 'Example', truncated: false, elements: [] }),
  }
}

test('fetch_json validation failures carry stable errorClass and HarnessError code', async () => {
  const { ctx, tools } = makeContext({ browser: fakeBrowser() })
  apply(ctx, { surface: 'tools' })
  const exec = { task: 'fetch-json-errors' }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.com/', surface: 'builtin' }, exec)
  await assert.rejects(tools.get('dsh_browser_fetch_json').execute({}, exec), error => {
    assert.equal(error.errorClass, 'invalid_target')
    assert.equal(error.code, 'BROWSER_FETCH_JSON_INVALID_TARGET')
    assert.equal(error.cause.errorClass, 'invalid_target')
    assert.match(error.message, /fetch_json: invalid_target/)
    return true
  })
  await assert.rejects(tools.get('dsh_browser_fetch_json').execute({ url: 'https://example.com/api', method: 'POST' }, exec), error => {
    assert.equal(error.code, 'BROWSER_FETCH_JSON_MUTATION_REQUIRES_CONFIRMATION')
    assert.equal(error.errorClass, 'mutation_requires_confirmation')
    assert.equal(error.cause.errorClass, 'mutation_requires_confirmation')
    assert.match(error.message, /allowMutation=true/)
    return true
  })
})

test('uncertain fetch_json mutation failures include network evidence and indeterminate server state', async () => {
  const browser = fakeBrowser()
  browser.pageOperation = async (_session, request) => {
    if (request.operation === 'install') return { ok: true, value: 'true' }
    if (request.operation === 'probe' && request.method === 'read') return { ok: true, value: JSON.stringify([{ sequence: 7, method: 'POST', status: 204, url: 'https://example.com/api', at: Date.now() }]) }
    if (request.operation === 'fetch' && request.url === 'https://example.com/api') return { ok: true, value: JSON.stringify({ ok: false, errorClass: 'timeout', error: 'fetch timed out', status: 0, statusText: '', url: 'https://example.com/api', type: '', bytes: 0, chars: 0, truncated: false, body: '' }) }
    if (request.operation === 'fetch' && request.url === 'https://example.com/api/status') return { ok: true, value: JSON.stringify({ ok: true, status: 200, url: 'https://example.com/api/status', type: 'application/json', bytes: 15, chars: 15, truncated: false, body: '{"state":"saved"}' }) }
    return { ok: true, value: 'null' }
  }
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  const exec = { task: 'fetch-json-timeout-evidence' }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.com/', surface: 'builtin' }, exec)
  await assert.rejects(tools.get('dsh_browser_fetch_json').execute({ url: 'https://example.com/api', method: 'POST', allowMutation: true, verifyUrl: 'https://example.com/api/status' }, exec), error => {
    assert.equal(error.errorClass, 'timeout')
    assert.match(error.message, /Mutation verification: network row #7/)
    assert.match(error.message, /status 204/)
    assert.match(error.message, /server state is indeterminate/)
    assert.match(error.message, /verify with an explicit read before retrying/)
    assert.match(error.message, /Explicit verification read GET https:\/\/example\.com\/api\/status answered status 200/)
    assert.match(error.message, /\\"state\\":\\"saved\\"/)
    return true
  })
})

test('fetch_json success exposes transport, final URL, bodyText, parsed json, and artifact evidence', async () => {
  const browser = fakeBrowser()
  browser.pageOperation = async (_session, request) => {
    if (request.operation === 'install') return { ok: true, value: 'true' }
    if (request.operation === 'fetch') return { ok: true, value: JSON.stringify({ ok: false, status: 404, url: 'https://example.com/api?token=secret#fragment', type: 'application/json', bytes: 17, chars: 17, truncated: false, body: '{"error":"missing"}' }) }
    return { ok: true, value: 'null' }
  }
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  const exec = { task: 'fetch-json-success-evidence' }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.com/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_fetch_json').execute({ url: 'https://example.com/api' }, exec)
  assert.equal(value.transport, 'page_context')
  assert.equal(value.finalUrl, 'https://example.com/api?token=%5Bredacted%5D')
  assert.equal(value.bodyText, '{"error":"missing"}')
  assert.deepEqual(value.json, { error: 'missing' })
  assert.equal(value.errorClass, 'http_status')
  const artifact = await tools.get('dsh_browser_fetch_json').execute({ url: 'https://example.com/api', output: 'artifact' }, exec)
  assert.equal(artifact.body, '')
  assert.equal(artifact.bodyText, '')
  assert.equal(typeof artifact.artifactPath, 'string')
  assert.equal(typeof artifact.artifactSha256, 'string')
})
