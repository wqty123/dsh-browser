import './helpers/register-fixture-compat-probes.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/tool-browser/index.js'
import { selectAutocompleteSuggestion } from '../lib/tool-browser/autocomplete.js'

const executeHome = mkdtempSync(join(tmpdir(), 'dsh-interaction-evidence-'))
process.env.DSH_HOME = executeHome
mkdirSync(join(executeHome, 'dsh-builtin-browser-host'), { recursive: true })
writeFileSync(join(executeHome, 'dsh-builtin-browser-host', 'settings.json'), JSON.stringify({ actions: { allowExecute: true } }))

function makeContext(browser) {
  const tools = new Map()
  const ctx = {
    tools: { register: tool => { tools.set(tool.name, tool) } },
    systemPrompt: { section: () => undefined },
    effect: () => undefined,
    get: name => name === 'browser' ? browser : undefined,
  }
  return { ctx, tools }
}

function browserDouble(overrides = {}) {
  return {
    open: async () => 'session-1',
    exists: () => true,
    openUrl: async () => {},
    snapshot: async () => ({ url: 'https://example.test/', title: 'Example', truncated: false, elements: [] }),
    pageOperation: async (_session, request) => {
      if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: JSON.stringify({ url: 'https://example.test/' }) }
      if (request.operation === 'url') return { ok: true, value: JSON.stringify('https://example.test/') }
      return { ok: true, value: '1' }
    },
    ...overrides,
  }
}

test('standalone open returns the shared mutation receipt vocabulary', async () => {
  const { ctx, tools } = makeContext(browserDouble())
  apply(ctx, { surface: 'tools' })
  const exec = { agent: { id: 'open-receipt' } }
  const value = await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  assert.equal(value.ok, true)
  assert.equal(value.action, 'open')
  assert.equal(value.target, 'navigation')
  assert.equal(value.dispatch, 'ok')
  assert.equal(value.verified, true)
  assert.equal(value.pageChanged, true)
  assert.equal(value.navigated, true)
  assert.equal(value.next, 'observe')
})

test('clear returns bounded post-action readback evidence', async () => {
  const browser = browserDouble({
    clearField: async () => ({ cleared: true, method: 'input', readbackVerified: true, actualValue: '', inputType: 'text' }),
  })
  const { ctx, tools } = makeContext(browser)
  apply(ctx, { surface: 'tools' })
  const exec = { agent: { id: 'clear-readback' } }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_input').execute({ target: { by: 'css', value: '#q' }, mode: 'clear' }, exec)
  assert.equal(value.method, 'input')
  assert.equal(value.readbackVerified, true)
  assert.equal(value.valueMatches, true)
  assert.equal(value.actualValue, '')
  assert.equal(value.inputType, 'text')
})

test('execute caps oversized string results with explicit truncation evidence', async () => {
  const browser = browserDouble({
    execute: async () => ({ ok: true, value: 'x'.repeat(50_100) }),
  })
  const { ctx, tools } = makeContext(browser)
  apply(ctx, { surface: 'tools' })
  const exec = { agent: { id: 'execute-cap' } }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_execute').execute({ script: 'document.body.innerText' }, exec)
  assert.equal(value.action, 'execute')
  assert.equal(value.target, 'page')
  assert.equal(value.dispatch, 'ok')
  assert.equal(value.value.length, 50_000)
  assert.equal(value.truncated, true)
  assert.equal(value.valueChars, 50_100)
})

test('autocomplete suggestion selection accepts calendar gridcells', async () => {
  const browser = {
    a11y: async () => ({ nodes: [{ role: 'gridcell', name: '15', selector: '[data-day="15"]', states: [], rootIndex: 2 }] }),
    click: async (_session, request) => { clicked.push(request) },
  }
  const clicked = []
  const selected = await selectAutocompleteSuggestion(browser, 'session-1', '15')
  assert.deepEqual(selected, { label: '15', selector: '[data-day="15"]' })
  assert.equal(clicked[0].target.rootIndex, 2)
})


test('autocomplete falls back to visible DOM rows when a11y omits custom suggestions', async () => {
  const executeCalls = []
  const clicks = []
  const browser = {
    a11y: async () => ({ nodes: [] }),
    execute: async (_session, request) => {
      executeCalls.push(request)
      return { ok: true, value: [{ label: 'Friedrichstr.', selector: 'body > div > ul > li:nth-of-type(2)' }] }
    },
    click: async (_session, request) => { clicks.push(request) },
  }
  const selected = await selectAutocompleteSuggestion(browser, 'session-1', 'Friedrichstr.')
  assert.deepEqual(selected, { label: 'Friedrichstr.', selector: 'body > div > ul > li:nth-of-type(2)' })
  assert.equal(executeCalls.length, 1)
  assert.equal(executeCalls[0].trustedInternal, true)
  assert.deepEqual(executeCalls[0].args, ['Friedrichstr.'])
  assert.match(executeCalls[0].script, /querySelectorAll\('body \*'\)/)
  assert.ok(executeCalls[0].script.trimStart().startsWith('(() =>'))
  new Function(`return (${executeCalls[0].script})`)
  assert.equal(clicks.length, 1)
  assert.equal(clicks[0].target.by, 'css')
  assert.equal(clicks[0].target.value, 'body > div > ul > li:nth-of-type(2)')
})
