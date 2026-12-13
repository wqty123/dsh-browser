import './helpers/register-fixture-compat-probes.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, symlink, unlink, truncate } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { apply } from '../lib/tool-browser/index.js'
import { pageOperationScript } from '../lib/browser/page-probe.js'

const root = await mkdtemp(join(tmpdir(), 'dsh-tool-boundaries-'))
process.env.DSH_HOME = root
const workspace = join(root, 'task-workspace')
const outside = join(root, 'outside')
await mkdir(workspace)
await mkdir(outside)
await writeFile(join(workspace, 'allowed.txt'), 'task-file')
await writeFile(join(outside, 'secret.txt'), 'outside-file')

async function mount(browser, extra = {}) {
  browser.openUrl ??= async () => {}
  browser.snapshot ??= async () => ({ url: 'https://fixture.test/page', elements: [], truncated: false })
  const tools = new Map()
  const ctx = {
    get: name => name === 'browser' ? browser : name === 'workingDirectory' ? extra.directory : undefined,
    tools: { register: tool => tools.set(tool.name, tool) },
    systemPrompt: { section() {} }, effect() {}, logger: console,
  }
  apply(ctx, { surface: 'tools' })
  const exec = { signal: new AbortController().signal, agent: { id: 'boundary-task', session: { header: { cwd: workspace } } } }
  await tools.get('dsh_browser_open').execute({ url: 'https://fixture.test/page', surface: 'builtin' }, exec)
  return { run: (name, args) => tools.get('dsh_browser_' + name).execute(args, exec), tool: name => tools.get('dsh_browser_' + name) }
}

test('upload uses the task workspace and rejects an external junction and oversized file before page execution', async t => {
  const seen = []
  const browser = {
    open: async () => 'browser:boundary', exists: () => true,
    pageEpoch: async () => ({ frameId: 'frame', loaderId: 'loader', url: 'https://fixture.test/page' }),
    pageOperation: async (_session, request) => {
      seen.push(request)
      return { ok: true, value: request.operation === 'upload' ? JSON.stringify({ ok: true, name: request.file.name, size: Buffer.from(request.file.base64, 'base64').length }) : 3 }
    },
  }
  const { run } = await mount(browser)
  const target = { by: 'css', value: '#file' }
  const valid = await run('upload', { target, path: join(workspace, 'allowed.txt') })
  assert.equal(valid.ok, true)
  assert.equal(Buffer.from(seen.at(-1).file.base64, 'base64').toString(), 'task-file')
  const before = seen.length
  await assert.rejects(run('upload', { target, path: join(outside, 'secret.txt') }), /outside the task workspace/)
  assert.equal(seen.length, before)
  const large = join(workspace, 'large.bin')
  await writeFile(large, '')
  await truncate(large, 20 * 1024 * 1024 + 1)
  await assert.rejects(run('upload', { target, path: large }), /20 MB/)
  assert.equal(seen.length, before)
  const junction = join(workspace, 'linked-directory')
  try {
    await symlink(outside, junction, 'junction')
  } catch (error) {
    t.diagnostic('Junction creation is unavailable: ' + error.message)
    return
  }
  try {
    await assert.rejects(run('upload', { target, path: join(junction, 'secret.txt') }), /outside the task workspace/)
    assert.equal(seen.length, before)
  } finally {
    await unlink(junction)
  }
})

test('the working directory service takes precedence over the original session metadata', async () => {
  const browser = { open: async () => 'browser:cwd', exists: () => true, pageEpoch: async () => ({ frameId: 'frame', loaderId: 'loader', url: 'https://fixture.test/page' }), pageOperation: async () => ({ ok: true, value: 3 }) }
  const { run } = await mount(browser, { directory: { ensure: async () => outside } })
  await assert.rejects(run('upload', { target: { by: 'css', value: '#file' }, path: join(workspace, 'allowed.txt') }), /outside the task workspace/)
})

