import './helpers/register-fixture-compat-probes.mjs'
// Regression for #520: dynamic pruning must not turn a later full-page diff into
// noise, and a diff observation must not print refs that pruning made non-actionable.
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

async function open(tools) {
  await tools.get('dsh_browser_open').execute({ url: 'https://example.com/', surface: 'builtin' }, { task: 'test' })
}

test('query pruning does not pollute snapshot diff baselines', async () => {
  const elements = [
    { ref: 1, kind: 'button', label: 'Keep', selector: '#keep', x: 10, y: 20 },
    { ref: 2, kind: 'button', label: 'Submit', selector: '#submit', x: 10, y: 40 },
    { ref: 3, kind: 'link', label: 'Other', selector: '#other', x: 10, y: 60 },
  ]
  const browser = fakeBrowser({ snapshot: async () => ({ url: 'https://example.com/', title: 'Example', truncated: false, elements }) })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  await open(tools)
  const exec = { task: 'test' }
  await tools.get('dsh_browser_snapshot').execute({}, exec)

  const pruned = await tools.get('dsh_browser_snapshot').execute({ query: 'submit' }, exec)
  assert.deepEqual(pruned.elements.map(row => row.label), ['Submit'])

  const fullDiff = await tools.get('dsh_browser_snapshot').execute({ diff: true }, exec)
  assert.match(fullDiff.diff, /\(no interactive element changes\)/u)
  assert.doesNotMatch(fullDiff.diff, /\+ \[1\] button: Keep|\+ \[3\] link: Other/u, 'a pruned observation must not overwrite the full baseline')

  const queryDiff = await tools.get('dsh_browser_snapshot').execute({ query: 'submit', diff: true }, exec)
  assert.match(queryDiff.diff, /\(no interactive element changes\)/u)
  assert.doesNotMatch(queryDiff.diff, /- button: Keep|- link: Other/u, 'the diff view must not treat pruned rows as removed')
  assert.deepEqual(queryDiff.elements.map(row => row.label), ['Keep', 'Submit', 'Other'], 'diff observations stay unpruned so every printed ref remains actionable')
})
