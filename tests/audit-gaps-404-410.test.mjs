import './helpers/register-fixture-compat-probes.mjs'
// Regression pins for the audit gaps closed in one batch:
//   #404 fetch_json redirect control / network disk artifact / web_fetch description / code-worker helpers
//   #405 a11y depth symmetry with scrape
//   #406 locate generation+selector evidence, click render summary, wait text primitives
//   #410 commit events, readback classification, multi-box OTP protection, dispatch-vs-outcome wording
// These run without a browser; the real-Chrome halves live in scripted-flow-p1.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { apply } from '../lib/tool-browser/index.js'
import { classifyReadbackMismatch, READBACK_CLASSIFICATION_SOURCE, OTP_GUARD_SOURCE, COMMIT_EVENTS_SOURCE } from '../lib/browser-electron/readback-classification.js'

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
    pageOperation: async (_session, request) => request.operation === 'install' ? { ok: true, value: 'true' } : { ok: true, value: 'null' },
    snapshot: async () => ({ url: 'https://example.com/', title: 'Example', truncated: false, elements: [] }),
    a11y: async () => ({ url: 'https://example.com/', title: 'Example', count: 0, truncated: false, nodes: [] }),
    ...overrides,
  }
}

// ---------- #404 fetch_json redirect control ----------

test('fetch_json redirect validates its enum, reaches the page fetch init, and surfaces the redirected flag', async () => {
  const seen = []
  const browser = fakeBrowser()
  browser.pageOperation = async (_session, request) => {
    if (request.operation === 'install') return { ok: true, value: 'true' }
    if (request.operation === 'fetch') {
      seen.push(request)
      return { ok: true, value: JSON.stringify({ ok: true, status: 200, statusText: 'OK', url: 'https://example.com/api', type: 'application/json', bytes: 2, chars: 2, truncated: false, body: '{}', redirected: true }) }
    }
    return { ok: true, value: 'null' }
  }
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  const exec = { task: 'fetch-json-redirect' }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.com/', surface: 'builtin' }, exec)
  await assert.rejects(tools.get('dsh_browser_fetch_json').execute({ url: 'https://example.com/api', redirect: 'manual' }, exec), error => {
    // Schema or tool-layer validation must refuse it before any page fetch runs, naming redirect.
    assert.match(error.message, /redirect/i)
    return true
  })
  assert.equal(seen.length, 0, 'an invalid redirect never reaches the page')
  const value = await tools.get('dsh_browser_fetch_json').execute({ url: 'https://example.com/api', redirect: 'error' }, exec)
  assert.equal(value.redirected, true)
  const fetchRequest = seen.find(r => r.operation === 'fetch')
  assert.ok(fetchRequest !== undefined, 'the fetch probe ran')
  assert.equal(fetchRequest.init?.redirect, 'error', 'redirect is passed through to the page fetch init')

  const plain = await tools.get('dsh_browser_fetch_json').execute({ url: 'https://example.com/api' }, exec)
  assert.equal(plain.redirected, true)
  const followRequest = seen.at(-1)
  assert.equal(followRequest.init?.redirect, undefined, 'no redirect key when the caller did not ask for one')
})

// ---------- #404 network disk artifact ----------

test('network output=artifact writes the rows inside the workspace and reports path/hash/bytes', async () => {
  const browser = fakeBrowser()
  browser.pageOperation = async (_session, request) => {
    if (request.operation === 'install') return { ok: true, value: 'true' }
    if (request.operation === 'probe' && request.method === 'read') {
      return { ok: true, value: JSON.stringify([{ sequence: 1, kind: 'fetch', method: 'GET', status: 200, url: 'https://example.com/api', at: 1700000000000 }]) }
    }
    return { ok: true, value: 'null' }
  }
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  const exec = { task: 'network-artifact' }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.com/', surface: 'builtin' }, exec)
  const inline = await tools.get('dsh_browser_network').execute({}, exec)
  assert.equal(inline.artifactPath, undefined, 'inline output writes nothing')
  const artifact = await tools.get('dsh_browser_network').execute({ output: 'artifact' }, exec)
  assert.equal(typeof artifact.artifactPath, 'string')
  assert.match(artifact.artifactPath, /\.dsh-browser[/\\]network[/\\]network-/)
  assert.equal(typeof artifact.artifactSha256, 'string')
  assert.equal(typeof artifact.artifactBytes, 'number')
  const written = JSON.parse(readFileSync(artifact.artifactPath, 'utf8'))
  assert.equal(written.entries.length, 1)
  assert.equal(written.entries[0].url, 'https://example.com/api')
  assert.match(tools.get('dsh_browser_network').output.render({ output: 'artifact' }, artifact)[0].text, /full network artifact:/)
  const harArtifact = await tools.get('dsh_browser_network').execute({ output: 'artifact', format: 'har' }, exec)
  const harText = tools.get('dsh_browser_network').output.render({ output: 'artifact', format: 'har' }, harArtifact)[0].text
  assert.doesNotThrow(() => JSON.parse(harText), 'HAR preview stays parseable when an artifact notice is present')
  assert.match(harText, /full network artifact:/)
})

