import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import vm from 'node:vm'
import { createHash, randomUUID } from 'node:crypto'

function runtimeClasses(timerApi = { setTimeout, clearTimeout }) {
  const source = readFileSync(new URL('../desktop-bridge/native-host-runtime.mjs', import.meta.url), 'utf8')
    .replace(/^import .*;\n/gm, '')
    .replace('export function startNativeHostRuntime', 'function startNativeHostRuntime')
    .replace(/export \{[^}]+\};\s*$/, '')
  const context = vm.createContext({
    console,
    randomUUID,
    setTimeout: timerApi.setTimeout,
    clearTimeout: timerApi.clearTimeout,
    URL,
    JSON,
    Date,
    Math,
    Promise,
    Set,
    Map,
    WeakMap,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    TypeError,
    Reflect,
    Buffer,
    TextDecoder,
    encodeURIComponent,
    decodeURIComponent,
    process,
    electronApp: { isPackaged: false, on: () => {}, once: () => {}, off: () => {}, exit: () => {} },
    electronIpcMain: { handle: () => {}, removeHandler: () => {} },
    electronSession: { fromPartition: () => ({ cookies: {}, setPermissionRequestHandler: () => {}, setPermissionCheckHandler: () => {}, setDevicePermissionHandler: () => {}, setDisplayMediaRequestHandler: () => {}, on: () => {}, webRequest: { onBeforeRequest: () => {} } }) },
    ElectronView: class { addChildView() {} },
    ElectronWebContentsView: class {},
    execFile: () => {},
    createHash,
    chmod: async () => {},
    mkdir: async () => {},
    readFile$1: async () => '',
    rename: async () => {},
    rm: async () => {},
    writeFile: async () => {},
    dirname: value => value,
    join: (...values) => values.join('/'),
    setTimeout$1: async () => {},
    promisify: fn => fn,
  })
  vm.runInContext(`${source}\nglobalThis.DesktopNativeViews = DesktopNativeViews;\nglobalThis.DesktopBrowserGuests = DesktopBrowserGuests;\nglobalThis.startNativeHostRuntime = startNativeHostRuntime;`, context)
  return context
}

function nativeViewsClass(timerApi = { setTimeout, clearTimeout }) {
  return runtimeClasses(timerApi).DesktopNativeViews
}

function browserGuestsClass(setTimeoutImpl = setTimeout) {
  return runtimeClasses({ setTimeout: setTimeoutImpl, clearTimeout: () => {} }).DesktopBrowserGuests
}

