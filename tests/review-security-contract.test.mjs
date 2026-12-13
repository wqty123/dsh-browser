import './helpers/register-fixture-compat-probes.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/tool-browser/index.js'

function mount(browser) {
  const tools = new Map()
  const ctx = {
    tools: { register: tool => { tools.set(tool.name, tool) } },
    systemPrompt: { section: () => undefined },
    effect: () => undefined,
    get: name => name === 'browser' ? browser : undefined,
  }
  apply(ctx, { surface: 'tools' })
  return { ctx, tools }
}

function baseBrowser(pageOperation) {
  return {
    open: async () => 'session-1',
    exists: () => true,
    openUrl: async () => {},
    snapshot: async () => ({ url: 'https://example.test/', title: 'Example', truncated: false, elements: [] }),
    pageOperation,
  }
}

test('network regex execution is bounded and static rows are hidden unless requested', async () => {
  const rows = [
    { kind: 'resource', status: 0, url: 'https://cdn.test/app.js', method: 'GET' },
    { kind: 'fetch', status: 200, url: 'https://example.test/' + 'a'.repeat(1000) + 'b', method: 'GET' },
  ]
  const browser = baseBrowser(async (_session, request) => {
    if (request.operation === 'install') return { ok: true, value: '1' }
    if (request.operation === 'probe' && request.method === 'read') return { ok: true, value: JSON.stringify(rows) }
    return { ok: true, value: '1' }
  })
  const { tools } = mount(browser)
  const exec = { agent: { id: 'network-review', effect: () => undefined } }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  await assert.rejects(tools.get('dsh_browser_network').execute({ regex: true, filter: '(a+)+$' }, exec), /invalid_regex|timed out/)
  const filtered = await tools.get('dsh_browser_network').execute({}, exec)
  assert.deepEqual(filtered.entries.map(row => row.kind), ['fetch'])
  const all = await tools.get('dsh_browser_network').execute({ includeStatic: true }, exec)
  assert.deepEqual(all.entries.map(row => row.kind), ['resource', 'fetch'])
})

test('fetch_json artifact stores redacted secrets and structured json survives inline truncation', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-fetch-artifact-'))
  const body = JSON.stringify({ token: 'secret-value', nested: { password: 'hunter2' }, items: Array.from({ length: 4000 }, (_, i) => ({ i })) })
  const browser = baseBrowser(async (_session, request) => {
    if (request.operation === 'install') return { ok: true, value: '1' }
    if (request.operation === 'fetch') {
      return { ok: true, value: JSON.stringify({ ok: true, status: 200, statusText: 'OK', url: 'https://example.test/api', type: 'application/json', bytes: body.length, chars: body.length, truncated: false, body }) }
    }
    return { ok: true, value: '1' }
  })
  const { tools } = mount(browser)
  const exec = { agent: { id: 'fetch-review', effect: () => undefined, session: { header: { cwd: workspace } }, ctx: { get: () => undefined, effect: () => undefined } } }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const inline = await tools.get('dsh_browser_fetch_json').execute({ url: 'https://example.test/api', maxChars: 300 }, exec)
  assert.equal(inline.truncated, true)
  assert.equal(inline.json.token, '[redacted]')
  assert.equal(inline.json.items.length, 4000)
  const artifact = await tools.get('dsh_browser_fetch_json').execute({ url: 'https://example.test/api', output: 'artifact' }, exec)
  const stored = readFileSync(artifact.artifactPath, 'utf8')
  assert.equal(stored.includes('secret-value'), false)
  assert.equal(stored.includes('hunter2'), false)
  assert.match(stored, /\[redacted\]/)
})

test('network explicit resource source overrides hidden static default and character classes are safe regex input', async () => {
  const rows = [{ kind: 'resource', status: 0, url: 'https://cdn.test/search?q=aaa', method: 'GET' }]
  const browser = baseBrowser(async (_session, request) => {
    if (request.operation === 'install') return { ok: true, value: '1' }
    if (request.operation === 'probe' && request.method === 'read') return { ok: true, value: JSON.stringify(rows) }
    return { ok: true, value: '1' }
  })
  const { tools } = mount(browser)
  const exec = { agent: { id: 'network-resource-review', effect: () => undefined } }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const explicit = await tools.get('dsh_browser_network').execute({ source: 'resource' }, exec)
  assert.equal(explicit.entries.length, 1)
  const filtered = await tools.get('dsh_browser_network').execute({ source: 'resource', regex: true, filter: 'search\\?q=([a-z+])+' }, exec)
  assert.equal(filtered.entries.length, 1)
})

