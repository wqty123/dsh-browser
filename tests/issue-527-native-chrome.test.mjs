// #527: the Desktop native sidebar exposes stop, zoom and find through the host runtime
// instead of faking capabilities in the shared chrome.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import vm from 'node:vm'
import { createHash, randomUUID } from 'node:crypto'
import { NativeViewPage } from '../src/client/electron/NativeViewPage.ts'
import { BROWSER_SHORTCUT_EVENT } from '../src/client/browser/chrome-events.ts'

const flush = () => new Promise(resolve => setImmediate(resolve))
const target = { kind: 'https', url: 'https://example.test/', title: 'example.test' }
const plain = value => JSON.parse(JSON.stringify(value))

function clientFixture({ command, pluginBridge } = {}) {
  const calls = [], listeners = new Map()
  const native = { protocolVersion: 1,
    acquire: async () => ({ lease: 'lease-1' }),
    attach: async lease => { listeners.get(lease)?.({ stage: 'attached', generation: 'initial' }) },
    onState: (lease, listener) => { listeners.set(lease, listener); return () => listeners.delete(lease) },
    release: async () => {},
    command: command ?? (async (lease, method, params) => {
      calls.push({ lease, method, params })
      if (method === 'Runtime.evaluate') return { result: { value: { url: target.url, title: 'Native page' } } }
      if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ id: 1 }] }
      if (method === 'DshBrowser.findInPage') return { matches: 5, active: 2 }
      return {}
    }),
  }
  const page = new NativeViewPage({ tabId: 'tab-native', initial: undefined, persist() {}, openRequested() {} }, native,
    async () => 'slot', async () => 'workspace', 'session-native', undefined, undefined, pluginBridge)
  return { page, native, calls, listeners }
}

async function attached(fixture) {
  fixture.page.loadUrl(target)
  fixture.page.mount('viewport')
  await flush(); await flush()
}

test('native stop calls Page.stopLoading and clears loading after the command settles', async () => {
  const previous = globalThis.document
  globalThis.document = { getElementById: () => ({ dataset: {} }) }
  const f = clientFixture()
  try {
    await attached(f)
    assert.equal(f.page.getSnapshot().loading, true)
    f.page.stop()
    await flush(); await flush()
    assert.ok(f.calls.some(call => call.method === 'Page.stopLoading'), 'stop delegates to the host stopLoading command')
    assert.equal(f.page.getSnapshot().loading, false)
    await f.page.dispose()
  } finally { globalThis.document = previous }
})

test('native stop ignores the aborted navigation error for that revision', async () => {
  const previous = globalThis.document
  globalThis.document = { getElementById: () => ({ dataset: {} }) }
  let rejectNavigation
  const calls = []
  const f = clientFixture({ command: async (_lease, method, params) => {
    calls.push({ method, params })
    if (method === 'Page.navigate') return new Promise((_resolve, reject) => { rejectNavigation = reject })
    if (method === 'Runtime.evaluate') return { result: { value: { url: target.url, title: 'Native page' } } }
    if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ id: 1 }] }
    return {}
  } })
  try {
    await attached(f)
    assert.equal(f.page.getSnapshot().loading, true)
    f.page.stop()
    await flush(); await flush()
    assert.ok(calls.some(call => call.method === 'Page.stopLoading'))
    assert.equal(f.page.getSnapshot().loading, false)
    rejectNavigation(Object.assign(new Error('net::ERR_ABORTED'), { code: 'BROWSER_NAVIGATION_ABORTED' }))
    await flush(); await flush()
    assert.equal(f.page.getSnapshot().error, undefined, 'the expected abort must not surface as a page error')
    assert.notEqual(f.page.lifecycle.getSnapshot().stage, 'failed')
    await f.page.dispose()
  } finally { globalThis.document = previous }
})