test('supported thin host patches leave logical closure ordering to the plugin runtime', () => {
  const runtime = readFileSync(new URL('../desktop-bridge/native-host-runtime.mjs', import.meta.url), 'utf8')
  const marker = 'Logical closure must not wait for renderer teardown'
  assert.ok(runtime.includes(marker), 'the plugin runtime marks the lifecycle revision')
  assert.ok(runtime.indexOf('this.publish(id, native,') < runtime.indexOf('await this.policy.release(renderer, native.reservation)'), 'closure is published before teardown')
  assert.match(runtime, /if \(method === "Runtime\.terminateExecution" \|\| method === "Page\.stopLoading"\) \{/, 'termination and Stop bypass the page queue')
  assert.ok(runtime.includes('native.queue = Promise.resolve();'), 'successful terminate resets the queue for the quarantine probe')
  assert.ok(runtime.includes('const documentIndependentMethods = new Set'), 'one authority owns generation-independent commands')
  for (const name of ['rc3', 'rc5', 'v023-alpha2', 'v023-alpha3', 'v023-alpha4', 'v030-alpha1', 'v030-rc1', 'v030-rc2', 'v030-rc3', 'v030-rc4', 'v030-rc5', 'v040-alpha1', 'v040-rc1', 'v040-rc2', 'v041-alpha1']) {
    const spec = JSON.parse(readFileSync(new URL(`../dsh-host-patch/${name}.json`, import.meta.url), 'utf8'))
    const main = spec.targets.find(target => target.id === 'main')
    const inserted = main.edits.map(edit => edit.after ?? '').join('\n')
    assert.equal(inserted.includes(marker), false, `${name} no longer carries native lifecycle logic`)
    assert.equal(main.marker, 'dsh-browser thin bootstrapper revision 1')
    for (const capability of ['BrowserWindow', 'WebContentsView', 'ipcMain', 'session', 'assertProductSender', 'onBeforeQuit', 'thinBootstrap']) {
      assert.ok(inserted.includes(capability), `${name} passes ${capability} to the plugin main entry`)
    }
  }
})


test('the Desktop main entry feature-detects thin bootstrapper capabilities', () => {
  const main = readFileSync(new URL('../desktop-bridge/main.mjs', import.meta.url), 'utf8')
  assert.ok(main.includes("typeof api?.thinBootstrap === 'string'"), 'thin bootstrap marker selects the plugin-owned runtime')
  assert.ok(main.includes("await import('./native-host-runtime.mjs')"), 'legacy hosts do not load the thin runtime')
  assert.equal(main.includes("from './native-host-runtime.mjs'"), false, 'the runtime import stays lazy')
})


test('quit cancellation before will-quit leaves the plugin IPC surface alive', async () => {
  const context = runtimeClasses()
  const app = new EventEmitter()
  app.isPackaged = false
  app.exit = () => {}
  app.quit = () => {}
  const handlers = new Map()
  const ipc = {
    handle: (channel, handler) => handlers.set(channel, handler),
    removeHandler: channel => handlers.delete(channel),
  }
  const runtime = context.startNativeHostRuntime({
    app,
    ipcMain: ipc,
    mainWindow: () => undefined,
    hostUrl: () => undefined,
    assertProductSender: () => {},
  })
  assert.equal(handlers.has('dsh-browser:invoke'), true)
  app.emit('before-quit', { preventDefault: () => {} })
  assert.equal(handlers.has('dsh-browser:invoke'), true, 'a canceled quit confirmation must not drain the runtime')
  app.emit('will-quit', { preventDefault: () => {} })
  assert.equal(handlers.has('dsh-browser:invoke'), false, 'an approved quit drains the runtime')
  await runtime.stop()
})


test('a dispose-started shutdown still gets the quit watchdog and re-quit recovery', async () => {
  let scheduled = 0
  const context = runtimeClasses({
    setTimeout: () => { scheduled += 1; return 0 },
    clearTimeout: () => {},
  })
  const app = new EventEmitter()
  app.isPackaged = false
  app.exit = () => {}
  app.quit = () => {}
  const handlers = new Map()
  const ipc = {
    handle: (channel, handler) => handlers.set(channel, handler),
    removeHandler: channel => handlers.delete(channel),
  }
  const runtime = context.startNativeHostRuntime({
    app,
    ipcMain: ipc,
    mainWindow: () => undefined,
    hostUrl: () => undefined,
    assertProductSender: () => {},
  })
  const stopped = runtime.stop()
  assert.equal(scheduled, 0, 'extension disposal alone does not invent a quit watchdog')
  app.emit('will-quit', { preventDefault: () => {} })
  assert.equal(scheduled, 1, 'the quit path owns the watchdog even when disposal started shutdown first')
  await stopped
})

test('the generic plugin IPC bridge is origin-checked and namespace-restricted', async () => {
  const context = runtimeClasses()
  const handlers = new Map()
  context.electronIpcMain.handle = (channel, handler) => handlers.set(channel, handler)
  const sender = { id: 'primary' }
  const runtime = context.startNativeHostRuntime({
    mainWindow: () => undefined,
    hostUrl: () => undefined,
    dshHome: '/tmp/dsh-home',
    assertProductSender(event) {
      if (event.sender !== sender) throw new Error('unowned renderer')
    },
    onBeforeQuit: () => {},
  })
  const invoke = handlers.get('dsh-browser:invoke')
  assert.equal(typeof invoke, 'function')
  runtime.registerChannel('dsh-browser:test', (_event, payload) => ({ echoed: payload }))
  assert.deepEqual(JSON.parse(JSON.stringify(await invoke({ sender }, { channel: 'dsh-browser:test', payload: { value: 1 } }))), { ok: true, result: { echoed: { value: 1 } } })
  for (const channel of ['other:test', 'dsh-browser:invoke']) {
    const answer = await invoke({ sender }, { channel, payload: {} })
    assert.equal(answer.ok, false, channel)
    assert.equal(answer.code, 'BROWSER_COMMAND_DENIED')
  }
  const alien = await invoke({ sender: { id: 'alien' } }, { channel: 'dsh-browser:test', payload: {} })
  assert.equal(alien.ok, false)
  assert.equal(alien.code, 'BROWSER_COMMAND_DENIED')

  const noValidatorHandlers = new Map()
  context.electronIpcMain.handle = (channel, handler) => noValidatorHandlers.set(channel, handler)
  const ownerContents = { on: () => {}, once: () => {}, off: () => {}, isDestroyed: () => false }
  const noValidator = context.startNativeHostRuntime({ mainWindow: () => ({ webContents: ownerContents, isDestroyed: () => false, on: () => {}, once: () => {}, off: () => {} }) })
  const unvalidated = await noValidatorHandlers.get('dsh-browser:invoke')({ sender }, { channel: 'dsh-browser:test', payload: {} })
  assert.equal(unvalidated.ok, false)
  assert.equal(unvalidated.code, 'BROWSER_COMMAND_DENIED')
  await noValidator.stop()
  const missing = await invoke({ sender }, { channel: 'dsh-browser:missing', payload: {} })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'BROWSER_COMMAND_DENIED')
  const invalidNative = await invoke({ sender }, { channel: 'dsh-browser:nativeViews.request', payload: {} })
  assert.equal(invalidNative.ok, false)
  assert.notEqual(invalidNative.result?.ok, false, 'native answers are not wrapped in a second envelope')
  const entered = await invoke({ sender }, { channel: 'dsh-browser:nativeViews.request', payload: { op: 'enter', owner: 'owner' } })
  assert.equal(entered.ok, true)
  assert.equal(typeof entered.result, 'string', 'successful native answers are unwrapped exactly once')
})

