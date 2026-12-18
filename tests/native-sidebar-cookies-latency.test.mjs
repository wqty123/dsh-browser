import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import vm from 'node:vm'
import { createHash, randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'

function loadRuntime(overrides = {}) {
  const source = readFileSync(new URL('../desktop-bridge/native-host-runtime.mjs', import.meta.url), 'utf8')
    .replace(/^import .*;\n/gm, '')
    .replace('export function startNativeHostRuntime', 'function startNativeHostRuntime')
    .replace(/export \{[^}]+\};\s*$/, '')
  const context = vm.createContext({
    console,
    randomUUID,
    setTimeout,
    clearTimeout,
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
    access: async () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e },
    chmod: async () => {},
    mkdir: async () => {},
    readFile$1: async () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e },
    rename: async () => {},
    rm: async () => {},
    writeFile: async () => {},
    dirname: value => value.slice(0, value.lastIndexOf('/')) || value,
    join: (...values) => values.join('/'),
    setTimeout$1: async () => {},
    promisify: fn => fn,
    ...overrides,
  })
  vm.runInContext(`${source}\nglobalThis.DesktopNativeViews = DesktopNativeViews;\nglobalThis.SidebarSessionCookies = SidebarSessionCookies;`, context)
  return context
}

test('SidebarSessionCookies coalesces concurrent flush bursts and persists final state', async () => {
  let getCalls = 0
  let writeCalls = 0
  let currentCookieValue = 'v0'
  const cookieEmitter = new EventEmitter()
  cookieEmitter.get = async ({ session }) => {
    if (!session) return []
    getCalls++
    await new Promise(resolve => setTimeout(resolve, 25))
    return [{
      name: 'sid',
      value: currentCookieValue,
      domain: 'example.com',
      path: '/',
      secure: true,
      httpOnly: true,
      hostOnly: true,
      session: true,
      sameSite: 'unspecified',
    }]
  }
  cookieEmitter.set = async () => {}
  cookieEmitter.flushStore = async () => {}

  let lastWritten = ''
  const { SidebarSessionCookies } = loadRuntime({
    writeFile: async (_file, data) => { writeCalls++; lastWritten = String(data) },
    rename: async () => {},
  })

  const store = new SidebarSessionCookies({ cookies: cookieEmitter }, '/tmp/dsh-home')
  store.protect = async () => {}
  await store.restore()
  await store.flush()
  getCalls = 0
  writeCalls = 0

  const pending = []
  for (let i = 1; i <= 20; i++) {
    currentCookieValue = `v${i}`
    pending.push(store.flush())
  }
  await Promise.all(pending)
  assert.ok(getCalls <= 2, `expected coalesced flush (<=2 passes), got ${getCalls}`)
  assert.ok(writeCalls <= 2, `expected coalesced writes (<=2), got ${writeCalls}`)
  assert.ok(lastWritten.includes('"value":"v20"'))
  await store.shutdown()
})

test('SidebarSessionCookies backs off after protect() failure instead of retrying every flush', async () => {
  let protectCalls = 0
  const cookieEmitter = new EventEmitter()
  cookieEmitter.get = async () => []
  cookieEmitter.set = async () => {}
  cookieEmitter.flushStore = async () => {}

  const { SidebarSessionCookies } = loadRuntime()
  const store = new SidebarSessionCookies({ cookies: cookieEmitter }, '/tmp/dsh-home')
  store.protect = async () => {
    protectCalls++
    throw new Error('icacls failed')
  }
  await store.restore()
  for (let i = 0; i < 5; i++) {
    await assert.rejects(() => store.flush())
  }
  assert.equal(protectCalls, 1, 'protect() must not retry during backoff window')
  await store.shutdown().catch(() => {})
})

test('SidebarSessionCookies.restore() does not block on slow initial flush', async () => {
  let protectFinished = false
  const cookieEmitter = new EventEmitter()
  cookieEmitter.get = async () => []
  cookieEmitter.set = async () => {}
  cookieEmitter.flushStore = async () => {}

  const { SidebarSessionCookies } = loadRuntime()
  const store = new SidebarSessionCookies({ cookies: cookieEmitter }, '/tmp/dsh-home')
  store.protect = async () => {
    await new Promise(resolve => setTimeout(resolve, 200))
    protectFinished = true
  }

  const t0 = performance.now()
  await store.restore()
  const elapsed = performance.now() - t0
  assert.ok(elapsed < 80, `restore() should return without awaiting initial flush, took ${Math.round(elapsed)}ms`)
  assert.equal(protectFinished, false)
  await store.shutdown()
  assert.equal(protectFinished, true)
})

