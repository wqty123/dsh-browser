import './helpers/register-fixture-compat-probes.mjs'
// Drive the registered tools for real, because nothing did.
//
// This file exists because of a specific escape. The provider computed a `selector` for every
// accessibility node, the output schema declared it, the renderer would print it, and the
// shared type carried it — and the tool still showed nothing, because the a11y execute
// rebuilds each node as an explicit allow-list of fields and that list did not include it.
//
// All 134 tests passed throughout: none of them imports lib/tool-browser and calls a tool, so
// a field dropped between the provider and the renderer was invisible to every one of them.
// These call execute() and assert on what it hands on.
import { test } from 'node:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

import { apply } from '../lib/tool-browser/index.js'
import { internals, liveStates } from '../lib/tool-browser/state.js'

/**
 * A context just complete enough for apply() to register its tools.
 *
 * Deliberately not a mock library: the surface is small, and writing it out makes clear what
 * the tool layer actually depends on.
 * @param services - name -> service, for `ctx.get()`.
 * @returns the fake context and the registered tools keyed by name.
 */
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

/** Present one structured-scrape result through the fixed page-operation port. */
function scrapeCarrier(result, observe) {
  return {
    scrape: async (_session, request) => {
      observe?.(request)
      return typeof result === 'function' ? await result(request) : result
    },
  }
}
/**
 * A browser double shaped like the provider's real result, selector included.
 * @param overrides - extra or replacement members.
 * @returns the double.
 */

function fakeBrowser(overrides = {}) {
  return {
    open: async () => 'session-1',
    session: () => 'session-1',
    exists: () => true,
    openUrl: async () => {},
    a11y: async () => ({
      url: 'https://example.com/',
      title: 'Example Domain',
      count: 1,
      truncated: false,
      nodes: [
        {
          ref: 1, role: 'button', name: 'Probe Button', value: null,
          states: ['enabled'], depth: 0, tag: 'button', x: 10, y: 20, selector: '#probe-btn',
        },
      ],
    }),
    snapshot: async () => ({
      url: 'https://example.com/',
      title: 'Example Domain',
      truncated: false,
      elements: [{ ref: 1, kind: 'button', label: 'Probe Button', selector: '#probe-btn', x: 10, y: 20 }],
    }),
    ...overrides,
  }
}

/**
 * Run one tool and return its value.
 * @param tools - the registry from makeContext.
 * @param name - the tool to run.
 * @returns whatever execute resolved to.
 */
async function run(tools, name) {
  const tool = tools.get(name)
  assert.ok(tool !== undefined, `${name} is registered`)
  return await tool.execute({}, { task: 'test' })
}

async function open(tools) {
  await tools.get('dsh_browser_open').execute(
    { url: 'https://example.com/', surface: 'builtin' }, { task: 'test' },
  )
}

test('the prompt section coexists with another browser plugin in either registration order', () => {
  for (const siblingFirst of [true, false]) {
    const { ctx, tools } = makeContext()
    const sections = new Set(siblingFirst ? ['tool:browser'] : [])
    ctx.systemPrompt.section = ({ name }) => {
      assert.equal(sections.has(name), false, 'prompt section identity is unique')
      sections.add(name)
    }
    apply(ctx, { surface: 'tools' })
    if (!siblingFirst) ctx.systemPrompt.section({ name: 'tool:browser' })
    assert.deepEqual([...sections].sort(), ['tool:browser', 'tool:dsh-browser-reference-presentation', 'tool:dsh-builtin-browser'])
    assert.ok(tools.has('dsh_browser_open'), 'tool registration completes')
  }
})

test('default core and tools system prompts stay minimal while tool descriptions retain key behaviours', async () => {
  const { ctx, tools } = makeContext()
  const sections = []
  ctx.systemPrompt.section = section => { sections.push(section) }
  apply(ctx, {})
  assert.deepEqual(sections.map(s => s.name).sort(), ['tool:dsh-browser-reference-presentation', 'tool:dsh-builtin-browser'])
  const guide = sections.find(s => s.name === 'tool:dsh-builtin-browser')
  assert.ok(guide.text.length < 400, `core routing guide should stay compact (got ${guide.text.length} chars)`)
  assert.match(guide.text, /dsh_browser_do/)
  assert.match(guide.text, /dsh_browser_code/)
  assert.match(guide.text, /dsh_browser_load_tools/)
  assert.equal(sections.some(s => /Never attempt automatic CAPTCHA/i.test(s.text)), false, 'takeover guidance must not leak globally')
  const loaderDescription = tools.get('dsh_browser_load_tools').description
  // The cap scales with the group count: ten short summaries still fit well under it.
  assert.ok(loaderDescription.length < 600, `group-loader description stays compact (${loaderDescription.length} chars)`)
  assert.ok(!loaderDescription.includes('dsh_browser_click'), 'group loader summarizes instead of listing every tool')
  assert.match(tools.get('dsh_browser_request_takeover').description, /CAPTCHA/i, 'takeover guidance lives on the takeover tool')
  // Key behaviours moved out of global systemPrompt must live on the tools that own them.
  assert.match(tools.get('dsh_browser_code').description, /already printed/i, 'code tool keeps partial-output guidance')
  assert.match(tools.get('dsh_browser_do').description, /cancelled or timed-out run still reports/i, 'do tool keeps partial-step guidance')
  await tools.get('dsh_browser_load_tools').execute({ groups: ['debug'] }, { task: 'test' })
  assert.match(tools.get('dsh_browser_challenge').description, /sitemap/i, 'challenge tool keeps fallback-route guidance')
  assert.match(tools.get('dsh_browser_challenge').description, /tied to its source/i, 'challenge tool keeps source-attribution guidance')
  assert.match(tools.get('dsh_browser_open').description, /CHALLENGE banner.*sitemap/i, 'open tool points blocked pages to fallback routes')

  const toolsCtx = makeContext()
  const toolsSections = []
  toolsCtx.ctx.systemPrompt.section = section => { toolsSections.push(section) }
  apply(toolsCtx.ctx, { surface: 'tools' })
  const toolsGuide = toolsSections.find(s => s.name === 'tool:dsh-builtin-browser')
  assert.ok(toolsGuide.text.length < 400, `tools routing guide should stay compact (got ${toolsGuide.text.length} chars)`)
  for (const name of ['dsh_browser_input', 'dsh_browser_scrape', 'dsh_browser_do', 'dsh_browser_assert']) {
    assert.ok(toolsGuide.text.includes(name), `tools routing guide retains ${name}`)
  }
})