test('native release closes the lease before wedged renderer teardown settles', async () => {
  const DesktopNativeViews = nativeViewsClass()
  const events = []
  const renderer = { isDestroyed: () => false, send: (channel, value) => events.push({ channel, value }) }
  const removed = []
  const window = {
    webContents: renderer,
    isDestroyed: () => false,
    contentView: { removeChildView: view => removed.push(view) },
  }
  const policy = { release: () => new Promise(() => {}) }
  const service = new DesktopNativeViews(() => window, policy)
  const lease = 'lease-wedged'
  const container = {}
  const native = {
    renderer,
    scope: 'scope',
    reservation: 'reservation',
    view: { webContents: { isDestroyed: () => false, getURL: () => 'https://example.test/', getTitle: () => 'example' } },
    container,
    generation: 'generation',
    state: { stage: 'document', generation: 'generation' },
    slot: 'slot',
    queue: Promise.resolve(),
  }
  service.views.set(lease, native)
  service.slots.set('slot', { renderer, scope: 'scope', lease })

  await service.release(renderer, lease)

  assert.equal(service.views.has(lease), false)
  assert.equal(service.slots.has('slot'), false)
  assert.deepEqual(removed, [container])
  assert.deepEqual(events.map(event => [event.channel, event.value.lease, event.value.state.stage]), [['dsh-browser:native-view-state', lease, 'closed']])
  assert.equal(service.snapshot().length, 0)
  await service.release(renderer, lease)
  await assert.rejects(service.release({ isDestroyed: () => false }, lease), /BROWSER_OWNER_UNKNOWN/)
})

test('guest release revokes the lease without waiting for renderer destruction', async () => {
  const DesktopBrowserGuests = browserGuestsClass()
  const owner = {}
  const guest = {
    closes: 0,
    isDestroyed: () => false,
    once: () => {},
    close: options => {
      assert.equal(options?.waitForBeforeUnload, false)
      guest.closes += 1
    },
  }
  const service = new DesktopBrowserGuests(() => undefined)
  service.leases.set('lease', { owner, partition: 'partition', attached: true, guest })

  await service.release(owner, 'lease')

  assert.equal(service.leases.has('lease'), false)
  assert.equal(guest.closes, 1)
})

