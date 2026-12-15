import './helpers/register-fixture-compat-probes.mjs'
// dsh_browser_code is the model's whole browser surface: one script batches many actions, and
// every helper goes through the same registered tool (gates, sessions, rendering) as before.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { targetArgs, prepare } from '../lib/tool-browser/code-worker.js'
import { sanitizeUnicodeText } from '../lib/tool-browser/unicode-text.js'
import { mountCodeTools as mount } from './helpers/mount-code-tools.mjs'

test('the default surface is the core tools, the loader and the code tool', async () => {
  const { tools, exec } = mount()
  for (const name of ['dsh_browser_open', 'dsh_browser_snapshot', 'dsh_browser_a11y', 'dsh_browser_state', 'dsh_browser_screenshot', 'dsh_browser_content', 'dsh_browser_scrape', 'dsh_browser_do', 'dsh_browser_wait', 'dsh_browser_find', 'dsh_browser_request_takeover', 'dsh_browser_help', 'dsh_browser_code', 'dsh_browser_load_tools']) assert.ok(tools.has(name), name)
  for (const name of ['dsh_browser_click', 'dsh_browser_input', 'dsh_browser_network', 'dsh_browser_task_start', 'dsh_browser_reference_capture', 'dsh_browser_web_fetch', 'dsh_browser_web_fetch_batch', 'dsh_browser_read_artifact']) assert.equal(tools.has(name), false, `${name} stays out of the default core`)
  const value = await tools.get('dsh_browser_load_tools').execute({ groups: ['debug'] }, exec)
  assert.ok(value.loaded.includes('dsh_browser_network') && tools.has('dsh_browser_network'))
  assert.deepEqual((await tools.get('dsh_browser_load_tools').execute({ groups: ['debug'] }, exec)).loaded, [])
  const more = await tools.get('dsh_browser_load_tools').execute({ groups: ['interaction', 'forms', 'navigation', 'fetch', 'debug', 'auth', 'reference', 'tasks', 'session', 'more'] }, exec)
  assert.ok(more.available.length > 0)
  assert.ok(tools.has('dsh_browser_click') && tools.has('dsh_browser_task_start') && tools.has('dsh_browser_reference_capture') && tools.has('dsh_browser_web_fetch') && tools.has('dsh_browser_web_fetch_batch'))
  assert.equal(tools.has('dsh_browser_read_artifact'), false)
  const { tools: all } = mount({}, { surface: 'tools' })
  for (const name of all.keys()) assert.ok(tools.has(name), `${name} is reachable by loading a group`)
  await assert.rejects(tools.get('dsh_browser_load_tools').execute({ groups: ['nope'] }, exec), /must be one of|unknown tool group/)
})

test('the code tool is browser-owned in every executor instead of stepping aside for PTC', () => {
  assert.equal(mount().options.has('dsh_browser_code'), false)
  assert.equal(mount({}, {}, { ptcRuntime: {} }).options.has('dsh_browser_code'), false)
  assert.ok(mount({}, {}, { ptcRuntime: {} }).tools.has('dsh_browser_code'))
})

test('the code tool streams logs and browser-call progress to its internal observer', async () => {
  const { tools, exec } = mount()
  const events = []
  const value = await tools.get('dsh_browser_code').execute({
    code: 'await tools.dsh_browser_open({ url: "https://example.test/", surface: "builtin" }); print("before"); await tools.dsh_browser_content({ format: "markdown" }); print("after")',
  }, { ...exec, browserCodeProgress: event => events.push(event) })
  assert.equal(value.ok, true)
  assert.deepEqual(events.filter(event => event.type === 'log').map(event => event.text), ['before', 'after'])
  assert.deepEqual(events.filter(event => event.type === 'call' && event.tool === 'dsh_browser_content').map(event => `${event.tool}:${event.status}`), ['dsh_browser_content:started', 'dsh_browser_content:ok'])
})

test('tools.* bindings return JSON values, overlap safe reads and keep actions in order', async () => {
  let active = 0
  let peak = 0
  const order = []
  const slow = name => async () => { active++; peak = Math.max(peak, active); order.push(`${name}:start`); await new Promise(r => setTimeout(r, 30)); active--; order.push(`${name}:end`); return { content: name, truncated: false } }
  const { run } = mount({ content: slow('content'), click: async () => { order.push('click'); return { clicked: true } } })
  const value = await run(`
    await tools.dsh_browser_open({ url: 'https://example.test/', surface: 'builtin' })
    const [a, b] = await Promise.all([tools.dsh_browser_content({ format: 'markdown' }), tools.dsh_browser_content({ format: 'markdown' })])
    let failed
    try { await tools.dsh_browser_nope({}) } catch (e) { failed = e.name + ':' + e.toolName }
    ({ a: typeof a, failed })
  `)
  assert.equal(value.ok, true, value.output)
  assert.match(value.output, /"a":"object"/)
  assert.match(value.output, /ToolCallError:dsh_browser_nope/)
  assert.equal(peak, 2)
})

test('the code surface keeps only the code tool plus human takeover', () => {
  const { tools, sections } = mount({}, { surface: 'code' })
  assert.deepEqual([...tools.keys()].sort(), ['dsh_browser_code', 'dsh_browser_request_takeover'])
  assert.doesNotMatch(tools.get('dsh_browser_code').description, /\d{4}-\d{2}-\d{2}/, 'static description keeps the prompt prefix cacheable')
  const guide = sections.find(section => section.name === 'tool:dsh-builtin-browser')
  assert.match(guide.text, /dsh_browser_code/)
  assert.equal(sections.some(section => section.name === 'tool:browser-human-takeover'), false, 'takeover rules stay on the tool description and challenge banners, not global systemPrompt')
  assert.match(tools.get('dsh_browser_request_takeover').description, /CAPTCHA/i)
  assert.ok(sections.some(section => section.name === 'tool:dsh-browser-reference-presentation'))
})

test('the tools surface still registers every action as its own tool', () => {
  const { tools } = mount({}, { surface: 'tools' })
  assert.ok(tools.has('dsh_browser_click') && tools.has('dsh_browser_reference_capture'))
  assert.equal(tools.has('dsh_browser_code'), false)
})