function pageBrowser() {
  const page = vm.createContext({
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    location: { href: 'https://fixture.test/page' },
    document: { readyState: 'complete', title: 'Fixture', body: { innerText: 'Ready' }, documentElement: {}, querySelectorAll: () => [] },
    fetch: async () => ({ status: 200 }),
    alert() {}, confirm: () => true, prompt: () => '',
  })
  const browser = {
    open: async () => 'browser:page', exists: () => true,
    pageOperation: async (_session, request) => ({ ok: true, value: vm.runInContext(pageOperationScript(request), page) }),
  }
  return { page, browser }
}

test('response waits reject previous completions and accept a request completed while waiting', async () => {
  const { page, browser } = pageBrowser()
  const { run } = await mount(browser)
  await browser.pageOperation('', { operation: 'install' })
  await vm.runInContext('fetch("/completed")', page)
  assert.equal((await run('wait_for_response', { urlContains: '/completed', timeoutMs: 0 })).matched, false)
  let complete
  const original = page.fetch
  page.fetch = () => new Promise(resolve => { complete = resolve })
  // Install a fresh probe around the deferred transport.
  vm.runInContext('__dshProbe.dispose()', page)
  await browser.pageOperation('', { operation: 'install' })
  const pending = vm.runInContext('fetch("/pending")', page)
  const waiting = run('wait_for_response', { urlContains: '/pending', timeoutMs: 1000 })
  setTimeout(() => complete({ status: 201 }), 20)
  assert.equal((await waiting).entry.status, 201)
  await pending
  page.fetch = original
})