test('native terminateExecution is recovery control plane before document acknowledgement', async () => {
  const timers = []
  const DesktopNativeViews = nativeViewsClass({
    setTimeout: (callback, delay) => {
      assert.equal(delay, 15e3)
      timers.push({ callback })
      return timers.length
    },
    clearTimeout: id => { if (id !== undefined) timers[id - 1].cleared = true },
  })
  const renderer = { isDestroyed: () => false, send: () => {} }
  const window = {
    webContents: renderer,
    isDestroyed: () => false,
    contentView: { removeChildView: () => {} },
  }
  const service = new DesktopNativeViews(() => window, {
    release: async () => {},
    reconcilePersistent: async () => {},
  })
  const sent = []
  let finishHung
  const debugger_ = {
    attached: false,
    isAttached() { return this.attached },
    attach() { this.attached = true },
    sendCommand(method) {
      sent.push(method)
      if (method === 'Runtime.evaluate') return new Promise(resolve => { finishHung = () => resolve({}) })
      return Promise.resolve({})
    },
  }
  const native = {
    renderer,
    scope: 'scope',
    workspace: 'workspace',
    reservation: 'reservation',
    view: { webContents: { isDestroyed: () => false, debugger: debugger_, getURL: () => 'https://example.test/', getTitle: () => 'example' } },
    container: {},
    generation: 'before-hang',
    state: { stage: 'document', generation: 'before-hang' },
    slot: 'slot',
    queue: Promise.resolve(),
  }
  service.views.set('lease', native)
  service.slots.set('slot', { renderer, scope: 'scope', lease: 'lease' })

  const hung = service.command(renderer, 'lease', 'Runtime.evaluate', { expression: 'while(1){}' })
  for (let index = 0; index < 4; index++) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent, ['Runtime.evaluate'])

  native.state = { stage: 'attached', generation: 'next-document' }
  native.generation = 'next-document'
  let terminated = false
  const terminate = service.command(renderer, 'lease', 'Runtime.terminateExecution').then(() => { terminated = true })
  for (let index = 0; index < 4; index++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(terminated, true)
  assert.deepEqual(sent, ['Runtime.evaluate', 'Runtime.terminateExecution'])

  finishHung()
  await hung
  await terminate
})

test('a native command timeout does not free the page queue before its effect settles', async () => {
  const timers = []
  const DesktopNativeViews = nativeViewsClass({
    setTimeout: callback => { timers.push({ callback }); return timers.length },
    clearTimeout: id => { if (id !== undefined) timers[id - 1].cleared = true },
  })
  const service = new DesktopNativeViews(() => undefined, {})
  const sent = []
  let finishHung
  const debugger_ = {
    isAttached: () => true,
    attach: () => {},
    sendCommand(method) {
      sent.push(method)
      if (sent.length === 1) return new Promise(resolve => { finishHung = () => resolve({}) })
      return Promise.resolve({})
    },
  }
  const native = {
    view: { webContents: { isDestroyed: () => false, debugger: debugger_ } },
    state: { stage: 'document', generation: 'generation' },
    generation: 'generation',
    queue: Promise.resolve(),
  }
  service.views.set('lease', native)

  const hung = service.send(native, 'Runtime.evaluate', { expression: 'while(1){}' })
  for (let index = 0; index < 4; index++) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent, ['Runtime.evaluate'])
  timers[0].callback()
  await assert.rejects(hung, /BROWSER_DOCUMENT_TIMEOUT/)

  const probe = service.send(native, 'Page.getFrameTree')
  for (let index = 0; index < 4; index++) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent, ['Runtime.evaluate'])

  finishHung()
  for (let index = 0; index < 6; index++) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent, ['Runtime.evaluate', 'Page.getFrameTree'])
  await probe
})

test('a timed-out read-only frame-tree probe cannot wedge later page actions', async () => {
  const timers = []
  const DesktopNativeViews = nativeViewsClass({
    setTimeout: callback => { timers.push({ callback }); return timers.length },
    clearTimeout: id => { if (id !== undefined) timers[id - 1].cleared = true },
  })
  const service = new DesktopNativeViews(() => undefined, {})
  const sent = []
  let finishHung
  const debugger_ = {
    isAttached: () => true,
    attach: () => {},
    sendCommand(method) {
      sent.push(method)
      if (sent.length === 1) return new Promise(resolve => { finishHung = () => resolve({}) })
      return Promise.resolve({})
    },
  }
  const native = {
    view: { webContents: { isDestroyed: () => false, debugger: debugger_ } },
    state: { stage: 'document', generation: 'generation' },
    generation: 'generation',
    queue: Promise.resolve(),
  }
  service.views.set('lease', native)
  const timedOut = service.send(native, 'Page.getFrameTree')
  for (let index = 0; index < 4; index++) await new Promise(resolve => setImmediate(resolve))
  timers[0].callback()
  await assert.rejects(timedOut, /BROWSER_DOCUMENT_TIMEOUT/)
  const action = service.send(native, 'Runtime.evaluate', { expression: '1' })
  for (let index = 0; index < 6; index++) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent, ['Page.getFrameTree', 'Runtime.evaluate'], 'a read-only orphan no longer blocks the next action')
  await action
  finishHung()
})