test('one code call batches open, click, type, press, read and js', async () => {
  const { calls, run } = mount()
  const value = await run(`
    await call('open', { url: 'https://example.test/', surface: 'builtin' })
    await click('Sign in')
    await type('#q', 'hello', { submit: true })
    const page = await read()
    const data = await js('1 + 1')
    print('read', page.split('\\n')[0])
    ({ data })
  `)
  assert.equal(value.ok, true, value.output)
  assert.equal(value.calls, 6)
  // Action tools also probe the page through execute to verify effects; the order of the actions is what matters.
  assert.deepEqual(calls.map(([name]) => name).filter(name => name !== 'execute'), ['openUrl', 'click', 'type', 'key', 'content'])
  assert.deepEqual(calls.find(([name]) => name === 'click')[1].target, { by: 'text', value: 'Sign in' })
  assert.equal(calls.find(([name]) => name === 'type')[1].keyEvents, false, 'scripted type keeps the legacy bulk-insert-plus-final-key behavior')
  const userExecutes = calls.filter(([name, request]) => name === 'execute' && request?.trustedInternal !== true)
  assert.match(userExecutes.at(-1)[1].script, /return \(1 \+ 1\)/)
  assert.match(value.output, /read # Example/)
  assert.match(value.output, /"data"/)
})


test('a cell stops at the browser-call limit', async () => {
  const { run } = mount()
  const clicks = Array.from({ length: 130 }, () => 'await click(\'Go\')').join('\n')
  const value = await run(`await call('open', { url: 'https://example.test/', surface: 'builtin' })\n${clicks}`)
  assert.equal(value.ok, false)
  assert.equal(value.calls, 128)
  assert.match(value.output, /128 browser-call limit/)
})

test('a detected challenge hard-stops browser automation after a mutation', async () => {
  const { run } = mount({
    detectChallenge: async () => ({ blocked: true, kind: 'captcha', reason: 'human verification', recovery: 'takeover' }),
    listTabs: async () => [{ id: 'tab-1', url: 'https://example.test/', active: true }],
  })
  const value = await run(`
    await call('open', { url: 'https://example.test/', surface: 'builtin' })
    print('continued')
  `)
  assert.equal(value.ok, false)
  assert.match(value.output, /blocked by captcha|human-verification challenge/)
  assert.doesNotMatch(value.output, /continued/)
})



test('a failed post-action tab read does not spend a pulse round-trip', async () => {
  let tabReads = 0
  const operations = []
  const { run, tools, exec } = mount({
    listTabs: async () => {
      tabReads += 1
      if (tabReads % 2 === 1) return [{ id: 'tab-1', url: 'https://example.test/', active: true }]
      throw new Error('tab read failed')
    },
    pageOperation: async (_session, request) => {
      operations.push(request.operation)
      return { ok: true, value: '1' }
    },
  })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  tabReads = 0
  operations.length = 0
  const value = await run("await click('Go')")
  assert.equal(value.ok, true, value.output)
  assert.equal(tabReads, 2)
  assert.deepEqual(operations.filter(operation => operation === 'pulse'), ['pulse'])
})

test('a document change resets the human-input baseline instead of comparing probe counters', async () => {
  let summaries = 0
  const { run } = mount({
    pageOperation: async (_session, request) => {
      if (request.operation === 'probe' && request.method === 'summary') {
        summaries += 1
        return { ok: true, value: JSON.stringify(summaries === 1
          ? { url: 'https://one.test/', probeStartedAt: 1, humanGeneration: 5 }
          : { url: 'https://two.test/', probeStartedAt: 2, humanGeneration: 0 }) }
      }
      return { ok: true, value: '1' }
    },
  })
  const value = await run(`
    await call('open', { url: 'https://two.test/', surface: 'builtin' })
    print('continued')
  `)
  assert.equal(value.ok, true, value.output)
  assert.match(value.output, /continued/)
})

test('dsh_browser_do stops before later input when a step reaches a challenge', async () => {
  let clicks = 0
  const { tools, exec } = mount({
    click: async () => { clicks += 1; return { clicked: true } },
    detectChallenge: async () => ({ blocked: true, kind: 'captcha', reason: 'human verification', recovery: 'takeover' }),
  })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_do').execute({
    steps: [{ open: 'https://example.test/challenge' }, { tap: 'Go' }],
  }, exec)
  assert.equal(value.ok, false)
  assert.equal(value.completed, 1)
  assert.equal(clicks, 0)
  assert.match(value.reason, /became blocked by captcha/)
})


test('dsh_browser_do treats an attempted input step as a possible side effect when it fails', async () => {
  const { tools, exec } = mount({
    click: async () => { throw new Error('click acknowledgement timed out') },
  })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_do').execute({ steps: [{ tap: 'Go' }] }, exec)
  assert.equal(value.ok, false)
  assert.equal(value.sideEffectMayHaveHappened, true)
})

test('dsh_browser_do stops when the challenge probe consumes the remaining batch budget', async () => {
  let clicks = 0
  const { tools, exec } = mount({
    click: async () => { clicks += 1; return { clicked: true } },
    detectChallenge: async () => { await new Promise(done => setTimeout(done, 30)); return { blocked: false } },
  })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_do').execute({ steps: [{ tap: 'Go' }], timeoutMs: 10 }, exec)
  assert.equal(value.ok, false)
  assert.equal(clicks, 0)
  assert.match(value.reason, /budget .* exhausted/)
})


test('refs printed by dsh_browser_open are directly actionable in dsh_browser_do', async () => {
  const { tools, exec, calls } = mount({
    pageOperation: async (_session, request) => {
      if (request.operation === 'url') return { ok: true, value: JSON.stringify('https://example.test/') }
      if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: JSON.stringify({}) }
      return { ok: true, value: '1' }
    },
  })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_do').execute({
    steps: [{ action: 'click', target: { ref: 1 } }],
  }, exec)
  assert.equal(value.ok, true, value.reason)
  assert.deepEqual(calls.find(([name]) => name === 'click')[1].target, { by: 'css', value: '#go' })
})