test('native zoom clamps a stored preference, applies it on attach and only zooms the guest', async () => {
  const previous = globalThis.document
  globalThis.document = { getElementById: () => ({ dataset: {} }) }
  const f = clientFixture()
  try {
    f.page.zoom.setFactor(1.5)
    await attached(f)
    const zoomCall = f.calls.find(call => call.method === 'DshBrowser.setZoomFactor')
    assert.deepEqual(zoomCall?.params, { factor: 1.5 }, 'a preference selected before attach is replayed')
    assert.ok(f.calls.indexOf(zoomCall) < f.calls.findIndex(call => call.method === 'Page.navigate'), 'zoom is applied before navigation')
    f.page.zoom.setFactor(9)
    await flush()
    assert.deepEqual(f.calls.at(-1).params, { factor: 3 }, 'zoom-in cannot exceed 300%')
    f.page.zoom.setFactor(0.1)
    await flush()
    assert.deepEqual(f.calls.at(-1).params, { factor: 0.5 }, 'zoom-out cannot go below 50%')
    f.page.zoom.setFactor(1)
    await flush()
    assert.deepEqual(f.calls.at(-1).params, { factor: 1 }, 'reset reaches the guest as 100%')
    await f.page.dispose()
  } finally { globalThis.document = previous }
})

test('native find uses the host request id count and resets fresh-query state on stop', async () => {
  const previous = globalThis.document
  globalThis.document = { getElementById: () => ({ dataset: {} }) }
  const f = clientFixture()
  try {
    await attached(f)
    const findCalls = () => f.calls.filter(call => call.method === 'DshBrowser.findInPage')
    assert.deepEqual(await f.page.find.find('alpha', 'forward', true), { matches: 5, active: 2 })
    assert.deepEqual(findCalls().at(-1).params, { query: 'alpha', forward: true, findNext: true }, 'a fresh search starts a new session')
    await f.page.find.find('alpha', 'backward')
    assert.deepEqual(findCalls().at(-1).params, { query: 'alpha', forward: false, findNext: false }, 'same-query steps continue the session')
    await f.page.find.find('beta', 'forward', true)
    assert.deepEqual(findCalls().at(-1).params, { query: 'beta', forward: true, findNext: true }, 'a new query starts a new session')
    f.page.find.stop()
    await flush(); await flush()
    assert.ok(f.calls.some(call => call.method === 'DshBrowser.stopFindInPage'), 'closing the find bar clears the selection')
    await f.page.find.find('beta', 'forward')
    assert.equal(findCalls().at(-1).params.findNext, true, 'searching again after stop is a fresh session')
    await f.page.dispose()
  } finally { globalThis.document = previous }
})

test('native find clamps the reported active match into the match count', async () => {
  const previous = globalThis.document
  globalThis.document = { getElementById: () => ({ dataset: {} }) }
  const f = clientFixture({ command: async (_lease, method) => method === 'DshBrowser.findInPage' ? { matches: 2, active: 9 } : {} })
  try {
    await attached(f)
    assert.deepEqual(await f.page.find.find('alpha', 'forward', true), { matches: 2, active: 2 })
    await f.page.dispose()
  } finally { globalThis.document = previous }
})

test('native shortcut events reach the shared browser chrome only for the current lease', async () => {
  const previousDocument = globalThis.document, previousWindow = globalThis.window
  globalThis.document = { getElementById: () => ({ dataset: {} }) }
  const events = []
  globalThis.window = { dispatchEvent: event => { events.push(event); return true } }
  let handler
  const pluginBridge = { invoke: async () => {}, on: (channel, listener) => {
    assert.equal(channel, 'dsh-browser:browser-chrome-shortcut')
    handler = listener
    return () => { handler = undefined }
  } }
  const f = clientFixture({ pluginBridge })
  try {
    await attached(f)
    handler({ lease: 'other-lease', shortcut: 'find' })
    handler({ lease: 'lease-1', shortcut: 'not-a-shortcut' })
    assert.equal(events.length, 0)
    for (const shortcut of ['find', 'zoom-in', 'zoom-out', 'zoom-reset']) handler({ lease: 'lease-1', shortcut })
    assert.deepEqual(events.map(event => event.type), Array(4).fill(BROWSER_SHORTCUT_EVENT))
    assert.deepEqual(events.map(event => event.detail.shortcut), ['find', 'zoom-in', 'zoom-out', 'zoom-reset'])
    assert.ok(events.every(event => event.detail.tabId === 'tab-native'))
    await f.page.dispose()
    assert.equal(handler, undefined, 'disposal unsubscribes the native shortcut listener')
  } finally { globalThis.document = previousDocument; globalThis.window = previousWindow }
})

