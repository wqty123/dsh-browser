import './helpers/register-fixture-compat-probes.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/tool-browser/index.js'

function mount() {
  const tools = new Map()
  const a11yCalls = []
  const browser = {
    open: async () => 'session-1',
    exists: () => true,
    openUrl: async () => {},
    snapshot: async () => ({ url: 'https://example.test/', title: 'Example', truncated: false, elements: [] }),
    a11y: async (_session, request) => {
      a11yCalls.push(request)
      return {
        url: 'https://example.test/', title: 'Example', count: 2, truncated: false,
        nodes: [
          { ref: 1, role: 'form', name: 'Account settings', states: [], depth: 0, tag: 'form', x: 5, y: 5, selector: '#account' },
          { ref: 2, role: 'button', name: 'Save changes', states: [], depth: 1, tag: 'button', x: 10, y: 20, selector: '#save' },
        ],
      }
    },
    pageOperation: async (_session, request) => ({ ok: true, value: request.operation === 'url' ? JSON.stringify('https://example.test/') : '1' }),
  }
  apply({
    tools: { register: tool => { tools.set(tool.name, tool) } },
    systemPrompt: { section: () => undefined },
    effect: () => undefined,
    get: name => name === 'browser' ? browser : undefined,
  }, { surface: 'tools' })
  return { tools, a11yCalls, exec: { agent: { id: 'find-modes' } } }
}

test('find supports explicit text and regex modes plus regex:true compatibility', async () => {
  const { tools, a11yCalls, exec } = mount()
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const find = tools.get('dsh_browser_find')

  const textHit = await find.execute({ mode: 'text', text: 'save' }, exec)
  assert.equal(textHit.count, 1)
  assert.equal(textHit.hits[0].ref, 2)

  const regexHit = await find.execute({ mode: 'regex', regex: '^save', maxResults: 1 }, exec)
  assert.equal(regexHit.count, 1)
  assert.deepEqual(a11yCalls.at(-1), { maxNodes: 5000 })

  const textPatternHit = await find.execute({ mode: 'regex', text: '^save' }, exec)
  assert.equal(textPatternHit.count, 1)

  const compatibilityHit = await find.execute({ mode: 'regex', text: '^save', regex: true }, exec)
  assert.equal(compatibilityHit.count, 1)

  await assert.rejects(find.execute({ mode: 'text', regex: '^save' }, exec), /mode text/)
  await assert.rejects(find.execute({ mode: 'regex', text: 'save', regex: '^save' }, exec), /exactly one of text or regex/)
  await assert.rejects(find.execute({ mode: 'regex' }, exec), /mode regex needs/)
})