test('dsh_browser_do accepts a canonical snapshot step and refreshes refs for later steps', async () => {
  const { tools, exec, calls } = mount({
    setValue: async (_session, request) => { calls.push(['setValue', request]); return { method: 'input', value: request.value, readbackVerified: true, submitted: request.submit === true } },
    check: async (_session, request) => { calls.push(['check', request]); return { checked: request.checked !== false } },
    selectOption: async (_session, request) => { calls.push(['selectOption', request]); return { value: 'option-value', text: 'Option text' } },
    clearField: async (_session, request) => { calls.push(['clearField', request]); return { cleared: true, method: 'input', readbackVerified: true, actualValue: '' } },
    pageOperation: async (_session, request) => {
      if (request.operation === 'url') return { ok: true, value: JSON.stringify('https://example.test/') }
      if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: JSON.stringify({}) }
      return { ok: true, value: '1' }
    },
  })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_do').execute({
    steps: [{ action: 'snapshot' }, { action: 'click', target: { ref: 1 } }],
  }, exec)
  assert.equal(value.ok, true, value.reason)
  assert.equal(value.log[0].kind, 'snapshot')
  assert.match(value.log[0].detail, /\[1\] button: Go/)
  assert.deepEqual(calls.find(([name]) => name === 'click')[1].target, { by: 'css', value: '#go' })

  const typed = await tools.get('dsh_browser_do').execute({
    steps: [{ action: 'snapshot' }, { action: 'type', target: { ref: 1 }, text: 'abc' }],
  }, exec)
  assert.equal(typed.ok, true, typed.reason)
  assert.deepEqual(calls.find(([name]) => name === 'type')[1].target, { by: 'css', value: '#go' })

  const input = await tools.get('dsh_browser_do').execute({
    steps: [{ action: 'snapshot' }, { action: 'input', target: { ref: 1 }, value: 'abc', mode: 'replace' }],
  }, exec)
  assert.equal(input.ok, true, input.reason)
  assert.deepEqual(calls.find(([name]) => name === 'setValue')[1].target, { by: 'css', value: '#go' })

  for (const action of ['fill', 'set_value']) {
    const legacy = await tools.get('dsh_browser_do').execute({
      steps: [{ action: 'snapshot' }, { action, target: { ref: 1 }, value: 'abc' }],
    }, exec)
    assert.equal(legacy.ok, true, legacy.reason)
    assert.deepEqual([...calls].reverse().find(([name]) => name === 'setValue')[1].target, { by: 'css', value: '#go' }, `${action} remains a batch-step alias`)
  }

  const targetless = await tools.get('dsh_browser_do').execute({
    steps: [{ action: 'input', value: 'abc' }],
  }, exec)
  assert.equal(targetless.ok, true, targetless.reason)
  const typeRequest = [...calls].reverse().find(([name]) => name === 'type')[1]
  assert.equal('target' in typeRequest, false, 'a targetless canonical input defaults to insertion into the focused editable element')
  assert.equal(typeRequest.keyEvents, false)

  const submitted = await tools.get('dsh_browser_do').execute({
    steps: [{ action: 'snapshot' }, { action: 'input', target: { ref: 1 }, value: 'abc', mode: 'replace', submit: true }],
  }, exec)
  assert.equal(submitted.ok, true, submitted.reason)
  const submitRequest = [...calls].reverse().find(([name]) => name === 'setValue')[1]
  assert.equal(submitRequest.submit, true)
  assert.equal(submitted.log.at(-1).ok, true)

  const controlAliases = await tools.get('dsh_browser_do').execute({
    steps: [
      { action: 'check', target: { by: 'css', value: '#terms' }, checked: false },
      { select: { target: { by: 'css', value: '#country' }, optionIndex: 1 } },
      { clear: { target: { by: 'css', value: '#field' } } },
    ],
  }, exec)
  assert.equal(controlAliases.ok, true, controlAliases.reason)
  assert.deepEqual(calls.find(([name]) => name === 'check')[1], { target: { by: 'css', value: '#terms' }, checked: false })
  assert.deepEqual(calls.find(([name]) => name === 'selectOption')[1], { target: { by: 'css', value: '#country' }, optionIndex: 1 })
  assert.deepEqual(calls.find(([name]) => name === 'clearField')[1], { target: { by: 'css', value: '#field' } })

  const invalidBooleanSubmit = await tools.get('dsh_browser_do').execute({ steps: [{ action: 'input', target: { by: 'css', value: '#terms' }, value: true, submit: true }] }, exec)
  assert.equal(invalidBooleanSubmit.ok, false)
  assert.match(invalidBooleanSubmit.reason, /does not take submit/)

  const appended = await tools.get('dsh_browser_do').execute({ steps: [{ action: 'input', target: { by: 'css', value: '#field' }, value: 'tail', mode: 'append' }] }, exec)
  assert.equal(appended.ok, true, appended.reason)
  assert.deepEqual([...calls].reverse().find(([name]) => name === 'setValue')[1], { target: { by: 'css', value: '#field' }, value: 'tail', append: true })
})


test('dsh_browser_do refreshes refs before a ref-targeted follow-up step', async () => {
  let mutations = 0
  let fingerprints = 0
  let clicks = 0
  const { tools, exec } = mount({
    snapshot: async () => ({ url: 'https://example.test/', title: 'Example', truncated: false, mutationGeneration: mutations, elements: [{ ref: 1, kind: 'button', label: 'Go', selector: '#go', x: 1, y: 2 }] }),
    execute: async (_session, request) => {
      if (typeof request?.script === 'string' && request.script.includes('__dshOverlayProbe')) return { ok: true, value: [] }
      fingerprints += 1
      return { ok: true, value: JSON.stringify(['https://example.test/', 'Example', null, 0, 0, fingerprints, 100]) }
    },
    setValue: async (_session, request) => { mutations += 1; return { method: 'input', value: request.value, readbackVerified: true } },
    click: async () => { clicks += 1; return { clicked: true } },
    pageOperation: async (_session, request) => {
      if (request.operation === 'url') return { ok: true, value: JSON.stringify('https://example.test/') }
      if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: JSON.stringify({ url: 'https://example.test/', mutationGeneration: mutations }) }
      return { ok: true, value: '1' }
    },
  })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_do').execute({
    steps: [
      { action: 'snapshot' },
      { action: 'input', target: { by: 'css', value: '#name' }, value: 'Ada', mode: 'replace' },
      { action: 'click', target: { ref: 1 } },
    ],
  }, exec)
  assert.equal(value.ok, true, value.reason)
  assert.equal(clicks, 1)
  assert.equal(fingerprints, 4, 'the input becomes a boundary so its mutation refreshes refs before the ref-targeted click')
})

test('dsh_browser_do refreshes refs before a shorthand clear ref step', async () => {
  let mutations = 0
  let clears = 0
  let fingerprints = 0
  const { tools, exec } = mount({
    snapshot: async () => ({ url: 'https://example.test/', title: 'Example', truncated: false, mutationGeneration: mutations, elements: [{ ref: 1, kind: 'input', label: 'Name', selector: '#name', x: 1, y: 2 }] }),
    execute: async () => { fingerprints += 1; return { ok: true, value: JSON.stringify(['https://example.test/', 'Example', null, 0, 0, fingerprints, 100]) } },
    setValue: async (_session, request) => { mutations += 1; return { method: 'input', value: request.value, readbackVerified: true } },
    clearField: async () => { clears += 1; return { readbackVerified: true } },
    pageOperation: async (_session, request) => {
      if (request.operation === 'url') return { ok: true, value: JSON.stringify('https://example.test/') }
      if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: JSON.stringify({ url: 'https://example.test/', mutationGeneration: mutations }) }
      return { ok: true, value: '1' }
    },
  })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_do').execute({
    steps: [
      { action: 'snapshot' },
      { action: 'input', target: { by: 'css', value: '#other' }, value: 'Ada', mode: 'replace' },
      { clear: { ref: 1 } },
    ],
  }, exec)
  assert.equal(value.ok, true, value.reason)
  assert.equal(clears, 1)
})

