import './helpers/register-fixture-compat-probes.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/tool-browser/index.js'

const executeHome = mkdtempSync(join(tmpdir(), 'dsh-input-controls-'))
process.env.DSH_HOME = executeHome
mkdirSync(join(executeHome, 'dsh-builtin-browser-host'), { recursive: true })
writeFileSync(join(executeHome, 'dsh-builtin-browser-host', 'settings.json'), JSON.stringify({ actions: { allowExecute: true } }))

function mount(config = {}) {
  const tools = new Map()
  const calls = { check: [], select: [], clear: [], setValue: [] }
  const browser = {
    open: async () => 'session-1',
    exists: () => true,
    openUrl: async () => {},
    snapshot: async () => ({ url: 'https://example.test/', title: 'Example', truncated: false, elements: [] }),
    pageOperation: async (_session, request) => {
      if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: JSON.stringify({ url: 'https://example.test/' }) }
      if (request.operation === 'url') return { ok: true, value: JSON.stringify('https://example.test/') }
      return { ok: true, value: '1' }
    },
    check: async (_session, request) => { calls.check.push(request); return { checked: request.checked !== false } },
    selectOption: async (_session, request) => { calls.select.push(request); return { value: 'option-value', text: 'Option text' } },
    clearField: async (_session, request) => { calls.clear.push(request); return { cleared: true, method: 'input', readbackVerified: true, actualValue: '', inputType: 'text' } },
    setValue: async (_session, request) => { calls.setValue.push(request); return { method: 'select', value: String(request.value), readbackVerified: true, inputType: 'select' } },
  }
  apply({
    tools: { register: tool => { tools.set(tool.name, tool) } },
    systemPrompt: { section: () => undefined },
    effect: () => undefined,
    get: name => name === 'browser' ? browser : undefined,
  }, { surface: 'tools', ...config })
  return { tools, calls, exec: { agent: { id: 'input-control-modes' } } }
}

test('input toggles checkbox/radio state, selects by index, and clears through provider methods', async () => {
  const { tools, calls, exec } = mount()
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const input = tools.get('dsh_browser_input')

  const unchecked = await input.execute({ target: { by: 'css', value: '#terms' }, checked: false }, exec)
  assert.equal(unchecked.checked, false)
  assert.equal(unchecked.readbackVerified, true)
  assert.deepEqual(calls.check[0], { target: { by: 'css', value: '#terms' }, checked: false })

  const booleanValue = await input.execute({ target: { by: 'css', value: '#terms' }, value: true }, exec)
  assert.equal(booleanValue.checked, true)
  assert.deepEqual(calls.check[1], { target: { by: 'css', value: '#terms' }, checked: true })

  const indexed = await input.execute({ target: { by: 'css', value: '#country' }, optionIndex: 1 }, exec)
  assert.equal(indexed.method, 'select')
  assert.equal(indexed.value, 'option-value')
  assert.equal(indexed.text, 'Option text')
  assert.deepEqual(calls.select[0], { target: { by: 'css', value: '#country' }, optionIndex: 1 })

  const byValue = await input.execute({ target: { by: 'css', value: '#country' }, optionValue: 'option-value' }, exec)
  assert.equal(byValue.method, 'select')
  assert.deepEqual(calls.select[1], { target: { by: 'css', value: '#country' }, optionValue: 'option-value' })

  const byText = await input.execute({ target: { by: 'css', value: '#country' }, optionText: 'Option text' }, exec)
  assert.equal(byText.method, 'select')
  assert.deepEqual(calls.select[2], { target: { by: 'css', value: '#country' }, optionText: 'Option text' })

  const genericValue = await input.execute({ target: { by: 'css', value: '#country' }, value: 'option-value' }, exec)
  assert.equal(genericValue.method, 'select')
  assert.deepEqual(calls.setValue[0], { target: { by: 'css', value: '#country' }, value: 'option-value' })

  const appended = await input.execute({ target: { by: 'css', value: '#field' }, value: 'tail', mode: 'append' }, exec)
  assert.equal(appended.mode, 'append')
  assert.deepEqual(calls.setValue[1], { target: { by: 'css', value: '#field' }, value: 'tail', append: true })

  const cleared = await input.execute({ target: { by: 'css', value: '#field' }, mode: 'clear' }, exec)
  assert.equal(cleared.cleared, true)
  assert.equal(cleared.readbackVerified, true)
  assert.deepEqual(calls.clear[0], { target: { by: 'css', value: '#field' } })
})

test('legacy check/select/clear allowlists admit the matching folded input operation', async () => {
  const cases = [
    ['dsh_browser_check', { target: { by: 'css', value: '#terms' }, checked: true }],
    ['dsh_browser_select', { target: { by: 'css', value: '#country' }, optionText: 'Option text' }],
    ['dsh_browser_clear', { target: { by: 'css', value: '#field' }, mode: 'clear' }],
  ]
  for (const [legacyName, args] of cases) {
    const { tools, exec } = mount({ allowedActions: ['dsh_browser_open', legacyName] })
    await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
    const value = await tools.get('dsh_browser_input').execute(args, exec)
    assert.equal(value.ok, true, `${legacyName} did not admit its folded input operation`)
  }
})

test('legacy value-setting permission alone cannot submit through folded input', async () => {
  const { tools, exec } = mount({ allowedActions: ['dsh_browser_open', 'dsh_browser_set_value'] })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  await assert.rejects(tools.get('dsh_browser_input').execute({ target: { by: 'css', value: '#field' }, value: 'abc', submit: true }, exec), /restricted/)
})

test('input control modes fail closed on contradictory or incomplete control input', async () => {
  const { tools, exec } = mount()
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const input = tools.get('dsh_browser_input')
  const target = { by: 'css', value: '#field' }
  await assert.rejects(input.execute({ target, checked: true, value: false }, exec), /disagree/)
  await assert.rejects(input.execute({ target, optionValue: 'a', optionText: 'A' }, exec), /exactly one/)
  await assert.rejects(input.execute({ target, value: 'a', optionText: 'A' }, exec), /not both/)
  await assert.rejects(input.execute({ target, optionIndex: -1 }, exec), /non-negative integer/)
  await assert.rejects(input.execute({ target, mode: 'clear', checked: true }, exec), /mode clear/)
  await assert.rejects(input.execute({ mode: 'clear' }, exec), /clear needs a target/)
})