test('native terminateExecution resets the timed-out queue for its quarantine probe', async () => {
  const timers = []
  const DesktopNativeViews = nativeViewsClass({
    setTimeout: callback => { timers.push({ callback }); return timers.length },
    clearTimeout: id => { if (id !== undefined) timers[id - 1].cleared = true },
  })
  const service = new DesktopNativeViews(() => undefined, {})
  const sent = []
  let finishHung
  const debugger_ = {
    isAttached: () => true,
    attach: () => {},
    sendCommand(method, params) {
      sent.push(method)
      if (method === 'Runtime.evaluate' && params?.expression === 'hang') return new Promise(resolve => { finishHung = () => resolve({}) })
      return Promise.resolve({})
    },
  }
  const native = {
    view: { webContents: { isDestroyed: () => false, debugger: debugger_ } },
    state: { stage: 'document', generation: 'generation' },
    generation: 'generation',
    queue: Promise.resolve(),
  }
  service.views.set('lease', native)
  const hung = service.send(native, 'Runtime.evaluate', { expression: 'hang' })
  for (let index = 0; index < 4; index++) await new Promise(resolve => setImmediate(resolve))
  timers[0].callback()
  await assert.rejects(hung, /BROWSER_DOCUMENT_TIMEOUT/)
  await service.send(native, 'Runtime.terminateExecution')
  const probe = service.send(native, 'Runtime.evaluate', { expression: 'probe' })
  for (let index = 0; index < 6; index++) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent, ['Runtime.evaluate', 'Runtime.terminateExecution', 'Runtime.evaluate'])
  await probe
  finishHung()
})

test('a native command uses its caller deadline instead of the fixed 15s timeout', async () => {
  const timers = []
  const DesktopNativeViews = nativeViewsClass({
    setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length },
    clearTimeout: id => { if (id !== undefined) timers[id - 1].cleared = true },
  })
  const service = new DesktopNativeViews(() => undefined, {})
  const native = {
    view: { webContents: { isDestroyed: () => false, debugger: { isAttached: () => true, attach: () => {}, sendCommand: () => new Promise(() => {}) } } },
    state: { stage: 'document', generation: 'generation' }, generation: 'generation', queue: Promise.resolve(),
  }
  service.views.set('lease', native)
  const pending = service.send(native, 'Runtime.evaluate', { expression: '1' }, undefined, Date.now() + 30_000)
  for (let index = 0; index < 4; index++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(timers.length, 1)
  assert.ok(timers[0].delay > 15_000 && timers[0].delay <= 31_000, `deadline governs the native timeout (got ${timers[0].delay}ms)`)
  timers[0].callback()
  await assert.rejects(pending, /BROWSER_DOCUMENT_TIMEOUT/)
})

test('a native caller-budget timeout leaves the lease available for provider quarantine probes', async () => {
  const timers = []
  const DesktopNativeViews = nativeViewsClass({
    setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length },
    clearTimeout: id => { if (id !== undefined) timers[id - 1].cleared = true },
  })
  const service = new DesktopNativeViews(() => undefined, {})
  const renderer = { isDestroyed: () => false, send: () => {} }
  const native = {
    renderer, scope: 'scope', slot: 'slot', container: {},
    view: { webContents: { isDestroyed: () => false, debugger: { isAttached: () => true, attach: () => {}, sendCommand: () => new Promise(() => {}) } } },
    state: { stage: 'document', generation: 'generation' }, generation: 'generation', queue: Promise.resolve(),
  }
  service.views.set('lease', native)
  service.slots.set('slot', { renderer, scope: 'scope', lease: 'lease' })
  const pending = service.command(renderer, 'lease', 'Runtime.evaluate', { expression: '1' }, Date.now() + 30_000)
  for (let index = 0; index < 4; index++) await new Promise(resolve => setImmediate(resolve))
  timers[0].callback()
  await assert.rejects(pending, /BROWSER_DOCUMENT_TIMEOUT/)
  assert.equal(service.views.has('lease'), true, 'the provider quarantine path still owns this lease')
  assert.equal(service.slots.has('slot'), true)
  assert.equal(native.state.stage, 'document')
})