test('dsh_browser_do stops when a requested input submission does not happen', async () => {
  let types = 0
  const { tools, exec } = mount({
    setValue: async () => ({ method: 'input', value: 'abc', readbackVerified: true, submitted: false }),
    type: async () => { types += 1; return { typed: true } },
  })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_do').execute({
    steps: [
      { action: 'input', target: { by: 'css', value: '#email' }, value: 'abc', mode: 'replace', submit: true },
      { action: 'input', value: 'later' },
    ],
  }, exec)
  assert.equal(value.ok, false)
  assert.equal(value.stoppedAt, 1)
  assert.equal(value.completed, 0)
  assert.equal(value.log.length, 1)
  assert.equal(value.log[0].done, false)
  assert.match(value.reason, /input mutation did not complete/)
  assert.equal(types, 0, 'a failed mutation stops the batch before later input')
})

test('dsh_browser_do warns that a submitted form may have acted when a later check fails', async () => {
  const { tools, exec } = mount({
    setValue: async () => ({ method: 'input', value: 'abc', readbackVerified: true, submitted: true }),
    pageOperation: async (_session, request) => {
      if (request.operation === 'text') return { ok: true, value: 'false' }
      if (request.operation === 'url') return { ok: true, value: JSON.stringify('https://example.test/') }
      if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: JSON.stringify({}) }
      return { ok: true, value: '1' }
    },
  })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_do').execute({
    steps: [
      { action: 'input', target: { by: 'css', value: '#email' }, value: 'abc', mode: 'replace', submit: true },
      { action: 'check', text: 'done' },
    ],
  }, exec)
  assert.equal(value.ok, false)
  assert.equal(value.sideEffectMayHaveHappened, true)
})

test('dsh_browser_do rejects an explicitly invalid input target instead of typing into focus', async () => {
  let types = 0
  const { tools, exec } = mount({ type: async () => { types += 1; return { typed: true } } })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_do').execute({
    steps: [{ action: 'input', target: { by: 'css', value: '' }, value: 'abc', mode: 'insert' }],
  }, exec)
  assert.equal(value.ok, false)
  assert.match(value.reason, /input target must be/)
  assert.equal(types, 0, 'an empty explicit target is not treated as targetless input')
})

test('dsh_browser_do returns compact post-action refs without an explicit snapshot step', async () => {
  let generation = 0
  let snapshots = 0
  const { tools, exec } = mount({
    snapshot: async () => {
      snapshots += 1
      const elements = [{ ref: 1, kind: 'button', label: 'Go', selector: '#go', x: 1, y: 2 }]
      if (snapshots > 1) elements.push({ ref: 2, kind: 'button', label: 'Go next', selector: '#go-next', x: 3, y: 4 })
      return { url: 'https://example.test/', title: 'Example', truncated: false, elements }
    },
    execute: async () => {
      generation += 1
      return { ok: true, value: JSON.stringify(['https://example.test/', 'Example', null, 0, 0, generation, 100]) }
    },
    pageOperation: async (_session, request) => {
      if (request.operation === 'url') return { ok: true, value: JSON.stringify('https://example.test/') }
      if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: JSON.stringify({}) }
      return { ok: true, value: '1' }
    },
  })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_do').execute({
    steps: [{ action: 'click', target: 'Go' }],
  }, exec)
  assert.equal(value.ok, true, value.reason)
  assert.equal(value.log[0].pageChanged, true)
  assert.equal(value.log[0].state.refs[0].ref, 2)
  assert.equal(value.log[0].state.refs[0].change, 'new')
  assert.match(value.log[0].detail, /refs e2 new button "Go next"/)
})

test('dsh_browser_do does not hoist stale refs across an explicit snapshot', async () => {
  let generation = 0
  const { tools, exec } = mount({
    execute: async () => {
      generation += 1
      return { ok: true, value: JSON.stringify(['https://example.test/', 'Example', null, 0, 0, generation, 100]) }
    },
    pageOperation: async (_session, request) => {
      if (request.operation === 'url') return { ok: true, value: JSON.stringify('https://example.test/') }
      if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: JSON.stringify({}) }
      return { ok: true, value: '1' }
    },
  })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_do').execute({
    steps: [{ action: 'click', target: 'Go' }, { action: 'snapshot' }],
  }, exec)
  assert.equal(value.ok, true, value.reason)
  assert.equal(value.log[0].pageChanged, true, 'the click still produces an effect receipt')
  assert.equal('state' in value, false, 'the explicit snapshot replaces the ref generation instead of leaving stale hoisted refs')
})

