import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import vm from 'node:vm'
import { randomUUID } from 'node:crypto'

function region(source, name) {
  const marker = `//#region lib/types/${name}.js\n`
  const begin = source.indexOf(marker)
  assert.notEqual(begin, -1, `${name} region exists`)
  return source.slice(begin + marker.length, source.indexOf('//#endregion', begin))
}

function patchedRegion(name, context, exportName) {
  const source = gunzipSync(readFileSync(new URL('./fixtures/dsh-host-patch/main.after.js.gz', import.meta.url))).toString('utf8')
  vm.runInContext(`${region(source, name)}\nglobalThis.${exportName} = ${exportName}`, context)
  return context
}

function harnessError() {
  return class HarnessError extends Error {
    constructor(message, code) {
      super(message)
      this.code = code
    }
  }
}

function nativeViewsClass(timerApi = { setTimeout, clearTimeout }) {
  const context = vm.createContext({
    HarnessError: harnessError(),
    console,
    randomUUID,
    setTimeout: timerApi.setTimeout,
    clearTimeout: timerApi.clearTimeout,
    URL,
    WebContentsView: class {},
    View: class {},
    DESKTOP_IPC: { nativeViewState: 'native-state', nativeChildEvent: 'native-child' },
  })
  return patchedRegion('native-views', context, 'DesktopNativeViews').DesktopNativeViews
}

function browserGuestsClass(setTimeoutImpl) {
  const context = vm.createContext({
    HarnessError: harnessError(),
    console,
    randomUUID,
    setTimeout: setTimeoutImpl,
    clearTimeout: () => {},
    URL,
    createHash: () => ({ update: () => ({ digest: () => '' }) }),
    session: { fromPartition: () => ({}) },
    SidebarSessionCookies: { forSession: () => ({ restore: async () => {}, flush: async () => {} }) },
    app: { isPackaged: false },
  })
  return patchedRegion('browser-guests', context, 'DesktopBrowserGuests').DesktopBrowserGuests
}

test('all supported host patches publish logical closure before renderer teardown', () => {
  for (const name of ['rc3', 'rc5', 'v023-alpha3']) {
    const spec = JSON.parse(readFileSync(new URL(`../dsh-host-patch/${name}.json`, import.meta.url), 'utf8'))
    const main = spec.targets.find(target => target.id === 'main')
    const inserted = main.edits.map(edit => edit.after ?? '').join('\n')
    const marker = 'Logical closure must not wait for renderer teardown'
    assert.ok(inserted.includes(marker), `${name} marks the lifecycle revision`)
    assert.ok(inserted.indexOf('this.publish(id, native,') < inserted.indexOf('await this.policy.release(renderer, native.reservation)'), `${name} publishes closure before teardown`)
    assert.ok(inserted.includes('if (method === "Runtime.terminateExecution") return execute();'), `${name} bypasses the page queue for termination`)
    assert.ok(inserted.includes('const documentIndependentMethods = new Set'), `${name} has one authority for generation-independent commands`)
    assert.equal(main.marker, marker)
  }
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
  assert.deepEqual(events.map(event => [event.channel, event.value.lease, event.value.state.stage]), [['native-state', lease, 'closed']])
  assert.equal(service.snapshot().length, 0)
  await service.release(renderer, lease)
  await assert.rejects(service.release({ isDestroyed: () => false }, lease), /BROWSER_OWNER_UNKNOWN/)
})

test('guest release force-crashes only a renderer that ignores close', async () => {
  let forceClose
  const DesktopBrowserGuests = browserGuestsClass((callback, delay) => {
    assert.equal(delay, 1e3)
    forceClose = callback
    return {}
  })
  const owner = {}
  let destroyed = false
  let destroyListener
  const guest = {
    closes: 0,
    crashes: 0,
    isDestroyed: () => destroyed,
    once: (event, listener) => { if (event === 'destroyed') destroyListener = listener },
    close: options => {
      assert.equal(options?.waitForBeforeUnload, false)
      guest.closes += 1
    },
    forcefullyCrashRenderer: () => { guest.crashes += 1 },
  }
  const service = new DesktopBrowserGuests(() => undefined)
  service.leases.set('lease', { owner, partition: 'partition', attached: true, guest })

  let settled = false
  const release = service.release(owner, 'lease').then(() => { settled = true })
  await Promise.resolve()
  assert.equal(service.leases.has('lease'), false)
  assert.equal(guest.closes, 1)
  assert.equal(guest.crashes, 0)
  assert.equal(settled, false)

  forceClose()
  assert.equal(guest.crashes, 1)
  assert.equal(guest.closes, 2)
  destroyed = true
  destroyListener()
  await release
  assert.equal(settled, true)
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