test('native guest registry forwards the bridge deadline to the native command', async () => {
  let received
  const { nativeGuestRegistry } = await import('../desktop-bridge/native-guests.mjs')
  const registry = nativeGuestRegistry(() => ({
    snapshot: () => [{ lease: 'lease', scope: 'scope', state: {} }],
    command: (...args) => { received = args; return {} },
    release: async () => {}, fetch: async () => ({}),
  }))
  const guest = registry.get('lease')
  await guest.debugger.sendCommand('Page.getFrameTree', {}, 'session?', 12345)
  assert.deepEqual(received.slice(0, 3), ['scope', 'lease', 'Page.getFrameTree'])
  assert.equal(received[4], 12345, 'native command receives the explicit request deadline')
})
test('an autofill arm on a new native view primes the renderer before its first CDP command', async () => {
  const DesktopNativeViews = nativeViewsClass()
  const service = new DesktopNativeViews(() => undefined, {})
  const renderer = { isDestroyed: () => false, send: () => {} }
  let finishPrime
  const loaded = []
  const sent = []
  const contents = new EventEmitter()
  contents.isDestroyed = () => false
  contents.getURL = () => ''
  contents.getTitle = () => ''
  contents.loadURL = url => {
    loaded.push(url)
    return new Promise(resolve => { finishPrime = () => resolve() })
  }
  contents.debugger = new EventEmitter()
  contents.debugger.isAttached = () => true
  contents.debugger.attach = () => {}
  contents.debugger.sendCommand = method => {
    sent.push(method)
    return Promise.resolve({})
  }
  const view = { webContents: contents }

  const { lease } = service.install(renderer, 'scope', 'workspace', 'reservation', view, true)
  const native = service.views.get(lease)
  assert.deepEqual(loaded, ['about:blank'])

  const command = service.armAutofill(native, { source: '(() => {})()', token: 'token', maxWaitMs: 1000 })
  for (let index = 0; index < 4; index++) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent, [])

  finishPrime()
  await command
  assert.equal(sent[0], 'Page.enable')
  clearTimeout(native.documentTimer)
  clearTimeout(native.autofill?.timer)
})

test('a submission binding after did-start but before the CDP commit still reaches native autofill polling', async () => {
  const DesktopNativeViews = nativeViewsClass()
  const service = new DesktopNativeViews(() => undefined, { reconcilePersistent: async () => {} })
  const renderer = { isDestroyed: () => false, send: () => {} }
  const contents = new EventEmitter()
  contents.isDestroyed = () => false
  contents.getURL = () => 'https://httpbin.org/forms/post'
  contents.getTitle = () => 'form'
  contents.debugger = new EventEmitter()
  contents.debugger.isAttached = () => true
  contents.debugger.attach = () => {}
  contents.debugger.sendCommand = async (method, params = {}) => {
    if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 }
    return {}
  }
  const view = { webContents: contents }
  const { lease } = service.install(renderer, 'scope', 'workspace', 'reservation', view)
  const native = service.views.get(lease)
  native.state = { stage: 'document', generation: native.generation, frameId: 'frame-1', loaderId: 'document-1' }

  await service.armAutofill(native, { source: '(() => {})()', token: 'token', maxWaitMs: 1000 })
  assert.equal(native.autofillContextId, 42)
  contents.emit('did-start-navigation', {}, 'https://httpbin.org/post', false, true)
  contents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
    name: '__dshBrowserAutofill',
    executionContextId: 42,
    payload: JSON.stringify({
      token: 'token',
      kind: 'profile-record',
      entries: [
        { kind: 'name', value: 'Alice Example' },
        { kind: 'tel', value: '5550100123' },
        { kind: 'email', value: 'alice@example.test' },
      ],
    }),
  })
  assert.equal(native.autofill.events.length, 1, 'the final pre-commit binding event survives Electron navigation startup')
  assert.equal(native.autofill.events[0].kind, 'profile-record')

  contents.debugger.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'frame-2' } })
  assert.equal(native.autofillContextId, undefined, 'the old world is retired at the ordered CDP commit')
  contents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
    name: '__dshBrowserAutofill',
    executionContextId: 42,
    payload: JSON.stringify({ token: 'token', kind: 'profile-record', entries: [{ kind: 'name', value: 'Late' }] }),
  })
  assert.equal(native.autofill.events.length, 1, 'post-commit stale-world events remain rejected')
  clearTimeout(native.documentTimer)
  clearTimeout(native.autofill?.timer)
})

