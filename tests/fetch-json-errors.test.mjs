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