test('dsh_browser_do coalesces intermediate form-mutation probes and hoists final refs', async () => {
  let fingerprints = 0
  let urlReads = 0
  let challengeReads = 0
  let mutations = 0
  const challengePoints = []
  let snapshots = 0
  const { tools, exec } = mount({
    snapshot: async () => {
      snapshots += 1
      const label = ['Go', 'Go again', 'Go third'][Math.min(snapshots - 1, 2)]
      return { url: 'https://example.test/', title: 'Example', truncated: false, elements: [{ ref: 1, kind: 'button', label, selector: '#go', x: 1, y: 2 }] }
    },
    execute: async (_session, request) => {
      if (typeof request?.script === 'string' && request.script.includes('__dshOverlayProbe')) return { ok: true, value: [] }
      fingerprints += 1
      return { ok: true, value: JSON.stringify(['https://example.test/', 'Example', null, 0, 0, 0, 100]) }
    },
    detectChallenge: async () => { challengeReads += 1; challengePoints.push(mutations); return { blocked: false } },
    click: async () => { mutations += 1; return { clicked: true } },
    setValue: async (_session, request) => { mutations += 1; return { method: 'input', value: request.value, readbackVerified: true, submitted: request.submit === true } },
    pageOperation: async (_session, request) => {
      if (request.operation === 'url') {
        urlReads += 1
        return { ok: true, value: JSON.stringify('https://example.test/') }
      }
      if (request.operation === 'text') return { ok: true, value: 'true' }
      if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: JSON.stringify({}) }
      return { ok: true, value: '1' }
    },
  })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  fingerprints = 0
  urlReads = 0
  challengeReads = 0
  mutations = 0
  challengePoints.length = 0
  const inputs = Array.from({ length: 5 }, (_, index) => ({
    action: 'input',
    target: { by: 'css', value: `#field-${index}` },
    value: `value ${index}`,
    mode: 'replace',
  }))
  const value = await tools.get('dsh_browser_do').execute({
    steps: [...inputs, { action: 'click', target: 'Go' }],
  }, exec)
  assert.equal(value.ok, true, value.reason)
  assert.equal(fingerprints, 2, 'only the boundary click keeps before/after fingerprints')
  assert.equal(urlReads, 1, 'only the batch-entry URL lookup is needed when the effect carries the URL')
  assert.equal(challengeReads, 7, 'before each input/click plus after only the boundary click')
  assert.deepEqual(challengePoints, [0, 1, 2, 3, 4, 5, 6], 'no duplicate after-probe is inserted between intermediate inputs')
  assert.equal(value.log.length, 6)
  for (const row of value.log.slice(0, 5)) {
    assert.equal('state' in row, false, 'intermediate rows do not duplicate state.refs')
    assert.equal(row.readbackVerified, true)
  }
  assert.equal(value.log[5].state.refs[0].ref, 1)
  assert.equal(value.state.refs[0].ref, 1, 'the batch result carries the final reusable refs once')
  assert.match(value.log[5].detail, /refs e1 changed button "Go again"/)
  for (const row of value.log.slice(0, 5)) assert.doesNotMatch(row.detail, /refs e1/)

  const checked = await tools.get('dsh_browser_do').execute({
    steps: [...inputs.slice(0, 2), { action: 'check', text: 'value' }],
  }, exec)
  assert.equal(checked.ok, true, checked.reason)
  const rendered = tools.get('dsh_browser_do').output.render({}, checked)[0].text
  assert.match(rendered, /Final refs: e1 changed button "Go third"/)
  assert.equal((rendered.match(/Final refs:/g) ?? []).length, 1, 'the render prints the final refs once')
  assert.equal((rendered.match(/; refs e/g) ?? []).length, 0, 'no step detail repeats those refs')
})

test('dsh_browser_do perStepEffect keeps full receipts on intermediate steps', async () => {
  let fingerprints = 0
  let snapshots = 0
  const { tools, exec } = mount({
    snapshot: async () => {
      snapshots += 1
      const elements = [{ ref: 1, kind: 'button', label: 'Go', selector: '#go', x: 1, y: 2 }]
      if (snapshots > 1) elements.push({ ref: 2, kind: 'button', label: 'Go next', selector: '#go-next', x: 3, y: 4 })
      return { url: 'https://example.test/', title: 'Example', truncated: false, elements }
    },
    execute: async (_session, request) => {
      if (typeof request?.script === 'string' && request.script.includes('__dshOverlayProbe')) return { ok: true, value: [] }
      fingerprints += 1
      return { ok: true, value: JSON.stringify(['https://example.test/', 'Example', null, 0, 0, fingerprints, 100]) }
    },
    setValue: async (_session, request) => ({ method: 'input', value: request.value, readbackVerified: true }),
    pageOperation: async (_session, request) => {
      if (request.operation === 'url') return { ok: true, value: JSON.stringify('https://example.test/') }
      if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: JSON.stringify({}) }
      return { ok: true, value: '1' }
    },
  })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  fingerprints = 0
  const value = await tools.get('dsh_browser_do').execute({
    perStepEffect: true,
    steps: [
      { action: 'input', target: { by: 'css', value: '#one' }, value: 'one', mode: 'replace' },
      { action: 'input', target: { by: 'css', value: '#two' }, value: 'two', mode: 'replace' },
    ],
  }, exec)
  assert.equal(value.ok, true, value.reason)
  assert.equal(fingerprints, 4, 'per-step debugging keeps before/after fingerprints for both inputs')
  assert.equal(value.log[0].state.refs[0].ref, 2)
  assert.equal('state' in value.log[1], true, 'the intermediate receipt keeps its state payload in debugging mode')
})

test('dsh_browser_do does not run wait_js or scroll on a challenged page', async () => {
  let scripts = 0
  let scrolls = 0
  const { tools, exec } = mount({
    execute: async () => { scripts += 1; return { ok: true, value: 'true' } },
    scroll: async () => { scrolls += 1 },
    detectChallenge: async () => ({ blocked: true, kind: 'captcha', reason: 'human verification', recovery: 'takeover' }),
  })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const scripted = await tools.get('dsh_browser_do').execute({ steps: [{ wait_js: 'true' }] }, exec)
  const scrolled = await tools.get('dsh_browser_do').execute({ steps: [{ scroll: 100 }] }, exec)
  assert.equal(scripted.ok, false)
  assert.equal(scrolled.ok, false)
  assert.equal(scripts, 0)
  assert.equal(scrolls, 0)
})

test('a failing helper stops the script and keeps what was logged', async () => {
  const { run } = mount({ click: async () => { throw new Error('element not found') } })
  await run(`await call('open', { url: 'https://example.test/', surface: 'builtin' })`)
  const value = await run(`print('before'); await click('#missing'); print('after')`)
  assert.equal(value.ok, false)
  assert.match(value.output, /before\nError: .*element not found/)
  assert.doesNotMatch(value.output, /after/)
})

test('call() reaches any action, and the allow-list still applies inside code', async () => {
  const { run } = mount({}, { allowedActions: ['dsh_browser_open'] })
  const open = await run(`return await call('open', { url: 'https://example.test/', surface: 'builtin' })`)
  assert.equal(open.ok, true, open.output)
  const refused = await run(`await click('Buy')`)
  assert.equal(refused.ok, false)
  assert.match(refused.output, /restricted by the plugin configuration/)
  const unknown = await run(`await call('teleport')`)
  assert.match(unknown.output, /unknown browser action "teleport"/)
})

test('legacy action allowlists admit the matching scripted input helpers', async () => {
  const { run } = mount({
    fillForm: async () => ({ fields: [{ ok: true, target: '#email' }], submitted: false }),
    setValue: async () => ({ method: 'input', value: 'abc' }),
  }, { allowedActions: ['dsh_browser_open', 'dsh_browser_type', 'dsh_browser_fill', 'dsh_browser_set_value'] })
  assert.equal((await run(`await call('open', { url: 'https://example.test/', surface: 'builtin' })`)).ok, true)
  for (const code of [
    `await type('#q', 'abc')`,
    `await type_text('abc')`,
    `await fill_input('#q', 'abc')`,
    `await fill([{ selector: '#email', value: 'a@example.test' }])`,
  ]) {
    const value = await run(code)
    assert.equal(value.ok, true, `${code}: ${value.output}`)
  }
})