test('SidebarSessionCookies.protect() on win32 uses icacls.exe DACL-only hardening without PowerShell', async () => {
  const calls = []
  let fileExists = true
  const { SidebarSessionCookies } = loadRuntime({
    process: {
      ...process,
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', USERDOMAIN: 'SINAI', USERNAME: 'SiNai' },
    },
    access: async () => {
      if (!fileExists) {
        const err = new Error('ENOENT')
        err.code = 'ENOENT'
        throw err
      }
    },
    execFile: async (bin, args, opts) => {
      calls.push({ bin, args, opts })
    },
    dirname: value => value.slice(0, value.lastIndexOf('\\')),
    join: (...values) => values.join('\\'),
  })

  const cookieEmitter = new EventEmitter()
  cookieEmitter.get = async () => []
  cookieEmitter.set = async () => {}
  cookieEmitter.flushStore = async () => {}
  const store = new SidebarSessionCookies({ cookies: cookieEmitter }, 'C:\\Users\\SiNai\\.dsh')
  await store.protect()

  assert.equal(calls.length, 2, 'should harden directory and existing file')
  assert.equal(calls[0].bin, 'C:\\Windows\\System32\\icacls.exe')
  assert.deepEqual([...calls[0].args], [
    'C:\\Users\\SiNai\\.dsh\\dsh-builtin-browser-host',
    '/inheritance:r',
    '/grant:r',
    'SINAI\\SiNai:(OI)(CI)F',
  ])
  assert.equal(calls[1].bin, 'C:\\Windows\\System32\\icacls.exe')
  assert.deepEqual([...calls[1].args], [
    'C:\\Users\\SiNai\\.dsh\\dsh-builtin-browser-host\\desktop-session-cookies.json',
    '/inheritance:r',
    '/grant:r',
    'SINAI\\SiNai:F',
  ])
  assert.ok(calls.every(c => !c.bin.toLowerCase().includes('powershell')))

  calls.length = 0
  fileExists = false
  await store.protect()
  assert.equal(calls.length, 1, 'should skip file-level icacls when file does not exist yet')
})

test('Runtime.evaluate does not block on slow reconcilePersistent while Storage.setCookies still awaits it', async () => {
  let reconcileCalls = 0
  const reconcileDelayMs = 200
  const { DesktopNativeViews } = loadRuntime()
  const renderer = { isDestroyed: () => false, send: () => {} }
  const window = {
    webContents: renderer,
    isDestroyed: () => false,
    contentView: { removeChildView: () => {} },
  }
  const service = new DesktopNativeViews(() => window, {
    release: async () => {},
    reconcilePersistent: async () => {
      reconcileCalls++
      await new Promise(resolve => setTimeout(resolve, reconcileDelayMs))
    },
  })
  const debugger_ = {
    attached: true,
    isAttached: () => true,
    attach: () => {},
    sendCommand: async () => ({ ok: true }),
  }
  const native = {
    renderer,
    scope: 'scope',
    workspace: 'workspace',
    reservation: 'reservation',
    view: { webContents: { isDestroyed: () => false, debugger: debugger_, getURL: () => 'https://example.com/', getTitle: () => 'Example' } },
    container: {},
    generation: 'gen-1',
    state: { stage: 'document', generation: 'gen-1', frameId: 'f1', loaderId: 'l1' },
    slot: 'slot',
    queue: Promise.resolve(),
  }
  service.views.set('lease', native)
  service.slots.set('slot', { renderer, scope: 'scope', lease: 'lease' })

  const tEval = performance.now()
  await service.command(renderer, 'lease', 'Runtime.evaluate', { expression: 'document.title' })
  const evalElapsed = performance.now() - tEval
  assert.ok(evalElapsed < 80, `Runtime.evaluate should not block on reconcilePersistent, took ${Math.round(evalElapsed)}ms`)

  const tCookies = performance.now()
  await service.command(renderer, 'lease', 'Storage.setCookies', { cookies: [] })
  const cookiesElapsed = performance.now() - tCookies
  assert.ok(cookiesElapsed >= 180, `Storage.setCookies must await reconcilePersistent, took ${Math.round(cookiesElapsed)}ms`)
  assert.equal(reconcileCalls, 2)
})

test('navigation commit publishes document stage immediately without waiting for slow reconcilePersistent', async () => {
  const runtimeSrc = readFileSync(new URL('../desktop-bridge/native-host-runtime.mjs', import.meta.url), 'utf8')
  const committedBlock = runtimeSrc.slice(runtimeSrc.indexOf('const committed = () => {'), runtimeSrc.indexOf('native.acknowledge = committed;'))
  const publishIdx = committedBlock.indexOf('stage: "document"')
  const reconcileIdx = committedBlock.indexOf('reconcilePersistent')
  assert.ok(publishIdx > 0 && reconcileIdx > publishIdx, 'committed() must publish document stage before triggering reconcilePersistent()')
  assert.ok(!committedBlock.includes('await this.policy.reconcilePersistent'), 'committed() must not await reconcilePersistent()')
})