function hostRuntime() {
  const source = readFileSync(new URL('../desktop-bridge/native-host-runtime.mjs', import.meta.url), 'utf8')
    .replace(/^import .*;\n/gm, '')
    .replace('export function startNativeHostRuntime', 'function startNativeHostRuntime')
    .replace(/export \{[^}]+\};\s*$/, '')
  const context = vm.createContext({
    console, randomUUID, setTimeout, clearTimeout, URL, JSON, Date, Math, Promise, Set, Map, WeakMap, Array, Object, String, Number, Boolean, RegExp, Error, TypeError, Reflect, Buffer, TextDecoder, encodeURIComponent, decodeURIComponent, process,
    electronApp: { isPackaged: false, on: () => {}, once: () => {}, off: () => {}, exit: () => {} },
    electronIpcMain: { handle: () => {}, removeHandler: () => {} },
    electronSession: { fromPartition: () => ({ cookies: {}, setPermissionRequestHandler: () => {}, setPermissionCheckHandler: () => {}, setDevicePermissionHandler: () => {}, setDisplayMediaRequestHandler: () => {}, on: () => {}, webRequest: { onBeforeRequest: () => {} } }) },
    ElectronView: class { addChildView() {} },
    ElectronWebContentsView: class {},
    execFile: () => {}, createHash, chmod: async () => {}, mkdir: async () => {}, readFile$1: async () => '', rename: async () => {}, rm: async () => {}, writeFile: async () => {},
    dirname: value => value, join: (...values) => values.join('/'), setTimeout$1: async () => {}, promisify: fn => fn,
  })
  vm.runInContext(`${source}\nglobalThis.DesktopNativeViews = DesktopNativeViews;`, context)
  return context.DesktopNativeViews
}

function hostFixture() {
  const DesktopNativeViews = hostRuntime()
  const renderer = new EventEmitter()
  renderer.isDestroyed = () => false
  renderer.send = () => {}
  renderer.setZoomFactor = () => { throw new Error('the browser chrome must never zoom') }
  const window = { webContents: renderer, isDestroyed: () => false, contentView: { removeChildView() {} } }
  const service = new DesktopNativeViews(() => window, { release: async () => {}, reconcilePersistent: async () => {}, allowedNavigation: () => true })
  const webContents = new EventEmitter()
  let zoom = 1, requestId = 0
  const finds = [], stops = []
  Object.assign(webContents, {
    isDestroyed: () => false, getURL: () => target.url, getTitle: () => 'Example',
    getZoomFactor: () => zoom, setZoomFactor: factor => { zoom = factor },
    findInPage: (text, options) => { finds.push({ text, options }); return ++requestId },
    stopFindInPage: action => { stops.push(action) },
  })
  const native = { renderer, scope: 'scope', reservation: 'reservation', view: { webContents }, container: {},
    generation: 'generation', state: { stage: 'attached', generation: 'generation' }, slot: 'slot', queue: Promise.resolve() }
  service.views.set('lease-1', native)
  service.slots.set('slot', { renderer, scope: 'scope' })
  webContents.on('found-in-page', (_event, result) => service.noteFindResult(native, result))
  const call = (method, params) => service.command(renderer, 'lease-1', method, params)
  return { service, native, webContents, renderer, finds, stops, call, zoom: () => zoom }
}