test('the REPL keeps variables across calls and prints the last expression', async () => {
  const { run } = mount()
  assert.equal((await run('const items = [1, 2, 3]\nfunction double(x) { return x * 2 }')).ok, true)
  const value = await run('items.map(double)')
  assert.equal(value.ok, true, value.output)
  assert.equal(value.output, '[2,4,6]')
})

test('the REPL awaits a whole-cell async IIFE and prints its value', async () => {
  const { run } = mount()
  const value = await run('(async () => {\n  const answer = await Promise.resolve(42)\n  return answer\n})()')
  assert.equal(value.ok, true, value.output)
  assert.equal(value.output, '42')
})

test('the REPL exposes standard timer globals', async () => {
  const { run } = mount()
  const value = await run('(async () => {\n  const timeout = setTimeout(() => { throw new Error("must be cleared") }, 1)\n  clearTimeout(timeout)\n  const interval = setInterval(() => {}, 1000)\n  clearInterval(interval)\n  await new Promise(resolve => setTimeout(resolve, 5))\n  return "ready"\n})()')
  assert.equal(value.ok, true, value.output)
  assert.equal(value.output, 'ready')
})

test('the output cap keeps its UTF-16 budget without splitting emoji', async () => {
  const { run } = mount()
  const value = await run(`print('😀'.repeat(7000))`)
  assert.equal(value.ok, true, value.output)
  assert.match(value.output, /\[output truncated at 12000 chars/)
  assert.equal(value.output.length <= 12000, true, `output length was ${value.output.length}`)
  assert.equal(sanitizeUnicodeText(value.output), value.output)
})

test('the REPL persists destructured bindings, hoisted functions and multiline template literals', async () => {
  const { run } = mount()
  const first = await run(`
    const hoisted = twice(21)
    function twice(n) { return n * 2 }
    const [firstItem, secondItem] = [10, 20]
    const { title: heading = 'fallback', nested: { count } } = { title: 'ok', nested: { count: 3 } }
    const tpl = \`
const notADecl = 1
return notAReturn
\`
    ({ hoisted, firstItem, secondItem, heading, count })
  `)
  assert.equal(first.ok, true, first.output)
  assert.match(first.output, /"hoisted":42/)
  const second = await run('[twice(3), firstItem + secondItem, heading, count, tpl.includes("return notAReturn")]')
  assert.equal(second.ok, true, second.output)
  assert.equal(second.output, '[6,30,"ok",3,true]')
})

test('repeated sleeps in a cell print one hint toward the wait helpers, and the count restarts each cell', async () => {
  const { tools } = mount()
  const code = tools.get('dsh_browser_code')
  const exec = { agent: { id: 'sleep-hint-owner' } }
  const quiet = await code.execute({ code: 'await sleep(1)\nawait sleep(1)\nprint("two")' }, exec)
  assert.equal(quiet.output, 'two')
  const loop = await code.execute({ code: 'for (let i = 0; i < 5; i++) await sleep(1)\nprint("five")' }, exec)
  assert.equal(loop.ok, true, loop.output)
  assert.equal(loop.output.match(/\[hint\] sleep\(\) called 3 times in this cell/g)?.length, 1, loop.output)
  assert.match(loop.output, /wait_until\(expr\)/)
  assert.match(loop.output, /five$/)
  const again = await code.execute({ code: 'await sleep(1)\nprint("one")' }, exec)
  assert.equal(again.output, 'one')
})

test('a busy-loop cell returns at its soft deadline and keeps running as a continuation', async () => {
  const { tools } = mount()
  const code = tools.get('dsh_browser_code')
  const exec = { agent: { id: 'deadline-owner' } }
  await code.execute({ code: 'const kept = 1' }, exec)
  const started = Date.now()
  const value = await code.execute({ code: 'await sleep(10)\nwhile (true) {}', timeoutMs: 1000 }, exec)
  assert.ok(Date.now() - started < 5000, 'the host event loop stayed free')
  assert.equal(value.ok, true)
  assert.match(value.output, /reached its 1000ms soft deadline but is still running/)
  await assert.rejects(code.execute({ code: 'typeof kept' }, exec), /previous cell is still running/)
})

test('a cell cancelled mid-execution returns everything already printed', async () => {
  const { tools } = mount()
  const code = tools.get('dsh_browser_code')
  const execBase = { agent: { id: 'mid-cancel-owner' } }
  // Warm up the worker so cancellation happens after cell execution starts.
  assert.equal((await code.execute({ code: '1' }, execBase)).ok, true)
  const controller = new AbortController()
  const running = code.execute(
    { code: 'print("partial-finding"); await sleep(5000); print("never")' },
    { ...execBase, signal: controller.signal },
  )
  await new Promise(done => setTimeout(done, 120))
  controller.abort()
  const result = await running
  assert.equal(result.ok, false)
  assert.match(result.output, /partial-finding/)
  assert.match(result.output, /cell cancelled; the REPL was restarted/)
  assert.doesNotMatch(result.output, /never/)
})

test('read-only calls overlap at most 10 at a time, and actions wait for them and hold back later reads', async () => {
  let active = 0
  let peak = 0
  const order = []
  const { run } = mount({
    content: async () => { active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 20)); active--; order.push('read'); return { content: 'x', truncated: false } },
    click: async () => { order.push(`click@${active}`); await new Promise(r => setTimeout(r, 20)); order.push('clicked'); return { clicked: true } },
  })
  const value = await run(`
    await tools.dsh_browser_open({ url: 'https://example.test/', surface: 'builtin' })
    const reads = Array.from({ length: 15 }, () => tools.dsh_browser_content({ format: 'markdown' }))
    const click = tools.dsh_browser_click({ target: { by: 'css', value: '#go' } })
    const after = tools.dsh_browser_content({ format: 'markdown' })
    await Promise.all([...reads, click, after])
  `)
  assert.equal(value.ok, true, value.output)
  assert.equal(peak, 10)
  assert.deepEqual(order.slice(15), ['click@0', 'clicked', 'read'])
  assert.equal(value.calls, 18)
  assert.ok(value.trace.every(entry => entry.status === 'ok'))
})

test('a failing helper throws ToolCallError with the tool name and error code', async () => {
  const { run } = mount({ click: async () => { throw Object.assign(new Error('element not found'), { code: 'BROWSER_TARGET_NOT_FOUND' }) } })
  await run(`await call('open', { url: 'https://example.test/', surface: 'builtin' })`)
  const caught = await run(`let seen
try { await click('#missing') } catch (e) { seen = [e instanceof ToolCallError, e.toolName, e.code].join(' ') }
seen`)
  assert.equal(caught.output, 'true dsh_browser_click BROWSER_TARGET_NOT_FOUND')
  const thrown = await run(`await tools.dsh_browser_click({ target: { by: 'css', value: '#missing' } })`)
  assert.equal(thrown.ok, false)
  assert.match(thrown.output, /Error: ToolCallError \(dsh_browser_click\): .*element not found/)
  assert.deepEqual(thrown.trace.map(entry => [entry.tool, entry.status]), [['dsh_browser_click', 'error']])
})