// ---------- #404 web_fetch description + code-worker helpers ----------

test('web_fetch description is compact and the code helpers pass endpoint/verifyUrl/output through', async () => {
  const { ctx, tools } = makeContext({ browser: fakeBrowser() })
  apply(ctx, { surface: 'tools' })
  const description = tools.get('dsh_browser_web_fetch').description
  assert.ok(description.length <= 480, `web_fetch description is ${description.length} chars, over the 480 budget`)
  const worker = readFileSync(new URL('../src/tool-browser/code-worker.ts', import.meta.url), 'utf8')
  assert.match(worker, /endpoint\?:/, 'fetch_json helper carries the endpoint passthrough')
  assert.match(worker, /verifyUrl\?:/, 'fetch_json helper carries verifyUrl')
  assert.match(worker, /output\?:/, 'fetch_json helper carries output')
  assert.match(worker, /const out = await value\('web_fetch', \{ url, \.\.\.init \}\)/, 'web_fetch helper exists beside fetch_json')
})

// ---------- #405 scrape/a11y symmetry ----------

test('scrape description never routes callers through dsh_browser_execute, and a11y passes depth to the provider', async () => {
  let depthSeen
  const browser = fakeBrowser({
    a11y: async (_session, request) => {
      depthSeen = request?.depth
      return { url: 'https://example.com/', title: 'Example', count: 0, truncated: false, nodes: [] }
    },
  })
  const { ctx, tools } = makeContext({ browser })
  apply(ctx, { surface: 'tools' })
  assert.ok(!/dsh_browser_execute/.test(tools.get('dsh_browser_scrape').description), 'scrape description must not mention dsh_browser_execute')
  const exec = { task: 'a11y-depth' }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.com/', surface: 'builtin' }, exec)
  await tools.get('dsh_browser_a11y').execute({ depth: 2 }, exec)
  assert.equal(depthSeen, 2, 'depth reaches the provider request')
  await assert.rejects(tools.get('dsh_browser_a11y').execute({ depth: -1 }, exec), /non-negative integer/)
  await assert.rejects(tools.get('dsh_browser_a11y').execute({ depth: 1.5 }, exec), /non-negative integer/)
})

// ---------- #406 wait primitives + click render summary ----------

test('wait accepts the text/textGone primitives, and click render echoes target and page without claiming the outcome', async () => {
  const { ctx, tools } = makeContext({ browser: fakeBrowser() })
  apply(ctx, { surface: 'tools' })
  assert.ok(JSON.stringify(tools.get('dsh_browser_wait').parameters).includes('textGone'), 'wait exposes the textGone primitive')
  assert.ok(JSON.stringify(tools.get('dsh_browser_wait').parameters).includes('"text"') || typeof tools.get('dsh_browser_wait').parameters.text === 'object', 'wait exposes the text primitive')
  const render = (name, args, value) => tools.get(name).output.render(args, value)[0].text
  const text = render('dsh_browser_click', { target: { ref: 12 } }, { clicked: true, url: 'https://example.com/inbox' })
  assert.match(text, /^Click dispatched to e12\. Page: https:\/\/example\.com\/inbox\./)
  assert.ok(!/^Clicked\./.test(text), 'the receipt does not claim the click landed its outcome')
  assert.equal(render('dsh_browser_click', {}, { clicked: false }), 'Click dispatch failed.')
  const byCss = render('dsh_browser_click', { target: { by: 'css', value: '#save' } }, { clicked: true })
  assert.match(byCss, /^Click dispatched to "#save"\./)
  const byPoint = render('dsh_browser_click', { x: 10, y: 20 }, { clicked: true })
  assert.match(byPoint, /^Click dispatched at \(10,20\)\./)
})

// ---------- #410 dispatch wording + readback classification ----------