test('the native host validates and applies guest zoom without touching the owner window', async () => {
  const f = hostFixture()
  assert.deepEqual(plain(await f.call('DshBrowser.setZoomFactor', { factor: 1.5 })), { factor: 1.5 })
  assert.equal(f.zoom(), 1.5)
  for (const factor of [0.49, 0.1, 3.01, 4, '1.5', null, NaN, Infinity]) {
    await assert.rejects(f.call('DshBrowser.setZoomFactor', { factor }), error => error.code === 'BROWSER_COMMAND_DENIED')
  }
  assert.equal(f.zoom(), 1.5, 'invalid factors do not reach webContents')
  const source = readFileSync(new URL('../desktop-bridge/native-host-runtime.mjs', import.meta.url), 'utf8')
  assert.match(source, /view\.webContents\.on\("found-in-page", \(_event, result\) => \{\s*this\.noteFindResult\(native, result\);/)
  assert.match(source, /native\.view\.webContents\.setZoomFactor\(input\.factor\)/, 'zoom changes the guest view, not the owner window')
})

test('the native host resolves a find only on the final result and clears selection on stop', async () => {
  const f = hostFixture()
  const pending = f.call('DshBrowser.findInPage', { query: 'alpha', forward: true, findNext: true })
  await flush()
  assert.deepEqual(plain(f.finds.at(-1)), { text: 'alpha', options: { forward: true, findNext: true } })
  const id = 1
  f.webContents.emit('found-in-page', {}, { requestId: id, matches: 2, activeMatchOrdinal: 1, finalUpdate: false })
  f.webContents.emit('found-in-page', {}, { requestId: id, matches: 5, activeMatchOrdinal: 2, finalUpdate: true })
  assert.deepEqual(plain(await pending), { matches: 5, active: 2 })
  const follow = f.call('DshBrowser.findInPage', { query: 'alpha', forward: false, findNext: false })
  await flush()
  assert.deepEqual(plain(f.finds.at(-1)), { text: 'alpha', options: { forward: false } }, 'follow-up searches omit findNext')
  f.webContents.emit('found-in-page', {}, { requestId: 2, matches: 5, activeMatchOrdinal: 1, finalUpdate: true })
  assert.deepEqual(plain(await follow), { matches: 5, active: 1 })
  assert.deepEqual(plain(await f.call('DshBrowser.stopFindInPage', {})), {})
  assert.deepEqual(f.stops, ['clearSelection'])
  await assert.rejects(f.call('DshBrowser.findInPage', { query: '', forward: true, findNext: true }), error => error.code === 'BROWSER_COMMAND_DENIED')
  await assert.rejects(f.call('DshBrowser.findInPage', { query: 'x'.repeat(501), forward: true, findNext: true }), error => error.code === 'BROWSER_COMMAND_DENIED')
})

test('native host Page.stopLoading bypasses a pending Page.navigate queue', async () => {
  const f = hostFixture()
  const sent = []
  let releaseNavigation
  Object.assign(f.webContents, { debugger: {
    isAttached: () => true,
    attach() {},
    sendCommand: (method, params) => {
      sent.push({ method, params })
      if (method === 'Page.navigate') return new Promise(resolve => { releaseNavigation = resolve })
      return Promise.resolve({})
    },
  } })
  const navigation = f.call('Page.navigate', { url: 'https://example.test/delay/10' })
  await flush()
  assert.equal(sent.at(-1)?.method, 'Page.navigate')
  assert.equal(typeof releaseNavigation, 'function', 'navigation is still waiting on the slow response')
  const stopped = await Promise.race([
    f.call('Page.stopLoading', {}),
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error('Stop waited behind the pending navigation')), 500)),
  ])
  assert.deepEqual(plain(stopped), {})
  assert.equal(sent.at(-1)?.method, 'Page.stopLoading', 'Stop reaches Chromium while navigate is outstanding')
  const next = await Promise.race([
    f.call('Page.getFrameTree'),
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error('queue stayed blocked after Stop')), 500)),
  ])
  assert.deepEqual(plain(next), {})
  assert.equal(sent.at(-1)?.method, 'Page.getFrameTree')
  releaseNavigation({ frameId: 'frame-1', loaderId: 'loader-1' })
  assert.equal((await navigation).frameId, 'frame-1')
})