test('network regex accepts separate group and class quantifiers', async () => {
  const rows = [{ kind: 'fetch', status: 200, url: 'https://example.test/api/v12/?x=1', method: 'GET' }]
  const browser = baseBrowser(async (_session, request) => {
    if (request.operation === 'install') return { ok: true, value: '1' }
    if (request.operation === 'probe' && request.method === 'read') return { ok: true, value: JSON.stringify(rows) }
    return { ok: true, value: '1' }
  })
  const { tools } = mount(browser)
  const exec = { agent: { id: 'network-regex-review', effect: () => undefined } }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const filtered = await tools.get('dsh_browser_network').execute({ regex: true, filter: '(api/v[0-9]+)[/?]+' }, exec)
  assert.equal(filtered.entries.length, 1)
})

test('find regex execution is bounded outside the host event loop', async () => {
  const longName = 'a'.repeat(1000) + 'b'
  const browser = {
    ...baseBrowser(async (_session, request) => {
      if (request.operation === 'install') return { ok: true, value: '1' }
      return { ok: true, value: '1' }
    }),
    a11y: async () => ({ url: 'https://example.test/', title: 'Example', count: 1, truncated: false, nodes: [{ ref: 1, role: 'button', name: longName, states: [], depth: 0, tag: 'button', x: 1, y: 1 }] }),
  }
  const { tools } = mount(browser)
  const exec = { agent: { id: 'find-regex-review', effect: () => undefined } }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  await assert.rejects(tools.get('dsh_browser_find').execute({ regex: '(a+)+$' }, exec), error => {
    assert.equal(error.errorClass, 'invalid_regex')
    assert.match(error.message, /invalid_regex|timed out/)
    return true
  })
  const hit = await tools.get('dsh_browser_find').execute({ regex: '^a+b$' }, exec)
  assert.equal(hit.count, 1)
})


test('failed find does not replace prior snapshot refs', async () => {
  const longName = 'a'.repeat(1000) + 'b'
  const clicks = []
  const browser = {
    ...baseBrowser(async (_session, request) => {
      if (request.operation === 'install') return { ok: true, value: '1' }
      if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: JSON.stringify({ url: 'https://example.test/', lastMutationAt: 0 }) }
      if (request.operation === 'url') return { ok: true, value: JSON.stringify('https://example.test/') }
      return { ok: true, value: '1' }
    }),
    snapshot: async () => ({ url: 'https://example.test/', title: 'Example', truncated: false, elements: [{ ref: 1, kind: 'button', label: 'Save', selector: 'body>button', x: 1, y: 1 }] }),
    a11y: async () => ({ url: 'https://example.test/', title: 'Example', count: 1, truncated: false, nodes: [{ ref: 1, role: 'button', name: longName, states: [], depth: 0, tag: 'button', selector: 'body>button', x: 1, y: 1 }] }),
    click: async (_session, request) => { clicks.push(request) },
  }
  const { tools } = mount(browser)
  const exec = { agent: { id: 'find-cache-review', effect: () => undefined } }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  await tools.get('dsh_browser_snapshot').execute({}, exec)
  await assert.rejects(tools.get('dsh_browser_find').execute({ regex: '(a+)+$' }, exec), /invalid_regex|timed out/)
  await tools.get('dsh_browser_click').execute({ target: { ref: 1 } }, exec)
  assert.equal(clicks[0].target.value, 'body>button')
})

test('ref-scoped observations and fill preserve the deep root citation', async () => {
  const a11yRequests = []
  const fillRequests = []
  const browser = {
    ...baseBrowser(async (_session, request) => {
      if (request.operation === 'install') return { ok: true, value: '1' }
      if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: JSON.stringify({ url: 'https://example.test/', lastMutationAt: 0 }) }
      if (request.operation === 'url') return { ok: true, value: JSON.stringify('https://example.test/') }
      return { ok: true, value: '1' }
    }),
    snapshot: async () => ({ url: 'https://example.test/', title: 'Example', truncated: false, elements: [{ ref: 1, kind: 'input', label: 'Email', selector: 'input[name="email"]', rootIndex: 2, x: 1, y: 1 }] }),
    a11y: async (_session, request) => { a11yRequests.push(request); return { url: 'https://example.test/', title: 'Example', count: 0, truncated: false, nodes: [] } },
    fillForm: async (_session, request) => { fillRequests.push(request); return { fields: [], submitted: false } },
  }
  const { tools } = mount(browser)
  const exec = { agent: { id: 'root-scope-review', effect: () => undefined } }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  await tools.get('dsh_browser_snapshot').execute({}, exec)
  await tools.get('dsh_browser_input').execute({ fields: [{ ref: 1, value: 'a@example.test' }] }, exec)
  assert.equal(fillRequests[0].fields[0].rootIndex, 2)
  await tools.get('dsh_browser_a11y').execute({ ref: 1 }, exec)
  assert.equal(a11yRequests[0].rootIndex, 2)
})
