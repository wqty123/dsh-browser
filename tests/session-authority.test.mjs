import './helpers/register-fixture-compat-probes.mjs'
// SessionAuthority: one owner per session, one shared first open, a single ordered cleanup path.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'dsh-session-authority-'))
process.env.DSH_HOME = home
after(() => rmSync(home, { recursive: true, force: true }))
const { SessionAuthority, exitCleanups } = await import('../lib/browser/session-authority.js')
const { apply } = await import('../lib/tool-browser/index.js')
const { registerCarrierChooser } = await import('../lib/browser/carrier-control.js')

function carrier({ live = new Set(), closeFails = false } = {}) {
  const calls = []
  let next = 0
  let openRelease
  const gate = { hold: false, release: () => openRelease?.() }
  return {
    calls, live, gate,
    async open(label) {
      calls.push(['open', label])
      if (gate.hold) await new Promise(resolve => { openRelease = resolve })
      const session = `browser:${++next}`
      live.add(session)
      return session
    },
    exists: session => live.has(session),
    close(session, options) {
      calls.push(['close', session, options])
      live.delete(session)
      return closeFails ? Promise.reject(new Error('provider close failed')) : Promise.resolve()
    },
  }
}

function owner() {
  const disposers = []
  return { disposers, effect: callback => { disposers.push(callback()) }, dispose: () => { for (const run of disposers.splice(0)) run() } }
}

const closes = calls => calls.filter(call => call[0] === 'close')

test('task session maps are encapsulated behind the authority API', () => {
  const authority = new SessionAuthority()
  for (const key of ['sessions', 'pending', 'panels']) assert.equal(Object.hasOwn(authority, key), false)
  assert.deepEqual(authority.sessionEntries(), [])
})

test('concurrent first opens for one task share a single pending session', async () => {
  const authority = new SessionAuthority()
  const browser = carrier()
  browser.gate.hold = true
  const first = authority.ensure(browser, 'task', undefined)
  const second = authority.ensure(browser, 'task', undefined)
  assert.ok(authority.pendingOpenFor('task') !== undefined)
  await new Promise(setImmediate)
  browser.gate.release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(a, b)
  assert.equal(browser.calls.filter(call => call[0] === 'open').length, 1)
  assert.equal(authority.pendingOpenFor('task'), undefined)
  assert.equal(authority.ownerOf(a), 'task')
})

test('disposing the owner scope closes the sessions it owns, once', async () => {
  const authority = new SessionAuthority()
  const browser = carrier()
  const scope = owner()
  const session = await authority.ensure(browser, 'task', scope)
  scope.dispose()
  await new Promise(setImmediate)
  assert.deepEqual(closes(browser.calls), [['close', session, undefined]])
  assert.equal(authority.sessionFor('task'), undefined)
  assert.equal(authority.ownerOf(session), undefined)
})

test('release and close are idempotent, including concurrent calls', async () => {
  const authority = new SessionAuthority()
  const browser = carrier()
  const session = await authority.ensure(browser, 'task', undefined)
  await Promise.all([
    authority.release(browser, 'task', 'reset'),
    authority.release(browser, 'task', 'reset'),
    authority.close(browser, session, 'dispose'),
    authority.close(browser, session, 'dispose'),
  ])
  await authority.release(browser, 'task', 'reset')
  await authority.close(browser, session, 'reset')
  assert.equal(closes(browser.calls).length, 1)
})

test('a dead session is never handed back; the next open replaces it without closing it', async () => {
  const authority = new SessionAuthority()
  const browser = carrier()
  const dead = await authority.ensure(browser, 'task', undefined)
  browser.live.delete(dead) // the human closed the window
  assert.equal(authority.live(browser, 'task'), undefined)
  assert.equal(authority.ownerOf(dead), undefined)
  const fresh = await authority.ensure(browser, 'task', undefined)
  assert.notEqual(fresh, dead)
  assert.deepEqual(closes(browser.calls), [])
  assert.throws(() => authority.assertOwned('task', dead), { code: 'BROWSER_SESSION_OWNER_MISMATCH' })
})

test('a session cannot have two owners', async () => {
  const authority = new SessionAuthority()
  const browser = carrier()
  const mine = await authority.ensure(browser, 'a', undefined)
  const theirs = await authority.ensure(browser, 'b', undefined)
  assert.throws(() => authority.remember(browser, 'b', undefined, mine), { code: 'BROWSER_SESSION_OWNER_MISMATCH' })
  assert.equal(authority.sessionFor('b'), theirs, 'the refused bind changed nothing')
  assert.equal(authority.ownerOf(mine), 'a')
  assert.throws(() => authority.handle('b', mine), { code: 'BROWSER_SESSION_OWNER_MISMATCH' })
  assert.deepEqual(authority.handle('a', mine), { owner: 'a', session: mine })
  await authority.discard(browser, 'b', mine, 'open-failed')
  assert.deepEqual(closes(browser.calls), [], 'a failed open never closes another task\'s session')
})