test('batch refuses a step with any key outside the step kinds before anything runs', async () => {
  const calls = []
  const browser = {
    open: async () => 'browser:shape', exists: () => true,
    click: async () => calls.push('tap'), setValue: async () => calls.push('field'), type: async (_s, request) => calls.push('type ' + request.text),
    pageOperation: async () => ({ ok: true, value: 3 }),
  }
  const { run, tool } = await mount(browser)
  calls.length = 0
  const misshapen = [
    { type: 'field', selector: '#username', text: 'tomsmith' },
    { type: 'tap', target: { by: 'css', value: 'button[type=submit]' } },
    { tap: { target: { by: 'css', value: '#go' } }, note: 'extra key' },
    {},
  ]
  for (const step of misshapen) {
    await assert.rejects(run('do', { steps: [{ open: 'https://fixture.test/page' }, step] }), /steps/u)
  }
  assert.deepEqual(calls, [])
  const items = tool('do').parameters.properties.steps.items
  assert.deepEqual(items.oneOf.slice(0, -1).map(branch => Object.keys(branch.properties)[0]), ['open', 'tap', 'input', 'select', 'clear', 'field', 'type', 'key', 'scroll', 'back', 'forward', 'refresh', 'sleep_ms', 'wait_text', 'wait_gone', 'wait_url', 'wait_idle', 'wait_js', 'eval', 'check', 'snapshot'])
  for (const branch of items.oneOf.slice(0, -1)) {
    assert.equal(branch.additionalProperties, false)
    assert.equal(Object.keys(branch.properties).length, 1)
  }
  const canonical = items.oneOf.at(-1)
  assert.equal(canonical.additionalProperties, false)
  assert.ok(Object.keys(canonical.properties).includes('action'))
  assert.match(JSON.stringify(canonical.properties.action), /click/u)
  assert.match(JSON.stringify(canonical.properties.action), /input/u)
  assert.match(tool('do').description, /\{"field": \{"target"/u)
  assert.match(tool('do').description, /\{"tap": \{"target"/u)
})

test('batch accepts the documented object forms and the existing shorthand', async () => {
  const calls = []
  const browser = {
    open: async () => 'browser:batch', exists: () => true,
    openUrl: async (_s, request) => calls.push(['open', request.url]),
    click: async (_s, request) => calls.push(['tap', request.target.value]),
    setValue: async (_s, request) => calls.push(['field', request.value]),
    type: async (_s, request) => calls.push(['type', request.text]),
    key: async (_s, request) => calls.push(['key', request.key]),
    scroll: async (_s, request) => calls.push(['scroll', request.deltaY]),
    execute: async () => ({ ok: true, value: 'script result' }),
    pageOperation: async (_s, request) => ({ ok: true, value: request.operation === 'text' ? 'true' : request.operation === 'url' ? '"https://fixture.test/page"' : request.operation === 'probe' ? '{"pending":0,"quietMs":500}' : 3 }),
  }
  const dir = join(root, 'dsh-builtin-browser-host')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ actions: { allowExecute: true } }))
  const { run } = await mount(browser)
  calls.length = 0
  const value = await run('do', { autoDismiss: false, steps: [
    { open: { url: 'https://fixture.test/page' } },
    { tap: { target: { by: 'css', value: '#go' } } },
    { field: { target: { by: 'css', value: '#name' }, text: 'typed' } },
    { type: { text: 'more' } }, { key: { key: 'Enter' } }, { scroll: { deltaY: 10 } },
    { sleep_ms: { ms: 0 } }, { wait_text: { text: 'Ready' } },
    { wait_url: { url: '/page' } }, { wait_idle: {} }, { eval: { script: 'return 1' } },
    { tap: { by: 'css', value: '#direct' } },
  ] })
  assert.equal(value.ok, true, value.reason)
  assert.equal(value.completed, 12)
  assert.deepEqual(calls[1], ['tap', '#go'])
  assert.deepEqual(calls.at(-1), ['tap', '#direct'])
})
test('batch masks password field and focused password type output while preserving ordinary diagnostics', async () => {
  const secret = 'SuperSecretPassword!'
  const browser = {
    open: async () => 'browser:redaction', exists: () => true,
    setValue: async () => ({ method: 'input', value: `<${secret.length} characters, hidden>`, sensitive: true }),
    type: async () => ({ sensitive: true }),
    pageOperation: async () => ({ ok: true, value: 3 }),
  }
  const { run } = await mount(browser)
  const value = await run('do', { steps: [
    { field: { target: { by: 'css', value: '#password' }, text: secret } },
    { type: { text: secret } },
  ] })
  assert.equal(value.ok, true, value.reason)
  const serialized = JSON.stringify(value)
  assert.doesNotMatch(serialized, /SuperSecretPassword!/)
  assert.match(serialized, /<20 characters, hidden>/)

  const ordinaryBrowser = {
    open: async () => 'browser:ordinary-redaction', exists: () => true,
    setValue: async () => ({ method: 'input', value: 'visible', sensitive: false }),
    type: async () => ({ sensitive: false }),
    pageOperation: async () => ({ ok: true, value: 3 }),
  }
  const ordinary = await mount(ordinaryBrowser)
  const visible = await ordinary.run('do', { steps: [
    { field: { target: { by: 'css', value: '#name' }, text: 'visible' } },
    { type: { text: 'typed' } },
  ] })
  assert.match(JSON.stringify(visible), /visible/)
  assert.match(JSON.stringify(visible), /typed/)
})

test('batch preflights script-only steps while script-free batches still run with execute disabled', async () => {
  const dir = join(root, 'dsh-builtin-browser-host')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'settings.json')
  await writeFile(file, JSON.stringify({ actions: { allowExecute: false } }))
  const browser = {
    open: async () => 'browser:batch-gate', exists: () => true,
    execute: async () => { throw new Error('arbitrary script refused') },
    pageOperation: async () => ({ ok: true, value: 3 }),
  }
  const { run } = await mount(browser)
  const plain = await run('do', { steps: [{ open: 'https://fixture.test/page' }, { sleep_ms: 0 }] })
  assert.equal(plain.ok, true)
  await assert.rejects(run('do', { steps: [{ wait_js: 'true' }] }), error => error.code === 'BROWSER_EXECUTE_DISABLED' && /remove eval\/wait_js\/check\.js/.test(error.message))
  await unlink(file).catch(() => {})
})