test('a navigation-interrupted autofill arm keeps partial installation valid for retry', async () => {
  const DesktopNativeViews = nativeViewsClass()
  const service = new DesktopNativeViews(() => undefined, { reconcilePersistent: async () => {} })
  const renderer = { isDestroyed: () => false, send: () => {} }
  const contents = new EventEmitter()
  contents.isDestroyed = () => false
  contents.getURL = () => 'https://httpbin.org/forms/post'
  contents.getTitle = () => 'form'
  contents.debugger = new EventEmitter()
  contents.debugger.isAttached = () => true
  contents.debugger.attach = () => {}
  let failEvaluation = true
  contents.debugger.sendCommand = async (method, params = {}) => {
    if (method === 'Runtime.evaluate' && failEvaluation) throw new Error('target navigated')
    if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 }
    return {}
  }
  const view = { webContents: contents }
  const { lease } = service.install(renderer, 'scope', 'workspace', 'reservation', view)
  const native = service.views.get(lease)
  native.state = { stage: 'document', generation: native.generation, frameId: 'frame-1', loaderId: 'document-1' }

  const input = { source: '(() => {})()', token: 'token', maxWaitMs: 1000 }
  await assert.rejects(service.armAutofill(native, input), /target navigated/)
  assert.ok(native.autofill, 'a partially installed arm remains armed for the retry')
  contents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
    name: '__dshBrowserAutofill',
    executionContextId: 42,
    payload: JSON.stringify({ token: 'token', kind: 'profile-record', entries: [{ kind: 'email', value: 'alice@example.test' }] }),
  })
  assert.equal(native.autofill.events.length, 1, 'emissions from the partially installed persistent script are not dropped')

  failEvaluation = false
  await service.armAutofill(native, input)
  assert.equal(native.autofillContextId, 42)
  const polled = service.pollAutofill(native).events
  assert.equal(polled.length, 1)
  assert.equal(polled[0].kind, 'profile-record')
  clearTimeout(native.documentTimer)
  clearTimeout(native.autofill?.timer)
})

test('renderer priming does not leave about:blank in native sidebar history', async () => {
  const DesktopNativeViews = nativeViewsClass()
  const service = new DesktopNativeViews(() => undefined, { reconcilePersistent: async () => {} })
  const renderer = { isDestroyed: () => false, send: () => {} }
  let url = ''
  const entries = []
  const contents = new EventEmitter()
  contents.isDestroyed = () => false
  contents.getURL = () => url
  contents.getTitle = () => ''
  contents.loadURL = target => {
    url = target
    entries.push({ url: target })
    return Promise.resolve()
  }
  contents.navigationHistory = {
    length: () => entries.length,
    getEntryAtIndex: index => entries[index],
    removeEntryAtIndex: index => { entries.splice(index, 1); return true },
  }
  contents.debugger = new EventEmitter()
  contents.debugger.isAttached = () => true
  contents.debugger.attach = () => {}
  contents.debugger.sendCommand = method => {
    if (method === 'Page.getFrameTree') return Promise.resolve({ frameTree: { frame: { id: 'frame', loaderId: 'document', url } } })
    return Promise.resolve({})
  }
  const view = { webContents: contents }

  const { lease } = service.install(renderer, 'scope', 'workspace', 'reservation', view, true)
  const native = service.views.get(lease)
  for (let index = 0; index < 4; index++) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(entries.map(entry => entry.url), ['about:blank'])

  url = 'https://example.test/'
  entries.push({ url })
  contents.emit('did-navigate')
  for (let index = 0; index < 8; index++) await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(entries.map(entry => entry.url), ['https://example.test/'])
  assert.equal(native.primedBlankHistory, false)
  assert.equal(native.state.stage, 'document')
  clearTimeout(native.documentTimer)
})