test('cleanup detaches before it closes, in an observable order', async () => {
  const events = []
  const authority = new SessionAuthority({ observe: event => events.push(`${event.step}:${event.reason}`) })
  const browser = carrier()
  const session = await authority.ensure(browser, 'task', undefined)
  const close = browser.close
  browser.close = (id, options) => {
    events.push(`carrier.close:${authority.sessionFor('task') !== undefined ? 'still-mapped' : 'detached'}`)
    return close(id, options)
  }
  await authority.release(browser, 'task', 'reset', { releasePages: true })
  assert.deepEqual(events, ['detach:reset', 'close:reset', 'carrier.close:detached', 'closed:reset'])
  assert.deepEqual(closes(browser.calls), [['close', session, { releasePages: true }]])
})

test('a failed close still detaches and may be retried', async () => {
  const events = []
  const authority = new SessionAuthority({ observe: event => events.push(event.step) })
  const browser = carrier({ closeFails: true })
  const session = await authority.ensure(browser, 'task', undefined)
  await assert.rejects(authority.release(browser, 'task', 'reset'), /provider close failed/)
  assert.equal(authority.sessionFor('task'), undefined)
  await assert.rejects(authority.close(browser, session, 'dispose'), /provider close failed/)
  assert.deepEqual(events, ['detach', 'close', 'close-failed', 'close', 'close-failed'])
})

test('replacing a session closes the previous one and moves ownership', async () => {
  const authority = new SessionAuthority()
  const browser = carrier()
  const first = await authority.ensure(browser, 'task', undefined)
  authority.remember(browser, 'task', undefined, 'browser:other')
  await new Promise(setImmediate)
  assert.deepEqual(closes(browser.calls), [['close', first, undefined]])
  assert.equal(authority.ownerOf(first), undefined)
  assert.equal(authority.ownerOf('browser:other'), 'task')
})

test('replace opens a fresh session before retiring the live one', async () => {
  const authority = new SessionAuthority()
  const browser = carrier()
  const first = await authority.ensure(browser, 'task', undefined)
  const replacement = await authority.replace(browser, 'task', undefined)
  assert.notEqual(replacement, first)
  assert.equal(authority.sessionFor('task'), replacement)
  await new Promise(setImmediate)
  assert.deepEqual(closes(browser.calls), [['close', first, undefined]])
})

test('a failed replacement keeps the live session mapped and does not close it', async () => {
  const authority = new SessionAuthority()
  const browser = carrier()
  const first = await authority.ensure(browser, 'task', undefined)
  const open = browser.open
  browser.open = async () => { throw new Error('cannot launch') }
  await assert.rejects(authority.replace(browser, 'task', undefined), /cannot launch/)
  browser.open = open
  assert.equal(authority.live(browser, 'task'), first)
  assert.deepEqual(closes(browser.calls), [])
})

test('the shared default task closes at process exit, and a released one leaves no exit hook', async () => {
  const authority = new SessionAuthority()
  const browser = carrier()
  const before = exitCleanups.size
  const session = await authority.ensure(browser, 'default', undefined)
  assert.equal(exitCleanups.size, before + 1)
  const hook = [...exitCleanups].at(-1)
  hook()
  assert.deepEqual(closes(browser.calls), [['close', session, undefined]], 'the exit hook closes synchronously')
  assert.equal(exitCleanups.size, before)
  const again = await authority.ensure(browser, 'default', undefined)
  await authority.release(browser, 'default', 'reset')
  assert.equal(exitCleanups.size, before, 'released sessions unregister their exit hook')
  assert.equal(closes(browser.calls).at(-1)[1], again)
})

test('an owner scope that refuses the effect closes the new session and restores the previous one', async () => {
  const authority = new SessionAuthority()
  const browser = carrier()
  const previous = await authority.ensure(browser, 'task', undefined)
  const refusing = { effect() { throw new Error('scope disposed') } }
  assert.throws(() => authority.remember(browser, 'task', refusing, 'browser:new'), /scope disposed/)
  await new Promise(setImmediate)
  assert.equal(authority.sessionFor('task'), previous)
  assert.equal(authority.ownerOf(previous), 'task')
  assert.deepEqual(closes(browser.calls), [['close', 'browser:new', undefined]])
})

function mount(owner = 'task') {
  const calls = []
  let next = 0
  const live = new Set()
  const record = (name, result) => async (session, request) => {
    calls.push({ name, session, request })
    return typeof result === 'function' ? result(request) : result
  }
  const browser = {
    open: async label => { calls.push({ name: 'open', request: label }); const id = `browser:${++next}`; live.add(id); return id },
    openPanel: async () => undefined,
    exists: session => live.has(session),
    close: async (session, options) => { calls.push({ name: 'close', session, request: options }); live.delete(session) },
    openUrl: record('openUrl'),
    listTabs: record('listTabs', [{ id: 'tab-1', url: 'https://example.com/', active: true }]),
    snapshot: record('snapshot', { url: 'https://example.com/', title: 'Example', elements: [], truncated: false }),
    a11y: record('a11y', { url: 'https://example.com/', title: 'Example', count: 0, nodes: [], truncated: false }),
  }
  const tools = new Map()
  const scope = { cleanups: [], effect(effect) { this.cleanups.push(effect()) } }
  const exec = { signal: new AbortController().signal, agent: { id: owner, session: { header: { cwd: home } }, ctx: scope } }
  apply({ tools: { register: tool => tools.set(tool.name, tool) },
    systemPrompt: { section() {} }, effect() {}, get: name => name === 'browser' ? browser : undefined }, { surface: 'tools' })
  return { calls, live, scope, run: (name, args = {}) => {
    const consolidated = { list_tabs: ['tabs', { action: 'list' }], switch_tab: ['tabs', { action: 'switch' }], close_tab: ['tabs', { action: 'close' }] }[name]
    const toolName = consolidated?.[0] ?? name
    const toolArgs = consolidated === undefined ? args : { ...args, ...consolidated[1] }
    return tools.get('dsh_browser_' + toolName).execute(toolArgs, exec)
  } }
}

