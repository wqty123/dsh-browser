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

function fakeBrowser(overrides = {}) {
  return {
    open: async () => 'session-1',
    session: () => 'session-1',
    exists: () => true,
    openUrl: async () => {},
    snapshot: async () => ({ url: 'https://example.com/', title: 'Example', truncated: false, elements: [] }),
    ...overrides,
  }
}

test('do navigation aliases dispatch to the provider operations', async () => {
  const calls = []
  const browser = fakeBrowser({
    back: async () => { calls.push('back') },
    forward: async () => { calls.push('forward') },
    reload: async () => { calls.push('reload') },
    execute: async () => ({ ok: true, value: JSON.stringify(['https://example.com/', 'Example']) }),
    pageOperation: async (_session, request) => ({ ok: true, value: request.operation === 'url' ? '"https://example.com/"' : '1' }),
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  const exec = { task: 'do-navigation-aliases' }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.com/', surface: 'builtin' }, exec)
  const result = await tools.get('dsh_browser_do').execute({ steps: [{ back: {} }, { action: 'forward' }, { refresh: {} }] }, exec)
  assert.equal(result.ok, true, result.reason)
  assert.deepEqual(calls, ['back', 'forward', 'reload'])
})

test('do navigation steps enforce the navigation action allow-list', async () => {
  const browser = fakeBrowser({
    back: async () => { throw new Error('back must not be reached') },
    execute: async () => ({ ok: true, value: JSON.stringify(['https://example.com/', 'Example']) }),
    pageOperation: async () => ({ ok: true, value: '1' }),
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  const exec = { task: 'restricted-do-navigation' }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.com/', surface: 'builtin' }, exec)
  await tools.get('dsh_browser_restrict').execute({ allowed: ['dsh_browser_do'] }, exec)
  const result = await tools.get('dsh_browser_do').execute({ steps: [{ action: 'back' }] }, exec)
  assert.equal(result.ok, false)
  assert.match(result.reason, /restricted/)
})
