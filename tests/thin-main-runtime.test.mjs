import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

async function stagePackage(t, { includeRuntime = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'thin-main-runtime-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const packageRoot = join(root, 'package')
  mkdirSync(join(packageRoot, 'node_modules', 'electron'), { recursive: true })
  cpSync(new URL('../desktop-bridge', import.meta.url), join(packageRoot, 'desktop-bridge'), {
    recursive: true,
    filter: source => includeRuntime || !source.endsWith('native-host-runtime.mjs'),
  })
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: 'thin-main-runtime-test', version: '1.2.3', type: 'module' }))
  writeFileSync(join(packageRoot, 'node_modules', 'electron', 'package.json'), JSON.stringify({ name: 'electron', type: 'module', main: './index.mjs', exports: './index.mjs' }))
  writeFileSync(join(packageRoot, 'node_modules', 'electron', 'index.mjs'), `import { EventEmitter } from 'node:events'
class TestApp extends EventEmitter {
  isPackaged = false
  quit() {}
  exit() {}
}
const handlers = new Map()
export const app = new TestApp()
export const webContents = { getAllWebContents: () => [] }
export const net = { fetch: () => Promise.reject(new Error('network unavailable in test')) }
export const ipcMain = {
  handle(channel, handler) {
    if (handlers.has(channel)) throw new Error('duplicate handler')
    handlers.set(channel, handler)
  },
  removeHandler(channel) { handlers.delete(channel) },
}
export const ipcHandlers = handlers
export const session = { fromPartition: () => ({ cookies: {}, setPermissionRequestHandler: () => {}, setPermissionCheckHandler: () => {}, setDevicePermissionHandler: () => {}, setDisplayMediaRequestHandler: () => {}, on: () => {}, webRequest: { onBeforeRequest: () => {} } }) }
export class View {}
export class WebContentsView {}
`)
  const electron = await import(pathToFileURL(join(packageRoot, 'node_modules', 'electron', 'index.mjs')).href)
  const main = await import(pathToFileURL(join(packageRoot, 'desktop-bridge', 'main.mjs')).href)
  return { root, electron, main }
}

test('the Desktop main entry starts the plugin-owned runtime on a thin host', async t => {
  const { root, electron, main } = await stagePackage(t)
  const sender = { id: 'primary' }
  const api = {
    ...electron,
    thinBootstrap: 'dsh-browser thin bootstrapper revision 1',
    mainWindow: () => undefined,
    hostUrl: () => undefined,
    dshHome: join(root, 'home'),
    assertProductSender(event) {
      if (event.sender !== sender) throw new Error('unowned renderer')
    },
    onBeforeQuit: () => {},
  }
  const dispose = await main.start(api)
  t.after(dispose)
  const invoke = electron.ipcHandlers.get('dsh-browser:invoke')
  assert.equal(typeof invoke, 'function')
  const entered = await invoke({ sender }, { channel: 'dsh-browser:nativeViews.request', payload: { op: 'enter', owner: 'owner' } })
  assert.equal(entered.ok, true)
  assert.equal(typeof entered.result, 'string')
  const active = globalThis[Symbol.for('dsh-builtin-browser.bridge.active')]
  assert.equal(typeof active?.api?.browserGuests?.snapshot, 'function', 'the runtime fills the legacy browserGuests contract for the bridge')
  dispose()
  assert.equal(electron.ipcHandlers.has('dsh-browser:invoke'), false)
})

test('the Desktop main entry does not load the thin runtime on a legacy patched host', async t => {
  const { root, electron, main } = await stagePackage(t, { includeRuntime: false })
  const dispose = await main.start({
    ...electron,
    mainWindow: () => undefined,
    hostUrl: () => undefined,
    dshHome: join(root, 'legacy-home'),
    browserGuests: { snapshot: () => [] },
    onBeforeQuit: () => {},
  })
  t.after(dispose)
  assert.equal(electron.ipcHandlers.has('dsh-browser:invoke'), false, 'legacy hosts keep their own native-view IPC')
  dispose()
})