test('tools: concurrent builtin opens share one session', async () => {
  const { run, calls } = mount()
  await Promise.all([
    run('open', { url: 'https://example.com/a', surface: 'builtin' }),
    run('open', { url: 'https://example.com/b', surface: 'builtin' }),
  ])
  assert.equal(calls.filter(call => call.name === 'open').length, 1)
  assert.deepEqual(new Set(calls.filter(call => call.name === 'openUrl').map(call => call.session)), new Set(['browser:1']))
})

test('tools: agent dispose closes the task session and reads then require an explicit open', async () => {
  const { run, calls, scope } = mount()
  await run('open', { url: 'https://example.com/', surface: 'builtin' })
  for (const cleanup of scope.cleanups) cleanup()
  await new Promise(setImmediate)
  assert.deepEqual(calls.filter(call => call.name === 'close').map(call => call.session), ['browser:1'])
  await assert.rejects(run('a11y'), /nothing is open/)
})

test('tools: reset rejects an invalid scope instead of closing tabs', async () => {
  const { run, calls } = mount()
  await run('open', { url: 'https://example.com/', surface: 'builtin' })
  await assert.rejects(run('reset', { scope: 'everything' }), /scope/)
  assert.deepEqual(calls.filter(call => call.name === 'close'), [], 'no tab or session was closed')
})

test('tools: repeated reset with scope session closes once with pages released', async () => {
  const { run, calls } = mount()
  await run('open', { url: 'https://example.com/', surface: 'builtin' })
  assert.deepEqual(await run('reset', { scope: 'session' }), {
    reset: true,
    ok: true,
    action: 'reset_session',
    target: 'session',
    dispatch: 'ok',
    outcome: 'unknown',
    next: 'continue',
  })
  assert.deepEqual(await run('reset', { scope: 'session' }), {
    reset: true,
    ok: true,
    action: 'reset_session',
    target: 'session',
    dispatch: 'ok',
    outcome: 'unknown',
    next: 'continue',
  })
  assert.deepEqual(calls.filter(call => call.name === 'close'), [{ name: 'close', session: 'browser:1', request: { releasePages: true } }])
})

test('tools: a window closed by the human is not reused', async () => {
  const { run, calls, live } = mount()
  await run('open', { url: 'https://example.com/', surface: 'builtin' })
  live.clear()
  await assert.rejects(run('a11y'), /nothing is open/)
  await run('open', { url: 'https://example.com/', surface: 'builtin' })
  await run('a11y')
  assert.equal(calls.at(-1).session, 'browser:2')
})

test('tools: tab handles from another task are refused', async () => {
  const mine = mount('mine')
  const theirs = mount('theirs')
  await mine.run('open', { url: 'https://example.com/', surface: 'builtin' })
  await theirs.run('open', { url: 'https://example.com/', surface: 'builtin' })
  const { tabs } = await theirs.run('list_tabs')
  await assert.rejects(mine.run('switch_tab', { tabId: tabs[0].id }), /not open in this owner\/session/)
})


test('tools: handoff replaces the existing session instead of reusing it', async () => {
  mkdirSync(join(home, 'dsh-builtin-browser-host'), { recursive: true })
  writeFileSync(join(home, 'dsh-builtin-browser-host', 'settings.json'), JSON.stringify({
    schema: 'dsh.browser.settings/v1',
    browser: { channel: 'sidebar', allowHandoff: true },
  }))
  const unregister = registerCarrierChooser(() => {})
  try {
    const { run, calls } = mount()
    await run('open', { url: 'https://example.com/', surface: 'builtin' })
    const result = await run('handoff', { carrier: 'edge', url: 'https://example.com/', reason: 'validate replacement' })
    assert.equal(result.ok, true)
    assert.equal(result.handedOff, true)
    assert.equal(calls.filter(call => call.name === 'open').length, 2, 'handoff must open a new carrier session')
    await new Promise(setImmediate)
    assert.deepEqual(calls.filter(call => call.name === 'close').map(call => call.session), ['browser:1'])
    assert.equal(calls.filter(call => call.name === 'openUrl').at(-1).session, 'browser:2')
  } finally {
    unregister()
  }
})