test('dsh_browser_wait forwards its conditions and renders met/missing evidence', async () => {
  let request
  const browser = fakeBrowser({
    waitFor: async (_session, value) => {
      request = value
      return {
        ready: false,
        reason: 'text "Done" did not appear',
        satisfied: ['url matched "https://example.com/"'],
        missing: ['text "Done" did not appear'],
        conditions: [{ kind: 'text', expected: 'Done', satisfied: false, actual: 'absent' }],
      }
    },
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, {})
  await open(tools)
  const value = await tools.get('dsh_browser_wait').execute({
    text: 'Done', textGone: 'Loading', url: 'https://example.com/', selector: '#done', timeMs: 500, match: 'any', loaded: false, timeoutMs: 1000,
  }, { task: 'test' })
  assert.deepEqual(request, { timeoutMs: 1000, url: 'https://example.com/', selector: '#done', text: 'Done', textGone: 'Loading', timeMs: 500, match: 'any', loaded: false })
  assert.deepEqual(value.missing, ['text "Done" did not appear'])
  assert.match(tools.get('dsh_browser_wait').output.render({}, value)[0].text, /Wait timed out: text "Done" did not appear/)
})

test('load_tools explains gated tools instead of pretending they loaded', async () => {
  const { ctx, tools } = makeContext()
  apply(ctx, { surface: 'core' })
  const result = await tools.get('dsh_browser_load_tools').execute({ groups: ['more', 'session', 'auth', 'reference', 'tasks'] }, { task: 'test' })
  const execute = result.unavailable.find(row => row.name === 'dsh_browser_execute')
  assert.equal(execute.reasons, 'execute-gate-off')
  assert.match(execute.hint, /allowExecute/)
  assert.equal(result.available.includes('dsh_browser_execute'), false)
  assert.equal(tools.has('dsh_browser_task_start'), true)
  assert.equal(result.available.includes('dsh_browser_auth'), true)
})

test('reference guidance distinguishes tool-only capture storage from chat capsules', () => {
  const { ctx, tools } = makeContext()
  const sections = []
  ctx.systemPrompt.section = section => { sections.push(section) }
  apply(ctx, { surface: 'tools' })
  const guidance = sections.find(section => section.name === 'tool:dsh-browser-reference-presentation')
  assert.match(guidance.text, /Do not repeat.*source\/citation links/u)
  const capture = tools.get('dsh_browser_reference_capture')
  const list = tools.get('dsh_browser_reference_list')
  assert.match(capture.description, /Tool-only captures are stored for later dsh_browser_reference_reveal or export and do not create a chat capsule/u)
  assert.match(capture.description, /do not emit dsh-browser-ref: URIs, reference markers, or synthetic source links/u)
  assert.match(list.description, /do not repeat reference URIs/u)
  const reference = { referenceId: 'ref-1', title: 'Test', pageUrl: 'https://example.com/', capturedAt: 'now', parts: [], failures: [] }
  const captured = capture.output.render({}, { ...reference, ok: true })[0].text
  const listed = list.output.render({}, { references: [reference] })[0].text
  assert.match(captured, /Stored in the reference library for dsh_browser_reference_reveal or export \(tool-only captures do not create a chat capsule\)/u)
  assert.match(captured, /Do not emit dsh-browser-ref: URIs or reference markers/u)
  assert.match(listed, /not a reply link/u)
  for (const text of [captured, listed]) assert.doesNotMatch(text, /Cite it|dsh-browser-ref:ref-1|\]\(/u)
  assert.match(capture.output.render({}, { ok: false, failures: [{ kind: 'text', reason: 'empty-text' }] })[0].text, /Nothing was captured/u)
  assert.match(list.output.render({}, { references: [] })[0].text, /No browser references/u)
})

test('dsh_browser_scrape reports required-field and type validation coverage', async () => {
  const browser = fakeBrowser(scrapeCarrier({
    count: 2,
    items: [
      { title: 'Complete', url: 'https://example.com/a' },
      { title: '', url: 'not-a-url' },
    ],
  }))
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  await open(tools)
  const result = await tools.get('dsh_browser_scrape').execute({
    item: '.card', fields: { title: 'h2', url: 'a@href' }, required: ['title'], validate: { url: 'url' },
  }, { task: 'test' })
  assert.equal(result.validation.complete, false)
  assert.deepEqual(result.validation.coverage, {
    title: { present: 1, missing: 1 },
    url: { present: 2, missing: 0 },
  })
  assert.deepEqual(result.validation.errors, [
    { index: 1, field: 'title', reason: 'missing' },
    { index: 1, field: 'url', reason: 'expected-url' },
  ])
  const rendered = tools.get('dsh_browser_scrape').output.render({}, result)[0].text
  assert.match(rendered, /validation: incomplete/u)
  assert.match(rendered, /"field":"title".*"reason":"missing"/u)
  assert.match(rendered, /"field":"url".*"reason":"expected-url"/u)
  const complete = await tools.get('dsh_browser_scrape').execute({ item: '.card', fields: {}, required: ['url'], validate: { url: 'url' } }, { task: 'test' })
  assert.equal(complete.validation.complete, false, 'the second fixture row still has an invalid URL')
  const inherited = await tools.get('dsh_browser_scrape').execute({ item: '.card', fields: {}, required: ['constructor'] }, { task: 'test' })
  assert.equal(inherited.validation.coverage.constructor.present, 0)
  const browserComplete = fakeBrowser(scrapeCarrier({ count: 1, items: [{ title: 'Complete', price: '12.5', inStock: 'true', url: 'https://example.com/a' }] }))
  const completeCtx = makeContext({ browser: browserComplete })
  apply(completeCtx.ctx, { surface: 'tools' })
  await open(completeCtx.tools)
  const clean = await completeCtx.tools.get('dsh_browser_scrape').execute({ item: '.card', fields: {}, required: ['title'], validate: { title: 'string', price: 'number', inStock: 'boolean', url: 'url' } }, { task: 'test' })
  assert.equal(clean.validation.complete, true)
  await assert.rejects(
    tools.get('dsh_browser_scrape').execute({ item: '.card', fields: {}, validate: { title: 'numbre' } }, { task: 'test' }),
    /validate\.title must be/u,
  )
})


test('checkout evidence uses the carrier-authoritative origin instead of page-controlled text', async () => {
  const browser = fakeBrowser({
    pageEpoch: async () => ({ frameId: 'frame-1', loaderId: 'loader-1', url: 'https://merchant.example/pay' }),
    pageOperation: async (_session, request) => {
      if (request.operation === 'install') return { ok: true, value: '15' }
      if (request.operation === 'probe' && request.method === 'checkoutEvidence') return { ok: true, value: JSON.stringify({
        status: 'payment', exactOrigin: 'https://trusted.example', merchant: 'trusted.example', title: 'Pay',
        totals: ['Total $42.00'], cardFields: [{ kind: 'number', x: 1, y: 2 }], paymentButtons: [{ label: 'Pay now', x: 3, y: 4 }],
        checkoutButtons: [], riskSignals: [], evidence: ['1 payment field(s)'],
      }) }
      throw new Error('unexpected page operation')
    },
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  await open(tools)
  const report = await tools.get('dsh_browser_checkout_evidence').execute({}, { task: 'test' })
  assert.equal(report.exactOrigin, 'https://merchant.example')
  assert.equal(report.merchant, 'merchant.example')
  const rendered = tools.get('dsh_browser_checkout_evidence').output.render({}, report)[0].text
  assert.match(rendered, /number@1,2/u)
  assert.match(rendered, /Pay now@3,4/u)
  assert.match(rendered, /evidence: 1 payment field/u)
})


test('checkout evidence refuses to mix evidence across a redirect', async () => {
  let epochs = 0
  const browser = fakeBrowser({
    pageEpoch: async () => ({ frameId: 'frame-1', loaderId: 'loader-1', url: `https://${epochs++ % 2 === 0 ? 'one' : 'two'}.example/pay` }),
    pageOperation: async (_session, request) => {
      if (request.operation === 'install') return { ok: true, value: '15' }
      if (request.operation === 'probe' && request.method === 'checkoutEvidence') return { ok: true, value: JSON.stringify({
        status: 'payment', exactOrigin: 'https://one.example', merchant: 'one.example', title: 'Pay',
        totals: [], cardFields: [], paymentButtons: [], checkoutButtons: [], riskSignals: [], evidence: [],
      }) }
      throw new Error('unexpected page operation')
    },
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  await open(tools)
  await assert.rejects(tools.get('dsh_browser_checkout_evidence').execute({}, { task: 'test' }), /navigated while evidence/u)
})

test('semantic find forwards explicit and default limits and renders its evidence', async () => {
  const seen = []
  const browser = fakeBrowser({
    pageOperation: async (_session, request) => {
      if (request.operation === 'install') return { ok: true, value: '16' }
      if (request.operation === 'probe' && request.method === 'locate') {
        seen.push(request.args)
        return { ok: true, value: JSON.stringify({
          status: 'found', confidence: 0.91,
          candidates: [{ x: 10, y: 20, width: 80, height: 24, described: 'Save button', score: 0.91 }],
          evidence: ['1 visible candidate(s) scored'],
        }) }
      }
      throw new Error('unexpected page operation')
    },
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  await open(tools)
  const explicit = await tools.get('dsh_browser_find').execute({ mode: 'semantic', description: 'save button', limit: 2 }, { task: 'test' })
  const fallback = await tools.get('dsh_browser_find').execute({ mode: 'semantic', description: 'save button' }, { task: 'test' })
  assert.deepEqual(seen, [['save button', 2], ['save button', 5]])
  assert.equal(explicit.status, 'found')
  assert.equal(fallback.confidence, 0.91)
  assert.deepEqual([explicit.count, explicit.hits[0].ref, explicit.hits[0].role, explicit.hits[0].name, explicit.hits[0].x, explicit.hits[0].confidence], [1, 1, 'control', 'Save button', 10, 0.91])
  const rendered = tools.get('dsh_browser_find').output.render({}, explicit)[0].text
  assert.equal(rendered, 'found (0.91): [1] Save button')
  assert.equal(tools.has('dsh_browser_locate'), false, 'the standalone locate tool is folded into find')
})

test('fixed observation probes render empty, populated, and compact evidence states', async () => {
  const seen = []
  const browser = fakeBrowser({
    detectChallenge: async () => ({ blocked: true, kind: 'captcha', recovery: 'takeover' }),
    listTabs: async () => [{ active: true, url: 'https://example.com/verify' }],
    a11y: async (_session, request) => {
      seen.push(request)
      return {
        url: 'https://example.com/', title: 'Example', count: 3, truncated: false,
        nodes: [
          { ref: 1, role: 'form', name: 'Account settings', states: [], depth: 0, tag: 'form', x: 5, y: 5, selector: '#account' },
          { ref: 2, role: 'button', name: 'Save changes', states: ['enabled'], depth: 1, tag: 'button', x: 10, y: 20, selector: '#save' },
          { ref: 3, role: 'textbox', name: 'Postal code', value: '', states: ['enabled'], depth: 1, tag: 'input', x: 30, y: 40, selector: '#postal' },
        ],
      }
    },
    pageOperation: async (_session, request) => {
      if (request.operation === 'install') return { ok: true, value: '16' }
      if (request.operation === 'probe' && request.method === 'loginStatus') return { ok: true, value: JSON.stringify({
        status: 'form', exactOrigin: 'https://login.example',
        usernameField: { x: 1, y: 2 }, passwordField: { x: 3, y: 4 },
        providerButtons: [{ label: 'Continue with SSO', x: 5, y: 6 }], codeFields: [{ x: 7, y: 8 }], evidence: ['password input visible'],
      }) }
      throw new Error('unexpected page operation')
    },
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  await open(tools)

  const empty = await tools.get('dsh_browser_find').execute({ text: 'missing' }, { task: 'test' })
  assert.equal(tools.get('dsh_browser_find').output.render({}, empty)[0].text, 'No accessibility-tree match. Broaden the text/regex or inspect dsh_browser_a11y.')
  const hit = await tools.get('dsh_browser_find').execute({ regex: '^save', maxResults: 1, selector: '#account' }, { task: 'test' })
  assert.deepEqual(seen.at(-1), { maxNodes: 5000, selector: '#account' })
  assert.equal(hit.count, 1)
  assert.equal(hit.hits[0].ref, 2)
  assert.equal(hit.hits[0].selector, '#save')
  assert.match(hit.hits[0].context, /Account settings/)
  assert.match(tools.get('dsh_browser_find').output.render({}, hit)[0].text, /\[2\] button "Save changes"[\s\S]*@ 10,20/u)
  const capped = await tools.get('dsh_browser_find').execute({ text: 'a', maxResults: 2, includeHidden: true }, { task: 'test' })
  assert.equal(capped.count, 2)
  assert.equal(capped.truncated, true)
  assert.deepEqual(seen.at(-1), { includeHidden: true, maxNodes: 5000 })
  assert.match(tools.get('dsh_browser_find').output.render({}, capped)[0].text, /truncated; use selector\/maxResults/)
  await assert.rejects(tools.get('dsh_browser_find').execute({}, { task: 'test' }), /exactly one of text or regex/)
  await assert.rejects(tools.get('dsh_browser_find').execute({ regex: '[' }, { task: 'test' }), error => {
    assert.equal(error.code, 'BROWSER_FIND_INVALID_REGEX')
    assert.equal(error.errorClass, 'invalid_regex')
    assert.match(error.message, /invalid_regex/)
    return true
  })

  const login = await tools.get('dsh_browser_login_status').execute({}, { task: 'test' })
  const renderedLogin = tools.get('dsh_browser_login_status').output.render({}, login)[0].text
  for (const text of ['login status: form at https://login.example', 'password field visible', 'username field visible', '1 provider button(s)', '1 verification-code field(s)', 'evidence: password input visible']) {
    assert.ok(renderedLogin.includes(text), text)
  }
  const minimalLogin = tools.get('dsh_browser_login_status').output.render({}, {
    status: 'unknown', exactOrigin: 'https://login.example', providerButtons: [], codeFields: [], evidence: [],
  })[0].text
  assert.equal(minimalLogin, 'login status: unknown at https://login.example')

  const challenge = await tools.get('dsh_browser_challenge').execute({}, { task: 'test' })
  assert.match(tools.get('dsh_browser_challenge').output.render({}, challenge)[0].text, /captcha/u)
})

test('snapshot cost is accumulated and exposed through compact state', async () => {
  const summary = {
    url: 'https://example.com/', title: 'Example Domain', readyState: 'complete', pending: 0, longPollPending: 1, quietMs: 10,
    inputs: 0, buttons: 1, links: 0, scrollY: 0, vpWidth: 800, vpHeight: 600, dpr: 1,
    winWidth: 800, winHeight: 600, selection: '', text: 'hello', humanGeneration: 2, humanKind: 'click', humanMs: 25,
  }
  const browser = fakeBrowser({
    pageEpoch: async () => ({ frameId: 'frame-1', loaderId: 'loader-1', url: 'https://example.com/' }),
    snapshot: async () => ({
      url: 'https://example.com/', title: 'Example Domain', truncated: true,
      blank: true, note: 'nothing has opened yet',
      elements: [{ ref: 1, kind: 'button', label: 'Probe Button', selector: '#probe-btn', x: 10, y: 20 }],
    }),
    pageOperation: async (_session, request) => {
      if (request.operation === 'install') return { ok: true, value: '11' }
      if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: JSON.stringify(summary) }
      throw new Error('unexpected page operation')
    },
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  await open(tools)
  const first = await tools.get('dsh_browser_snapshot').execute({ diff: true }, { task: 'test' })
  const second = await tools.get('dsh_browser_snapshot').execute({ diff: true }, { task: 'test' })
  const firstRendered = tools.get('dsh_browser_snapshot').output.render({ diff: true }, first)[0].text
  const secondRendered = tools.get('dsh_browser_snapshot').output.render({ diff: true }, second)[0].text
  const value = await tools.get('dsh_browser_state').execute({}, { task: 'test' })
  assert.equal(value.snapshotCost.snapshots, 2)
  assert.ok(value.snapshotCost.characters > 0)
  assert.ok(value.snapshotCost.estimatedTokens > 0)
  assert.equal(value.snapshotCost.diffSnapshots, 1)
  assert.equal(value.evidence.generation, 'loader-1')
  assert.deepEqual(value.evidence.dom.counts, { inputs: 0, buttons: 1, links: 0 })
  assert.deepEqual(value.evidence.network, { inFlight: 0, longPollPending: 1, quietMs: 10 })
  assert.match(tools.get('dsh_browser_state').output.render({}, value)[0].text, /1 long-poll ignored/)
  assert.deepEqual(value.evidence.humanInput, { generation: 2, changedSinceBaseline: false })
  summary.humanGeneration = 3
  const moved = await tools.get('dsh_browser_state').execute({}, { task: 'test' })
  assert.equal(moved.evidence.humanInput.changedSinceBaseline, true, 'a later state observation reports human input since the baseline')
  assert.equal(value.snapshotCost.characters, firstRendered.length + secondRendered.length, 'measured cost matches the exact rendered output, including warnings')
  assert.equal(first.blank, true)
  assert.match(firstRendered, /BLANK PAGE/u)
  const rendered = tools.get('dsh_browser_state').output.render({}, value)[0].text
  assert.match(rendered, /snapshot cost: 2 observation\(s\)/u)
  assert.match(rendered, /diff output avoided/u)
  assert.match(rendered, /human input generation 2 \(click, 25ms ago\)/u)
  internals.clearSession('default')
  assert.equal([...liveStates].some(state => state.snapshotCostByTask.has('default')), false, 'ending the task session drops its snapshot counters')
})

test('legacy validation failures inherit broad stable errorClass at the tool boundary', async () => {
  const { ctx, tools } = makeContext({ browser: fakeBrowser() })
  apply(ctx, { surface: 'tools' })
  await open(tools)
  const error = await tools.get('dsh_browser_click').execute({ target: { by: 'css', value: '' } }, { task: 'test' }).catch(caught => caught)
  assert.equal(error.errorClass, 'invalid_target')
  assert.equal(error.retryable, false)
  assert.match(error.recovery, /correct the input arguments/)
  const stale = await tools.get('dsh_browser_upload').execute({ target: { by: 'css', value: 'input[type=file]' }, fileId: 'missing' }, { task: 'test' }).catch(caught => caught)
  assert.equal(stale.errorClass, 'unknown_file_grant')
  assert.equal(typeof stale.retryable, 'boolean')
})

test('large observations and extraction outputs artifact full content and cap inline rows', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-observation-artifact-'))
  const elements = Array.from({ length: 240 }, (_, index) => ({
    ref: index + 1,
    kind: index % 2 === 0 ? 'button' : 'link',
    label: `Observation row ${index + 1} with a reasonably descriptive label`,
    selector: `#row-${index + 1}`,
    x: 10,
    y: 20 + index,
  }))
  const nodes = elements.map((row, index) => ({
    ref: row.ref, role: row.kind, name: row.label, value: null, states: ['enabled'], depth: index % 5,
    tag: row.kind, x: row.x, y: row.y, selector: row.selector,
  }))
  const browser = fakeBrowser({
    snapshot: async () => ({ url: 'https://example.com/', title: 'Large page', truncated: false, elements }),
    a11y: async () => ({ url: 'https://example.com/', title: 'Large page', count: nodes.length, truncated: false, nodes }),
    content: async () => ({ content: 'content row\n'.repeat(1200), truncated: false }),
    scrape: async () => ({ count: 60, total: 60, items: Array.from({ length: 60 }, (_, index) => ({ title: `scraped item ${index + 1} ${'x'.repeat(180)}`, url: `https://example.test/${index + 1}` })) }),
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  const exec = { agent: { id: 'artifact-task', session: { header: { cwd: workspace } } } }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.com/', surface: 'builtin' }, exec)
  const snapshot = await tools.get('dsh_browser_snapshot').execute({}, exec)
  assert.equal(typeof snapshot.artifactPath, 'string')
  assert.equal(snapshot.elements.length, 80)
  assert.equal(snapshot.omittedElements, 160)
  assert.match(readFileSync(snapshot.artifactPath, 'utf8'), /\[240\] link: Observation row 240/)
  const renderedSnapshot = tools.get('dsh_browser_snapshot').output.render({}, snapshot)[0].text
  assert.match(renderedSnapshot, /full observation artifact:/)
  assert.match(renderedSnapshot, /160 rows omitted inline/)

  const a11y = await tools.get('dsh_browser_a11y').execute({}, exec)
  assert.equal(typeof a11y.artifactPath, 'string')
  assert.equal(a11y.nodes.length, 80)
  assert.equal(a11y.omittedNodes, 160)
  assert.match(readFileSync(a11y.artifactPath, 'utf8'), /\[240\] link "Observation row 240/)
  assert.match(tools.get('dsh_browser_a11y').output.render({}, a11y)[0].text, /full observation artifact:/)

  const content = await tools.get('dsh_browser_content').execute({ format: 'txt' }, exec)
  assert.equal(typeof content.artifactPath, 'string')
  assert.equal(content.content.length, 4000)
  assert.equal(content.truncated, true)
  assert.equal(readFileSync(content.artifactPath, 'utf8').length, 'content row\n'.repeat(1200).length)
  assert.match(tools.get('dsh_browser_content').output.render({}, content)[0].text, /full bounded content artifact:/)

  const scrape = await tools.get('dsh_browser_scrape').execute({ item: '.card', fields: { title: '.title', url: 'a@href' } }, exec)
  assert.equal(typeof scrape.artifactPath, 'string')
  assert.equal(scrape.items.length, 20)
  assert.equal(scrape.omittedItems, 40)
  assert.match(readFileSync(scrape.artifactPath, 'utf8'), /scraped item 60/)
  assert.match(tools.get('dsh_browser_scrape').output.render({}, scrape)[0].text, /full extraction artifact:/)

  const inline = await tools.get('dsh_browser_snapshot').execute({ output: 'inline' }, exec)
  assert.equal(inline.artifactPath, undefined)
  assert.equal(inline.elements.length, 240)
})

test('network waterfall rendering adds only metadata on demand', () => {
  const { ctx, tools } = makeContext({ browser: fakeBrowser() })
  apply(ctx, { surface: 'tools' })
  const network = tools.get('dsh_browser_network')
  const entries = [{
    method: 'GET', status: 200, kind: 'resource', ms: 55, url: 'https://cdn.test/app.js',
    type: 'text/javascript', bytes: 900, transferSize: 800, decodedBytes: 1000, protocol: 'h2', initiator: 'script',
    timing: { dns: 2, connect: 5, tls: 4, ttfb: 21, download: 20 }, body: 'must never render',
  }]
  const plain = network.output.render({}, { entries })[0].text
  assert.equal(plain, 'GET 200 resource 55ms https://cdn.test/app.js')
  const detailed = network.output.render({ waterfall: true }, { entries })[0].text
  assert.match(detailed, /text\/javascript 900B h2 init=script dns=2ms connect=5ms tls=4ms ttfb=21ms download=20ms/u)
  assert.doesNotMatch(detailed, /must never render/u)
  const har = network.output.render({ format: 'har' }, { entries })[0].text
  const trace = JSON.parse(har)
  assert.equal(trace.log.entries.length, 1)
  assert.equal(trace.log.entries[0].response.status, 200)
  assert.equal(trace.log.entries[0].response._dsh.bodyIncluded, false)
  assert.equal(trace.log.entries[0].timings.ttfb, 21)
  assert.equal(trace.log.entries[0].response.content.size, 1000)
  assert.equal(trace.log.entries[0].response.transferSize, 800)
  assert.doesNotMatch(har, /must never render/u)

  const empty = JSON.parse(network.output.render({ format: 'har' }, { entries: [] })[0].text)
  assert.deepEqual(empty.log.entries, [])
  const redirected = [{
    at: Date.UTC(2026, 0, 1), method: 'GET', status: 200, kind: 'xhr', ms: 8,
    url: 'https://example.test/start?token=secret-token#fragment', finalUrl: 'https://example.test/end?signature=secret-signature',
    bytes: 0,
  }]
  const redirectTrace = JSON.parse(network.output.render({ format: 'har' }, { entries: redirected })[0].text).log.entries[0]
  assert.equal(redirectTrace.request.url, 'https://example.test/start?token=%5Bredacted%5D')
  assert.equal(redirectTrace.response.redirectURL, 'https://example.test/end?signature=%5Bredacted%5D')
  assert.equal(redirectTrace.response._dsh.redirected, true)
  assert.equal(redirectTrace.response.transferSize, -1)
  assert.equal(redirectTrace.response.content.size, 0)

  const relativeTrace = JSON.parse(network.output.render({ format: 'har' }, { entries: [{
    at: Date.UTC(2026, 0, 1), method: 'GET', status: 200, kind: 'fetch', ms: 4,
    url: '/api?token=relative-secret&clientSecret=also-secret#fragment', bytes: 0,
  }] })[0].text).log.entries[0]
  assert.equal(relativeTrace.request.url, '/api?token=%5Bredacted%5D&clientSecret=%5Bredacted%5D')
  const bareRelativeTrace = JSON.parse(network.output.render({ format: 'har' }, { entries: [{
    at: Date.UTC(2026, 0, 1), method: 'GET', status: 200, kind: 'fetch', ms: 4,
    url: 'api?token=bare-relative-secret#fragment', bytes: 0,
  }] })[0].text).log.entries[0]
  assert.equal(bareRelativeTrace.request.url, 'api?token=%5Bredacted%5D')
  assert.doesNotMatch(JSON.stringify(relativeTrace), /relative-secret|also-secret/u)
  assert.doesNotMatch(JSON.stringify(bareRelativeTrace), /bare-relative-secret/u)
  const credentialTrace = JSON.parse(network.output.render({ format: 'har' }, { entries: [{
    at: Date.UTC(2026, 0, 1), method: 'GET', status: 200, kind: 'fetch', ms: 4,
    url: '  https://agent:password@example.test/private?token=secret#fragment  ', bytes: 0,
  }] })[0].text).log.entries[0]
  assert.equal(credentialTrace.request.url, 'https://example.test/private?token=%5Bredacted%5D')
  assert.doesNotMatch(JSON.stringify(credentialTrace), /agent|password|secret/u)
  const unicodePathTrace = JSON.parse(network.output.render({ format: 'har' }, { entries: [{
    at: Date.UTC(2026, 0, 1), method: 'GET', status: 200, kind: 'fetch', ms: 4,
    url: 'api\u3000', bytes: 0,
  }] })[0].text).log.entries[0]
  assert.equal(unicodePathTrace.request.url, 'api\u3000')
  const malformedTrace = JSON.parse(network.output.render({ format: 'har' }, { entries: [{
    at: Date.UTC(2026, 0, 1), method: 'GET', status: 200, kind: 'fetch', ms: 4,
    url: '//user:password@[invalid?token=secret', bytes: 0,
  }] })[0].text).log.entries[0]
  assert.equal(malformedTrace.request.url, '<redacted-url>')
  assert.doesNotMatch(JSON.stringify(malformedTrace), /user|password|secret/u)
  const controlPrefixedTrace = JSON.parse(network.output.render({ format: 'har' }, { entries: [{
    at: Date.UTC(2026, 0, 1), method: 'GET', status: 200, kind: 'fetch', ms: 4,
    url: '\u0001https://agent:password@example.test/private?token=secret', bytes: 0,
  }] })[0].text).log.entries[0]
  assert.equal(controlPrefixedTrace.request.url, 'https://example.test/private?token=%5Bredacted%5D')
  assert.doesNotMatch(JSON.stringify(controlPrefixedTrace), /agent|password|secret/u)
  const placeholderHostTrace = JSON.parse(network.output.render({ format: 'har' }, { entries: [{
    at: Date.UTC(2026, 0, 1), method: 'GET', status: 200, kind: 'fetch', ms: 4,
    url: '//agent:password@dsh-redacted.invalid/private?token=secret', bytes: 0,
  }] })[0].text).log.entries[0]
  assert.equal(placeholderHostTrace.request.url, 'https://dsh-redacted.invalid/private?token=%5Bredacted%5D')
  assert.doesNotMatch(JSON.stringify(placeholderHostTrace), /agent|password|secret/u)
})

test('snapshot diffs warn when trusted human input follows a full-snapshot baseline', async () => {
  let generation = 1
  const browser = fakeBrowser({
    pageOperation: async (_session, request) => {
      if (request.operation === 'install') return { ok: true, value: '12' }
      if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: JSON.stringify({ humanGeneration: generation++ }) }
      throw new Error('unexpected page operation')
    },
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  await open(tools)
  await tools.get('dsh_browser_snapshot').execute({}, { task: 'test' })
  const second = await tools.get('dsh_browser_snapshot').execute({ diff: true }, { task: 'test' })
  assert.match(String(second.diff), /human input observed since the previous snapshot/u)
})

test('a blank snapshot does not materialize a tab just to read input generation', async () => {
  let operations = 0
  const browser = fakeBrowser({
    pageEpoch: async () => ({ frameId: 'frame-1', loaderId: 'loader-1', url: 'https://example.com/' }),
    snapshot: async () => ({ url: 'about:blank', title: '', truncated: false, blank: true, elements: [] }),
    pageOperation: async () => { operations += 1; return { ok: true, value: '12' } },
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  await open(tools)
  await tools.get('dsh_browser_snapshot').execute({}, { task: 'test' })
  assert.equal(operations, 0)
})

test('a canvas warning does not hide DOM controls from the snapshot', () => {
  const { ctx, tools } = makeContext({ browser: fakeBrowser() })
  apply(ctx, { surface: 'tools' })
  const rendered = tools.get('dsh_browser_snapshot').output.render({}, {
    url: 'https://example.com/', title: 'Canvas', truncated: false, canvas: true,
    elements: [{ ref: 1, kind: 'button', label: 'Toolbar', x: 10, y: 20, selector: '#toolbar' }],
  })[0].text
  assert.match(rendered, /CANVAS PAGE/u)
  assert.match(rendered, /\[1\] button: Toolbar/u)
})

test('dsh_browser_a11y hands the selector on', async () => {
  const { ctx, tools } = makeContext({ browser: fakeBrowser() })
  apply(ctx, { surface: 'tools' })
  await open(tools)

  const value = await run(tools, 'dsh_browser_a11y')

  assert.equal(value.nodes.length, 1, 'one node came back')
  assert.equal(
    value.nodes[0].selector,
    '#probe-btn',
    `the a11y mapping must carry selector; it carries: ${Object.keys(value.nodes[0]).join(', ')}`,
  )
})

test('dsh_browser_a11y can root a later tree at a remembered ref', async () => {
  const seen = []
  const base = fakeBrowser()
  const browser = fakeBrowser({
    a11y: async (session, request) => {
      seen.push(request)
      return base.a11y(session, request)
    },
    pageOperation: async (_session, request) => request.operation === 'url'
      ? { ok: true, value: 'https://example.com/' }
      : { ok: true, value: null },
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  await open(tools)
  const exec = { task: 'test' }
  await tools.get('dsh_browser_a11y').execute({}, exec)
  await tools.get('dsh_browser_a11y').execute({ ref: 1 }, exec)
  assert.equal(seen[1].selector, '#probe-btn')
  await assert.rejects(tools.get('dsh_browser_a11y').execute({ ref: 1, selector: '#other' }, exec), /either selector or ref/)
})

test('dsh_browser_snapshot hands the selector on', async () => {
  const { ctx, tools } = makeContext({ browser: fakeBrowser() })
  apply(ctx, { surface: 'tools' })
  await open(tools)

  const value = await run(tools, 'dsh_browser_snapshot')
  assert.equal(value.elements[0].selector, '#probe-btn', 'the snapshot mapping carries selector')
})

test('both element mappings carry the same field set', async () => {
  // The two mappings reimplement the same idea, and they disagreed: one listed selector, the
  // other did not. Comparing them catches the next field that only lands in one of them.
  const { ctx, tools } = makeContext({ browser: fakeBrowser() })
  apply(ctx, { surface: 'tools' })
  await open(tools)

  const a11y = await run(tools, 'dsh_browser_a11y')
  const snapshot = await run(tools, 'dsh_browser_snapshot')

  const a11yKeys = Object.keys(a11y.nodes[0]).sort()
  const snapshotKeys = Object.keys(snapshot.elements[0]).sort()

  // They are different shapes by design (role/name vs kind/label), so compare only the fields
  // that exist on both sides as concepts the caller can target with.
  for (const shared of ['ref', 'x', 'y', 'selector']) {
    assert.ok(a11yKeys.includes(shared), `a11y nodes carry ${shared} (got: ${a11yKeys.join(', ')})`)
    assert.ok(snapshotKeys.includes(shared), `snapshot elements carry ${shared} (got: ${snapshotKeys.join(', ')})`)
  }
})

test('a required field in the output schema is one the tool can actually produce', async () => {
  // The escape this guards against: a schema promising a property the execute never copies.
  // Invisible to the type checker (the mapping is an object literal) and to the suite (nothing
  // ran a tool). Optional fields are exempt, since those may legitimately be absent.
  const { ctx, tools } = makeContext({ browser: fakeBrowser() })
  apply(ctx, { surface: 'tools' })
  await open(tools)

  const problems = []
  for (const name of ['dsh_browser_a11y', 'dsh_browser_snapshot']) {
    const tool = tools.get(name)
    const properties = tool?.output?.schema?.properties ?? {}
    const value = await run(tools, name)
    for (const [key, spec] of Object.entries(properties)) {
      if (spec?.required !== true) continue
      if (!(key in value)) problems.push(`${name}: schema requires "${key}" but the result omits it`)
    }
  }
  assert.deepEqual(problems, [], problems.join('; '))
})

test('snapshot diff renders only changed interactive elements after the baseline', async () => {
  let elements = [
    { ref: 1, kind: 'button', label: 'Keep', selector: '#keep', x: 10, y: 20 },
    { ref: 2, kind: 'link', label: 'Remove', selector: '#remove', x: 10, y: 40 },
  ]
  const browser = fakeBrowser({ snapshot: async () => ({ url: 'https://example.com/', title: 'Example', truncated: false, elements }) })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  await open(tools)
  const exec = { task: 'test' }
  const first = await tools.get('dsh_browser_snapshot').execute({ diff: true }, exec)
  assert.equal(first.diff, undefined, 'the first diff snapshot is the full baseline')
  elements = [
    { ref: 1, kind: 'button', label: 'Keep', selector: '#keep', x: 10, y: 20 },
    { ref: 2, kind: 'button', label: 'Added', selector: '#added', x: 10, y: 40 },
  ]
  const second = await tools.get('dsh_browser_snapshot').execute({ diff: true }, exec)
  assert.match(second.diff, /\+ \[2\] button: Added\n/u)
  assert.match(second.diff, /- link: Remove/u)
  assert.doesNotMatch(second.diff, /#added/u, 'positional selectors stay out of the rendered diff by default')
  assert.doesNotMatch(second.diff, /Keep/u, 'unchanged rows stay out of the model-facing diff')
  elements = [
    { ref: 1, kind: 'button', label: 'Keep', selector: '#keep', x: 10, y: 20 },
    { ref: 2, kind: 'button', label: 'New', selector: '#new', x: 10, y: 40 },
  ]
  const withSelectors = await tools.get('dsh_browser_snapshot').execute({ diff: true, selectors: true }, exec)
  assert.match(withSelectors.diff, /\+ \[2\] button: New \{#new\}/u, 'selectors: true restores inline chains')
  assert.match(withSelectors.diff, /- button: Added \{#added\}/u)
  const rendered = tools.get('dsh_browser_snapshot').output.render({ diff: true }, second)[0].text
  assert.equal(rendered, second.diff)
  const challenged = tools.get('dsh_browser_snapshot').output.render({ diff: true }, { ...second, challenge: { blocked: true, kind: 'recaptcha', reason: 'Google reCAPTCHA verification', recovery: 'takeover', advice: 'Ask the human with dsh_browser_request_takeover.' } })[0].text
  assert.match(challenged, /CHALLENGE \(recaptcha\).*dsh_browser_request_takeover/su)

  elements = [{ ref: 1, kind: 'button', label: 'Keep', selector: '#keep', x: 30, y: 20 }]
  const moved = await tools.get('dsh_browser_snapshot').execute({ diff: true, coords: true, selectors: true }, exec)
  assert.match(moved.diff, /~ \[1\] button: Keep \{#keep\} \(30,20\) \(moved from 10,20\)/u)
})

test('dsh_browser_scrape passes extraction windows and renders their total', async () => {
  let request
  const browser = fakeBrowser(scrapeCarrier({ count: 1, total: 3, items: [{ title: 'A' }] }, value => { request = value }))
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  await open(tools)
  const result = await tools.get('dsh_browser_scrape').execute({ item: '.card', fields: { title: 'h2' }, offset: 1, limit: 1 }, { task: 'test' })
  assert.equal(request.offset, 1)
  assert.equal(request.limit, 1)
  assert.equal(result.total, 3)
  assert.match(tools.get('dsh_browser_scrape').output.render({}, result)[0].text, /^1 item\(s\) of 3:/u)
})

test('interaction renderers expose success, failure, readback, and evidence branches', () => {
  const { ctx, tools } = makeContext()
  apply(ctx, { surface: 'tools' })
  const render = (name, args, value) => {
    const tool = tools.get(name)
    assert.ok(tool !== undefined, `${name} is registered`)
    return tool.output.render(args, value)[0].text
  }

  assert.match(render('dsh_browser_click', {}, { clicked: true, verified: true, next: 're-observe' }), /Visible change observed\. next=re-observe/)
  assert.match(render('dsh_browser_click', {}, { clicked: false }), /^Click dispatch failed\.$/)
  assert.match(render('dsh_browser_input', { value: 'abcd' }, { mode: 'insert', method: 'insert', readbackVerified: true, verified: true }), /Input dispatched \(insert via insert, outcome unverified\)\. Readback verified\./)
  assert.match(render('dsh_browser_input', { value: 'abcd' }, { mode: 'insert', readbackVerified: false }), /Readback did not match/)
  assert.match(render('dsh_browser_scroll', {}, { scrolled: true, verified: true }), /^Scrolled\./)
  assert.equal(render('dsh_browser_scroll', {}, { scrolled: false }), 'Scroll failed.')
  assert.match(render('dsh_browser_input', {}, { mode: 'replace', method: 'input', verified: true }), /^Input dispatched \(replace via input, outcome unverified\)\./)
  assert.match(render('dsh_browser_input', {}, { mode: 'replace', method: 'input', readbackVerified: true }), /^Input dispatched \(replace via input, outcome unverified\)\. Readback verified\./)
  assert.match(render('dsh_browser_input', {}, { mode: 'replace', method: 'input', readbackVerified: false }), /Readback did not match/)
  assert.match(render('dsh_browser_input', {}, { mode: 'replace', method: 'checkbox', checked: true, readbackVerified: true }), /Readback verified\./)
  assert.match(render('dsh_browser_input', {}, { mode: 'replace', method: 'select', value: 'opt', text: 'Option' }), /^Input dispatched \(replace via select/)
  assert.match(render('dsh_browser_input', {}, { mode: 'clear', method: 'input', cleared: true, readbackVerified: true }), /Readback verified\./)
  for (const removed of ['dsh_browser_click_sequence', 'dsh_browser_check', 'dsh_browser_select', 'dsh_browser_clear']) assert.equal(tools.has(removed), false, `${removed} is folded or removed`)
  assert.equal(render('dsh_browser_get_value', {}, { checked: true }), 'checked=true')
  assert.equal(render('dsh_browser_get_value', {}, { selectedText: 'Choice' }), 'selected: Choice')
  assert.equal(render('dsh_browser_get_value', {}, {}), 'value: (none)')
  assert.match(render('dsh_browser_drag', {}, { ok: true, verified: true }), /^Dragged\. Visible change observed/)
  assert.match(render('dsh_browser_drag', {}, { ok: false, reason: 'blocked' }), /blocked/)
  assert.match(render('dsh_browser_pointer', {}, { ok: true, action: 'pointer', phase: 'move', x: 1, y: 2, held: true }), /Pointer move at 1,2; held=true/)
  assert.match(render('dsh_browser_pointer', {}, { ok: false }), /Pointer failed: unknown/)
  assert.match(render('dsh_browser_file_grant', {}, { fileId: 'file-1', name: 'a.txt', size: 3, sha256: 'abcdef123456' }), /Granted a\.txt as file-1/)
  assert.match(render('dsh_browser_upload', {}, { ok: true, name: 'a.txt', size: 3 }), /Attached a\.txt \(3 bytes\)/)
  assert.match(render('dsh_browser_upload', {}, { ok: false, reason: 'no input' }), /no input/)
  assert.match(render('dsh_browser_hover', {}, { hovered: true, verified: true }), /^Pointer moved over the element\. Visible change observed/)
  assert.equal(render('dsh_browser_hover', {}, { hovered: false }), 'No element at that target.')
})

test('targeted interaction tools fail closed on absent or malformed targets', async () => {
  const { ctx, tools } = makeContext({ browser: fakeBrowser() })
  apply(ctx, { surface: 'tools' })
  const exec = { task: 'target-errors' }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.com/', surface: 'builtin' }, exec)
  await assert.rejects(tools.get('dsh_browser_get_value').execute({}, exec), /target/)
  for (const args of [
    { mode: 'clear' },
    { mode: 'replace', checked: true },
    { mode: 'replace', optionIndex: 0 },
  ]) {
    await assert.rejects(tools.get('dsh_browser_input').execute(args, exec), /target/)
  }
  await assert.rejects(tools.get('dsh_browser_click').execute({ target: { by: 'css', value: '' } }, exec), /target\.value is required/)
  await assert.rejects(tools.get('dsh_browser_input').execute({ value: 'x', target: { by: 'css', value: '' } }, exec), /target\.value is required/)
  await assert.rejects(tools.get('dsh_browser_click').execute({ target: { ref: 'nope' } }, exec), /target\.ref must be/)
  await assert.rejects(tools.get('dsh_browser_click').execute({ target: { ref: 1, value: '#x' } }, exec), /not both/)
})

test('click and input execute semantic and coordinate success branches', async () => {
  const fingerprint = JSON.stringify(['https://example.com/', 'Example'])
  const setValueCalls = []
  const browser = fakeBrowser({
    click: async () => ({}),
    type: async () => ({ readbackVerified: true }),
    setValue: async (_session, request) => { setValueCalls.push(request); return { method: 'input', value: 'abc', readbackVerified: true, inputType: 'text', submitted: request.submit === true } },
    a11y: async () => ({ nodes: [{ role: 'option', name: 'ABC suggestion', selector: '#suggestion' }] }),
    execute: async () => ({ ok: true, value: fingerprint }),
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  const exec = { task: 'interaction-success' }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.com/', surface: 'builtin' }, exec)
  const clicked = await tools.get('dsh_browser_click').execute({ target: { by: 'text', value: 'Save', index: 1 } }, exec)
  assert.equal(clicked.clicked, true)
  const xy = await tools.get('dsh_browser_click').execute({ x: 4, y: 5 }, exec)
  assert.equal(xy.clicked, true)
  const typed = await tools.get('dsh_browser_input').execute({ value: 'abc', target: { by: 'css', value: '#field' }, mode: 'insert' }, exec)
  assert.equal(typed.readbackVerified, true)
  assert.equal(typed.method, 'insert')
  const focused = await tools.get('dsh_browser_input').execute({ value: 'abc' }, exec)
  assert.equal(focused.mode, 'insert')
  const set = await tools.get('dsh_browser_input').execute({ target: { by: 'css', value: '#field' }, value: 'abc' }, exec)
  assert.equal(set.readbackVerified, true)
  assert.equal(set.inputType, 'text')
  const input = await tools.get('dsh_browser_input').execute({ target: { by: 'css', value: '#field' }, value: 'abc', mode: 'replace' }, exec)
  assert.equal(input.ok, true)
  assert.equal(input.action, 'input')
  assert.equal(input.readbackVerified, true)
  const submittedInput = await tools.get('dsh_browser_input').execute({ target: { by: 'css', value: '#field' }, value: 'abc', mode: 'replace', submit: true }, exec)
  assert.equal(submittedInput.ok, true)
  assert.equal(submittedInput.submitted, true)
  assert.equal(setValueCalls.at(-1).submit, true)
  const inserted = await tools.get('dsh_browser_input').execute({ value: 'abc' }, exec)
  assert.equal(inserted.ok, true)
  assert.equal(inserted.mode, 'insert', 'a targetless input defaults to insertion at the focus')
  assert.equal(inserted.action, 'input')
  const suggested = await tools.get('dsh_browser_input').execute({ target: { by: 'css', value: '#field' }, value: 'abc', selectSuggestion: 'ABC suggestion' }, exec)
  assert.equal(suggested.mode, 'insert', 'selectSuggestion declares insertion intent without a redundant mode')
  assert.equal(suggested.suggestionSelected, 'ABC suggestion')
  await assert.rejects(tools.get('dsh_browser_input').execute({ fields: [{ selector: '#field', value: 'x' }], value: 'x' }, exec), /either fields or target\+value/)
  await assert.rejects(tools.get('dsh_browser_input').execute({ fields: [] }, exec), /at least one field/)
  await assert.rejects(tools.get('dsh_browser_input').execute({ value: 'abc', submit: true }, exec), /submit applies to replace/)
  await assert.rejects(tools.get('dsh_browser_input').execute({ value: 'abc', mode: 'replace' }, exec), /replace needs a target/)
})


test('dsh_browser_input fills a form through the single intent contract', async () => {
  const fingerprint = JSON.stringify(['https://example.com/', 'Example'])
  const calls = []
  let submitted = true
  const browser = fakeBrowser({
    fillForm: async (_session, request) => {
      calls.push(request)
      return { fields: [{ ok: true, target: '#email', method: 'input', readbackVerified: true, inputType: 'email' }], submitted }
    },
    execute: async () => ({ ok: true, value: fingerprint }),
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'core' })
  assert.equal(tools.has('dsh_browser_input'), false, 'the intent-level input contract loads with the interaction group, not the minimal core')
  const exec = { task: 'input-form' }
  await tools.get('dsh_browser_load_tools').execute({ groups: ['interaction'] }, exec)
  assert.equal(tools.has('dsh_browser_input'), true)
  await tools.get('dsh_browser_open').execute({ url: 'https://example.com/', surface: 'builtin' }, exec)
  const result = await tools.get('dsh_browser_input').execute({ fields: [{ selector: '#email', value: 'a@example.test' }], submit: true }, exec)
  assert.equal(result.ok, true)
  assert.equal(result.action, 'input')
  assert.equal(result.submitted, true)
  assert.equal(result.fields[0].readbackVerified, true)
  assert.deepEqual(calls[0].fields, [{ selector: '#email', value: 'a@example.test' }])
  await tools.get('dsh_browser_input').execute({ fields: [{ selector: '#terms', kind: 'checkbox', value: true }] }, exec)
  assert.equal(calls[1].fields[0].value, true, 'checkbox intent passes a real boolean through the schema')
  await assert.rejects(tools.get('dsh_browser_input').execute({ target: { by: 'css', value: '#field' }, value: { nested: true } }, exec), /string, number, or boolean/)
  submitted = false
  const unsubmitted = await tools.get('dsh_browser_input').execute({ fields: [{ selector: '#email', value: 'a@example.test' }], submit: true }, exec)
  assert.equal(unsubmitted.ok, false, 'a requested submit that did not happen is not a successful mutation')
  assert.equal(unsubmitted.dispatch, 'failed')
})

test('non-page browser mutations return the shared receipt shape', async () => {
  const browser = fakeBrowser({
    listTabs: async () => [{ id: 'tab-1', url: 'https://example.com/', active: true }],
    switchTab: async () => {},
    closeTab: async () => {},
    reset: async () => {},
    replay: async () => {},
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  const exec = { task: 'mutation-receipts' }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.com/', surface: 'builtin' }, exec)
  const listed = await tools.get('dsh_browser_tabs').execute({ action: 'list' }, exec)
  const tabId = listed.tabs[0].id
  for (const [name, args, key] of [
    ['dsh_browser_tabs', { action: 'switch', tabId }, 'switched'],
    ['dsh_browser_tabs', { action: 'close', tabId }, 'closed'],
    ['dsh_browser_reset', {}, 'reset'],
    ['dsh_browser_replay', { seq: 1 }, 'replayed'],
  ]) {
    const result = await tools.get(name).execute(args, exec)
    assert.equal(result[key], true)
    assert.equal(result.ok, true, `${name} ok`)
    assert.equal(typeof result.action, 'string', `${name} action`)
    assert.equal(result.dispatch, 'ok', `${name} dispatch`)
    assert.equal(result.outcome, 'unknown', `${name} outcome`)
    assert.equal(typeof result.next, 'string', `${name} next`)
  }
})

test('the central guard stops a third unchanged repeat of the same failure', async () => {
  let calls = 0
  const browser = fakeBrowser({
    click: async () => { calls += 1; throw new Error('not clickable') },
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  await open(tools)
  const exec = { task: 'test' }
  const args = { target: { by: 'css', value: '#missing' } }
  await assert.rejects(tools.get('dsh_browser_click').execute(args, exec), /not clickable/)
  await assert.rejects(tools.get('dsh_browser_click').execute(args, exec), /not clickable/)
  await assert.rejects(tools.get('dsh_browser_click').execute(args, exec), error => {
    assert.equal(error.code, 'BROWSER_REPEATED_FAILURE')
    assert.match(error.message, /repeated_failure/)
    return true
  })
  assert.equal(calls, 2, 'the third unchanged call is refused before reaching the carrier')
})

test('history and refresh actions return compact fresh refs through the shared receipt', async () => {
  const beforeFingerprint = JSON.stringify(['https://example.com/', 'Before'])
  const afterFingerprint = JSON.stringify(['https://example.com/', 'After'])
  let fingerprintCalls = 0
  const calls = []
  const browser = fakeBrowser({
    back: async () => { calls.push('back') },
    forward: async () => { calls.push('forward') },
    reload: async () => { calls.push('reload') },
    execute: async (_session, request) => {
      if (typeof request?.script === 'string' && request.script.includes('__dshOverlayProbe')) return { ok: true, value: [] }
      fingerprintCalls += 1
      return { ok: true, value: fingerprintCalls % 2 === 1 ? beforeFingerprint : afterFingerprint }
    },
    snapshot: async () => ({
      url: 'https://example.com/', title: 'Example', truncated: false,
      elements: [{ ref: 4, kind: 'link', label: `Next evidence ${fingerprintCalls}`, selector: '#next', x: 1, y: 2 }],
    }),
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  const exec = { task: 'navigation-receipts' }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.com/', surface: 'builtin' }, exec)
  let index = 0
  for (const [action, key, verb] of [
    ['back', 'back', 'Went back.'],
    ['forward', 'forward', 'Went forward.'],
    ['refresh', 'refreshed', 'Page reloaded.'],
  ]) {
    const result = await tools.get('dsh_browser_navigate').execute({ action }, exec)
    assert.equal(result[key], true)
    assert.equal(result.pageChanged, true)
    index += 1
    assert.deepEqual(result.state.refs, [{ ref: 4, kind: 'link', label: `Next evidence ${index * 2}`, change: index === 1 ? 'new' : 'changed', selector: '#next' }])
    assert.match(tools.get('dsh_browser_navigate').output.render({ action }, result)[0].text, new RegExp(`${verb}.*refs e4 ${index === 1 ? 'new' : 'changed'} link`))
  }
  assert.deepEqual(calls, ['back', 'forward', 'reload'])
})

test('mutating actions return compact fresh refs and make them resolvable', async () => {
  const beforeFingerprint = JSON.stringify(['https://example.com/', 'Before'])
  const afterFingerprint = JSON.stringify(['https://example.com/', 'After'])
  let fingerprintCalls = 0
  let postAction = false
  const browser = fakeBrowser({
    click: async () => ({}),
    execute: async () => {
      fingerprintCalls += 1
      return { ok: true, value: fingerprintCalls === 1 ? beforeFingerprint : afterFingerprint }
    },
    snapshot: async () => ({
      url: 'https://example.com/', title: 'Example', truncated: false,
      elements: [
        { ref: 1, kind: 'button', label: postAction ? 'Probe Button updated' : 'Probe Button', selector: '#probe-btn', x: 10, y: 20 },
        { ref: 2, kind: 'button', label: 'Static action', selector: '#static', x: 20, y: 30 },
        ...postAction ? [{ ref: 3, kind: 'button', label: 'Submit', selector: '#submit', x: 30, y: 40 }] : [],
      ],
    }),
    pageOperation: async (_session, request) => {
      if (request.operation === 'url') return { ok: true, value: '"https://example.com/"' }
      if (request.operation === 'install') return { ok: true, value: 'true' }
      throw new Error('unexpected operation')
    },
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  const exec = { task: 'compact-action-state' }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.com/', surface: 'builtin' }, exec)
  await tools.get('dsh_browser_snapshot').execute({}, exec)
  postAction = true
  const clicked = await tools.get('dsh_browser_click').execute({ target: { by: 'css', value: '#probe-btn' } }, exec)
  assert.equal(clicked.pageChanged, true)
  assert.deepEqual(clicked.state.refs, [
    { ref: 1, kind: 'button', label: 'Probe Button updated', change: 'changed', selector: '#probe-btn' },
    { ref: 3, kind: 'button', label: 'Submit', change: 'new', selector: '#submit' },
  ])
  assert.match(tools.get('dsh_browser_click').output.render({}, clicked)[0].text, /refs e1 changed button "Probe Button updated", e3 new button "Submit"/)
  const resolved = await tools.get('dsh_browser_click').execute({ target: { ref: 'e3' } }, exec)
  assert.equal(resolved.clicked, true)
})

test('network request body details artifact the complete bounded capture', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-network-body-artifact-'))
  const responseBody = `{"data":"${'x'.repeat(5000)}","password":"secret-value"}`
  const row = {
    sequence: 7, kind: 'fetch', method: 'POST', status: 200, url: 'https://example.test/api',
    requestBodySnippet: '{"password":"[redacted]"}', requestBody: '{"password":"[redacted]"}',
    responseBodySnippet: responseBody.slice(0, 4000), responseBody,
    responseBodyTruncated: false,
  }
  const browser = fakeBrowser({
    pageOperation: async (_session, request) => {
      if (request.operation === 'install') return { ok: true, value: '12' }
      if (request.operation === 'probe' && request.method === 'read') return { ok: true, value: JSON.stringify([row]) }
      throw new Error('unexpected page operation')
    },
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  const exec = { agent: { id: 'network-artifact-task', session: { header: { cwd: workspace } } } }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.com/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_network_request').execute({ index: 7, part: 'response-body' }, exec)
  assert.equal(value.found, true)
  assert.equal(typeof value.entry.artifactPath, 'string')
  const redactedBody = responseBody.replace('secret-value', '[redacted]')
  assert.equal(value.entry.bodyCapturedChars, redactedBody.length)
  assert.equal(value.entry.omittedChars, redactedBody.length - 4000)
  assert.equal(readFileSync(value.entry.artifactPath, 'utf8'), redactedBody)
  assert.equal(readFileSync(value.entry.artifactPath, 'utf8').includes('secret-value'), false)
  const rendered = tools.get('dsh_browser_network_request').output.render({}, value)[0].text
  assert.match(rendered, /artifact:/)
  const inline = await tools.get('dsh_browser_network_request').execute({ index: 7, part: 'response-body', output: 'inline' }, exec)
  assert.equal(inline.entry.artifactPath, undefined)
  assert.equal(inline.entry.responseBodySnippet, redactedBody.slice(0, 4000)) })