test('a cell past its soft deadline continues, preserves variables, and an empty cell collects it', async () => {
  const { tools } = mount()
  const code = tools.get('dsh_browser_code')
  const exec = { agent: { id: 'continuation-owner' } }
  const first = await code.execute({
    code: `const heldValue = 42\nprint('before-wait')\nawait sleep(1300)\nprint('after-wait')\nheldValue`,
    timeoutMs: 1000,
  }, exec)
  assert.equal(first.ok, true)
  assert.match(first.output, /before-wait/)
  assert.doesNotMatch(first.output, /after-wait/)
  assert.match(first.output, /empty code string to collect the rest/)
  const collected = await code.execute({ code: '' }, exec)
  assert.equal(collected.ok, true)
  assert.match(collected.output, /before-wait/)
  assert.match(collected.output, /after-wait/)
  assert.match(collected.output, /42/)
  assert.equal((await code.execute({ code: 'heldValue' }, exec)).output, '42')
})

test('cancelling after the soft deadline hard-stops the continuing cell', async () => {
  const { tools } = mount()
  const code = tools.get('dsh_browser_code')
  const controller = new AbortController()
  const exec = { agent: { id: 'continuation-cancel-owner' }, signal: controller.signal }
  const first = await code.execute({
    code: `const discardedState = 7\nprint('before-loop')\nwhile (true) {}`,
    timeoutMs: 1000,
  }, exec)
  assert.equal(first.ok, true)
  assert.match(first.output, /soft deadline but is still running/)
  controller.abort()
  const collected = await code.execute({ code: '' }, { agent: exec.agent })
  assert.equal(collected.ok, false)
  assert.match(collected.output, /before-loop/)
  assert.match(collected.output, /cell cancelled; the REPL was restarted/)
  const restarted = await code.execute({ code: 'typeof discardedState' }, { agent: exec.agent })
  assert.equal(restarted.output, 'undefined')
})

test('a cell past its deadline keeps its output and reports the calls it completed', async () => {
  const { tools } = mount()
  const value = await tools.get('dsh_browser_code').execute({
    code: `await call('open', { url: 'https://example.test/', surface: 'builtin' }); print('opened'); await click('Go'); await sleep(5000)`,
    timeoutMs: 1000,
  }, { agent: { id: 'deadline-trace-owner' } })
  assert.equal(value.ok, true)
  assert.match(value.output, /opened/)
  assert.match(value.output, /reached its 1000ms soft deadline/)
  assert.deepEqual(value.trace.map(entry => [entry.tool, entry.status]), [['dsh_browser_open', 'ok'], ['dsh_browser_click', 'ok']])
})

test('a cancelled cell waits for its in-flight action and survives DSH replacing the aborted content', async () => {
  let clickDone = false
  const { tools } = mount({ click: async () => { await new Promise(r => setTimeout(r, 300)); clickDone = true; return { clicked: true } } })
  const code = tools.get('dsh_browser_code')
  const execBase = { agent: { id: 'cancel-trace-owner' } }
  assert.equal((await code.execute({ code: `await call('open', { url: 'https://example.test/', surface: 'builtin' })` }, execBase)).ok, true)
  const controller = new AbortController()
  const exec = { ...execBase, callId: 'call-cancelled', signal: controller.signal }
  const running = code.execute({ code: `print('before-click'); await click('Go'); print('never')` }, exec)
  await new Promise(done => setTimeout(done, 120))
  controller.abort()
  const result = await running
  assert.equal(clickDone, true, 'the cell returned only after its action settled')
  assert.deepEqual(result.trace.map(entry => [entry.tool, entry.status]), [['dsh_browser_click', 'ok']])
  assert.doesNotMatch(result.output, /never/)
  // DSH turns a cancelled call's content into "tool call aborted"; the finalizer restores the cell's own.
  const aborted = { isError: true, content: [{ type: 'text', text: 'Error: tool call aborted' }] }
  const content = code.finalizeContent(exec, aborted)
  assert.match(content[0].text, /before-click\nError: cell cancelled; the REPL was restarted/)
  assert.match(content[0].text, /Calls this cell made: click ok\./)
  assert.equal(code.finalizeContent(exec, aborted), undefined)
  assert.equal(code.finalizeContent({ callId: 'call-finished' }, aborted), undefined)
})

test('concurrent cells for the same task run serially without hanging', async () => {
  const { tools } = mount()
  const code = tools.get('dsh_browser_code')
  const exec = { agent: { id: 'serial-owner' } }
  const [first, second] = await Promise.all([
    code.execute({ code: 'await sleep(80); const seq = 1; seq' }, exec),
    code.execute({ code: 'seq + 1' }, exec),
  ])
  assert.equal(first.ok, true, first.output)
  assert.equal(first.output, '1')
  assert.equal(second.ok, true, second.output)
  assert.equal(second.output, '2')
})

test('an already cancelled call runs no browser action', async () => {
  const { tools, calls } = mount()
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(tools.get('dsh_browser_code').execute({ code: "await click('Buy')" }, { agent: { id: 'code-owner' }, signal: controller.signal }))
  assert.equal(calls.some(([name]) => name === 'click'), false)
})