test('auth is hidden only when both cookie gates are off, and operation gates fail before opening a session', async () => {
  const dir = join(root, 'dsh-builtin-browser-host')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'settings.json')
  await writeFile(file, JSON.stringify({ credentials: { allowRead: false }, actions: { allowCredentialWrite: false } }))
  const browser = { open: async () => 'browser:auth-gate', exists: () => true, pageOperation: async () => ({ ok: true, value: 3 }) }
  const mounted = await mount(browser)
  assert.equal(mounted.tool('auth'), undefined)
  await writeFile(file, JSON.stringify({ credentials: { allowRead: false }, actions: { allowCredentialWrite: true } }))
  const partial = await mount(browser)
  await assert.rejects(partial.run('auth', { action: 'flush' }), error => error.code === 'BROWSER_AUTH_DISABLED')
  await unlink(file).catch(() => {})
})

test('input passes boolean/number values through losslessly and rejects non-scalars', async () => {
  const fillCalls = []
  const setCalls = []
  const fingerprint = JSON.stringify(['https://fixture.test/page', 'Fixture'])
  const browser = {
    open: async () => 'browser:shape', exists: () => true,
    openUrl: async () => {},
    execute: async () => ({ ok: true, value: fingerprint }),
    pageOperation: async () => ({ ok: false, exception: 'no probe' }),
    snapshot: async () => ({ url: 'https://fixture.test/page', elements: [], truncated: false }),
    fillForm: async (_session, request) => {
      fillCalls.push(request)
      return { fields: request.fields.map(f => ({ ok: true, target: f.selector ?? f.name ?? 'field', method: 'input' })), submitted: false }
    },
    setValue: async (_session, request) => {
      setCalls.push(request)
      return { method: 'input', value: request.value }
    },
  }
  const { run } = await mount(browser)

  await run('input', { fields: [
    { selector: '#terms', kind: 'checkbox', value: true },
    { selector: '#count', value: 42 },
    { selector: '#account', value: '007' },
    { selector: '#optin', kind: 'checkbox', value: 'false' },
  ] })
  assert.equal(fillCalls[0].fields[0].value, true, 'a real boolean stays a boolean')
  assert.equal(fillCalls[0].fields[1].value, 42, 'a real number stays a number')
  assert.equal(fillCalls[0].fields[2].value, '007', 'a numeric-looking string is not coerced')
  assert.equal(fillCalls[0].fields[3].value, false, 'the string "false" keeps its checkbox meaning')

  for (const bad of [{ nested: true }, null, Number.NaN, [1], undefined]) {
    await assert.rejects(run('input', { fields: [{ selector: '#x', value: bad }] }), /strings, numbers, or booleans|has no "value"|lossless JSON|missing required/u)
  }
  assert.equal(fillCalls.length, 1, 'rejected values never reach the page')

  await run('input', { target: { by: 'css', value: '#count' }, value: 7, mode: 'replace' })
  assert.equal(setCalls[0].value, 7)
  await run('input', { target: { by: 'css', value: '#account' }, value: '007', mode: 'replace' })
  assert.equal(setCalls[1].value, '007', 'input keeps zero-padded strings lossless')
  await run('input', { target: { by: 'css', value: '#terms' }, value: 'true', mode: 'replace' })
  assert.equal(setCalls[2].value, true, 'the string "true" means check')
  for (const bad of [{ nested: true }, null, Number.NaN, [1]]) {
    await assert.rejects(run('input', { target: { by: 'css', value: '#x' }, value: bad, mode: 'replace' }), /string, number, or boolean|lossless JSON|missing required/u)
  }
  assert.equal(setCalls.length, 3, 'rejected values never reach the page')
})