test('input receipts say dispatch happened with the outcome unverified, and name the mismatch class', async () => {
  const { ctx, tools } = makeContext({ browser: fakeBrowser() })
  apply(ctx, { surface: 'tools' })
  const render = (name, args, value) => tools.get(name).output.render(args, value)[0].text
  assert.match(render('dsh_browser_type', { text: 'abcd' }, { typed: true, readbackVerified: true }), /Typed 4 chars \(outcome unverified\)\. Readback verified\./)
  assert.equal(render('dsh_browser_type', { text: 'abcd' }, { typed: false }), 'Type dispatch failed.')
  const reordered = render('dsh_browser_type', { text: 'abcd' }, { typed: true, readbackVerified: false, readbackMismatch: 'reordered' })
  assert.match(reordered, /reordered/)
  assert.match(reordered, /one-time code/)
  assert.match(reordered, /never blind-retype/)
  const filtered = render('dsh_browser_type', { text: 'abcd' }, { typed: true, readbackVerified: false, readbackMismatch: 'filtered_or_truncated' })
  assert.match(filtered, /filtered\/truncated/)
  assert.match(filtered, /do not re-fill/)
  assert.match(render('dsh_browser_set_value', {}, { method: 'input', readbackVerified: false, readbackMismatch: 'reordered' }), /Set via input \(outcome unverified\)\..*reordered/)
})

test('readback classification distinguishes filtering from reordering, and the in-page twin agrees', () => {
  const inPage = new Function(`${READBACK_CLASSIFICATION_SOURCE}; return __dshClassifyReadback`)()
  const cases = [
    ['hello', 'hello', undefined],
    ['hello world', 'helloworld', 'filtered_or_truncated'],
    ['a1b2c3', '123', 'filtered_or_truncated'],
    ['hello', 'hlelo', 'reordered'],
    ['123456', '123465', 'reordered'],
    ['hello', 'xyzzy', 'mismatch'],
    ['abc', 'abcabc', 'mismatch'],
  ]
  for (const [wanted, actual, expected] of cases) {
    assert.equal(classifyReadbackMismatch(wanted, actual), expected, `host: ${wanted} -> ${actual}`)
    assert.equal(inPage(wanted, actual), expected, `page: ${wanted} -> ${actual}`)
  }
  assert.equal(classifyReadbackMismatch('abc', ''), 'filtered_or_truncated', 'an empty readback is the extreme truncation case')
})

test('the multi-box OTP guard fires only for single-character boxes in a group, never for lone fields', () => {
  const guard = new Function(`${OTP_GUARD_SOURCE}; return __dshOtpMultiBox`)()
  // A minimal DOM shape: scope.querySelectorAll answers the maxlength=1 boxes it was given.
  const scopeOf = boxes => ({ querySelectorAll: selector => selector.includes('maxlength') ? boxes : [] })
  const boxes = []
  const scope = scopeOf(boxes)
  for (let i = 0; i < 4; i += 1) boxes.push({ maxLength: 1, form: undefined, closest: () => null, parentElement: scope })
  // A four-box group: a multi-character value is a one-time-code paste and must fail closed.
  assert.equal(guard(boxes[0], 4), true)
  assert.equal(guard(boxes[0], 1), false, 'a single character fits the box anyway')
  // A lone maxLength=1 field (a one-digit quantity, a single-code input) is not protected.
  const lone = { maxLength: 1, form: undefined, closest: () => null, parentElement: scopeOf([]) }
  assert.equal(guard(lone, 6), false)
  // Boxes without maxLength=1 are ordinary fields.
  const plainBox = { maxLength: -1, form: undefined, closest: () => null, parentElement: scope }
  assert.equal(guard(plainBox, 6), false)
})

test('commit events dispatch focusout and blur after input/change in both input scripts', () => {
  assert.match(COMMIT_EVENTS_SOURCE, /focusout/, 'focusout is dispatched')
  assert.match(COMMIT_EVENTS_SOURCE, /new Event\('blur'/, 'blur is dispatched')
  assert.match(COMMIT_EVENTS_SOURCE, /bubbles: true/, 'focusout bubbles like the real event')
  const fillForm = readFileSync(new URL('../src/browser-electron/fill-form-script.ts', import.meta.url), 'utf8')
  const setValue = readFileSync(new URL('../src/browser-electron/set-value-script.ts', import.meta.url), 'utf8')
  for (const [name, src] of [['fill-form', fillForm], ['set-value', setValue]]) {
    assert.match(src, /__dshCommitEvents\(el\)/, `${name} commits after input`)
    assert.match(src, /__dshOtpMultiBox/, `${name} carries the OTP guard`)
    assert.match(src, /__dshClassifyReadback/, `${name} classifies readback mismatches`)
  }
})