test('fill throws when a field fails, so later steps do not run', async () => {
  const { run } = mount({ fillForm: async () => ({ fields: [{ ok: false, target: '#email', error: 'not found' }], submitted: false }) })
  await run(`await call('open', { url: 'https://example.test/', surface: 'builtin' })`)
  const value = await run(`await fill([{ selector: '#email', value: 'a@b.c' }])\nprint('submitted')`)
  assert.equal(value.ok, false)
  assert.match(value.output, /fill: 1 field\(s\) failed: #email: not found/)
  assert.doesNotMatch(value.output, /submitted/)
})

test('scroll(x, y, dy) targets the scrollable container at (x, y) and type rejects object without text', async () => {
  const scripts = []
  const { run } = mount({
    execute: async (_session, request) => { scripts.push(request.script); return { ok: true, value: JSON.stringify('Scrolled element.') } },
  })
  await run(`await call('open', { url: 'https://example.test/', surface: 'builtin' })`)
  const scrolled = await run('await scroll(120, 240, 300)')
  assert.equal(scrolled.ok, true, scrolled.output)
  const actionScripts = scripts.filter(script => !script.includes('__dshProbe') && !script.includes('__dsh_agent_cursor__'))
  assert.match(actionScripts.at(-1), /elementFromPoint\(120, 240\)/)
  assert.match(actionScripts.at(-1), /top: 300/)
  const badType = await run('await type({ css: "#q" })')
  assert.equal(badType.ok, false)
  assert.match(badType.output, /text must be a string when target is an object/)
})

test('js() returns page strings exactly, even when they look like JSON numbers', async () => {
  const { run } = mount({ execute: async () => ({ ok: true, value: JSON.stringify('9007199254740993') }) })
  await run(`await call('open', { url: 'https://example.test/', surface: 'builtin' })`)
  const value = await run(`const id = await js('document.body.dataset.id')\n[typeof id, id]`)
  assert.equal(value.output, '["string","9007199254740993"]')
})

test('js() treats an expression with nested returns as an expression', async () => {
  const scripts = []
  const { run } = mount({ execute: async (_session, request) => { scripts.push(request.script); return { ok: true, value: '[2,4]' } } })
  await run(`await call('open', { url: 'https://example.test/', surface: 'builtin' })`)
  const value = await run('await js("[1,2].map(x => { return x * 2 })")')
  assert.equal(value.output, '[2,4]')
  assert.match(scripts.filter(script => !script.includes('__dshProbe') && !script.includes('__dsh_agent_cursor__')).at(-1), /return \(\[1,2\]\.map/)
})

test('a call cancelled while its REPL starts runs no browser action', async () => {
  const { tools, calls } = mount()
  const controller = new AbortController()
  const pending = tools.get('dsh_browser_code').execute({ code: "await click('Buy')" }, { agent: { id: 'fresh-owner' }, signal: controller.signal })
  controller.abort()
  await assert.rejects(pending)
  await new Promise(done => setTimeout(done, 300))
  assert.equal(calls.some(([name]) => name === 'click'), false)
})

test('the REPL that replaces a hard-cancelled one keeps its variables', async () => {
  const { tools } = mount()
  const code = tools.get('dsh_browser_code')
  const exec = { agent: { id: 'replace-owner' } }
  const controller = new AbortController()
  const killed = code.execute({ code: 'while (true) {}' }, { ...exec, signal: controller.signal })
  setTimeout(() => controller.abort(), 100).unref?.()
  const stopped = await killed
  assert.equal(stopped.ok, false)
  assert.match(stopped.output, /cell cancelled; the REPL was restarted/)
  await code.execute({ code: 'const fresh = 7' }, exec)
  await new Promise(done => setTimeout(done, 200))
  assert.equal((await code.execute({ code: 'fresh' }, exec)).output, '7')
})


test('host-runtime mistakes return exact corrective guidance', async () => {
  const { run } = mount()
  const page = await run('page.evaluate(() => document.title)')
  assert.equal(page.ok, false)
  assert.match(page.output, /no page object/)
  assert.match(page.output, /evaluate_page\("/)
  const win = await run('window.location.href')
  assert.equal(win.ok, false)
  assert.match(win.output, /window exists only inside the string/)
  const fn = await run('await evaluate_page(() => document.title)')
  assert.equal(fn.ok, false)
  assert.match(fn.output, /expects the page JavaScript as a string/)
})

test('Object.keys(tools) exposes the registered browser bindings', async () => {
  const { run } = mount()
  const value = await run('Object.keys(tools).filter(name => name === "dsh_browser_open").length')
  assert.equal(value.output, '1')
})

test('write_artifact writes bounded task deliverables inside the workspace', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-artifact-workspace-'))
  const { tools } = mount()
  const exec = { agent: { id: 'artifact-owner', session: { header: { cwd: workspace } } } }
  const value = await tools.get('dsh_browser_code').execute({ code: 'await write_artifact("deliverables/result.json", { rows: [1, 2] }); "done"' }, exec)
  assert.equal(value.ok, true, value.output)
  assert.match(readFileSync(join(workspace, 'deliverables', 'result.json'), 'utf8'), /"rows": \[/)
  const escape = await tools.get('dsh_browser_code').execute({ code: 'await write_artifact("../outside.txt", "bad")' }, exec)
  assert.equal(escape.ok, false)
  assert.match(escape.output, /inside the task workspace/)
})


test('cells become REPL cells: declarations persist and the last expression is the value', () => {
  const vars = prepare('const a = 1\nlet b = 2\na + b')
  assert.match(vars, /var a = 1/)
  assert.match(vars, /var b = 2/)
  assert.match(vars, /return \(a \+ b\)/)
  assert.match(vars, /globalThis\.a = a/)
  assert.match(vars, /globalThis\.b = b/)
  const fn = prepare('async function f() {\n  return 1\n}')
  assert.match(fn, /globalThis\.f = f;/)
  assert.match(fn, /async function f\(\)/)
  assert.equal(prepare('if (x) {\n  y()\n}'), 'if (x) {\n  y()\n}')
  assert.equal(prepare('return 5'), 'return 5')
})

test('string targets map to text, CSS or XPath locators', () => {
  assert.deepEqual(targetArgs('Sign in'), { target: { by: 'text', value: 'Sign in' } })
  assert.deepEqual(targetArgs('#email'), { target: { by: 'css', value: '#email' } })
  assert.deepEqual(targetArgs('input[name=q]'), { target: { by: 'css', value: 'input[name=q]' } })
  assert.deepEqual(targetArgs('button'), { target: { by: 'css', value: 'button' } })
  assert.deepEqual(targetArgs('Button text here'), { target: { by: 'text', value: 'Button text here' } })
  assert.deepEqual(targetArgs('select all'), { target: { by: 'text', value: 'select all' } })
  assert.deepEqual(targetArgs('ul > li'), { target: { by: 'css', value: 'ul > li' } })
  assert.deepEqual(targetArgs('//a[1]'), { target: { by: 'xpath', value: '//a[1]' } })
  assert.deepEqual(targetArgs({ css: '.item', index: 2 }), { target: { by: 'css', value: '.item', index: 2 } })
  assert.deepEqual(targetArgs({ x: 5, y: 6 }), { x: 5, y: 6 })
  assert.deepEqual(targetArgs('e12'), { target: { ref: 12 } })
  assert.deepEqual(targetArgs('ref=e3'), { target: { ref: 3 } })
  assert.deepEqual(targetArgs('@3'), { target: { ref: 3 } })
  assert.deepEqual(targetArgs('[ref=3]'), { target: { ref: 3 } })
  assert.deepEqual(targetArgs('[ e3 ]'), { target: { ref: 3 } })
  assert.deepEqual(targetArgs({ ref: 4 }), { target: { ref: 4 } })
})
