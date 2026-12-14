import './helpers/register-fixture-compat-probes.mjs'
import { test } from 'node:test'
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

test('dsh_browser_do stops field and select steps when readback verification fails', async () => {
  const fingerprint = JSON.stringify(['https://example.com/', 'Example'])
  for (const kind of ['field', 'select']) {
    const calls = []
    const browser = {
      open: async () => 'session-1',
      session: () => 'session-1',
      exists: () => true,
      openUrl: async () => {},
      snapshot: async () => ({ url: 'https://example.com/', title: 'Example', truncated: false, elements: [] }),
      setValue: async (_session, request) => { calls.push(['setValue', request.value]); return { method: 'input', readbackVerified: false, inputType: 'text' } },
      selectOption: async (_session, request) => { calls.push(['selectOption', request.optionText ?? request.optionValue ?? request.optionIndex]); return { method: 'select', text: 'Bad', readbackVerified: false } },
      type: async () => { calls.push(['type']); return {} },
      detectChallenge: async () => ({ blocked: false }),
      execute: async () => ({ ok: true, value: fingerprint }),
      pageOperation: async (_session, request) => {
        if (request.operation === 'url') return { ok: true, value: '"https://example.com/"' }
        if (request.operation === 'install') return { ok: true, value: 'true' }
        if (request.operation === 'probe') return { ok: true, value: JSON.stringify({ pending: 0 }) }
        throw new Error('unexpected operation')
      },
    }
    const { ctx, tools } = makeContext({ browser })
    apply(ctx, { surface: 'tools' })
    const exec = { task: `do-readback-${kind}` }
    await tools.get('dsh_browser_open').execute({ url: 'https://example.com/', surface: 'builtin' }, exec)
    const first = kind === 'field'
      ? { field: { target: { by: 'css', value: '#field' }, text: 'abc' } }
      : { select: { target: { by: 'css', value: '#choice' }, optionText: 'Bad' } }
    const result = await tools.get('dsh_browser_do').execute({ steps: [first, { type: 'should not run' }] }, exec)
    assert.equal(result.ok, false, kind)
    assert.equal(result.completed, 0, kind)
    assert.equal(result.stoppedAt, 1, kind)
    assert.equal(result.reason, 'the requested input mutation did not complete')
    assert.equal(result.sideEffectMayHaveHappened, true, kind)
    assert.equal(result.log[0].readbackVerified, false)
    assert.equal(calls.length, 1, `${kind} must stop before the next step`)
  }
})
