import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'

const pages = new Map()
globalThis.__nativeInputElectron = {
  app: { whenReady: async () => {}, on() {}, getPath: () => tmpdir() },
  webContents: { getAllWebContents: () => [...pages.values()], fromId: id => pages.get(id) },
}
const folder = mkdtempSync(join(tmpdir(), 'bridge-native-input-'))
let source = readFileSync(new URL('../desktop-bridge/plugin-browser-bridge.js', import.meta.url), 'utf8')
source = source.replace(/import \{([^}]+)\} from ['"]electron['"]/, 'const {$1} = globalThis.__nativeInputElectron')
source = source.replace(/^start\(\)$/m, '').replace(/^main\(\)$/m, '')
source += '\nexport { sendCdp, nativeKeyEvent };\n'
writeFileSync(join(folder, 'bridge.mjs'), source)
writeFileSync(join(folder, 'guest-proxy.mjs'), readFileSync(new URL('../desktop-bridge/guest-proxy.mjs', import.meta.url)))
writeFileSync(join(folder, 'native-guests.mjs'), readFileSync(new URL('../desktop-bridge/native-guests.mjs', import.meta.url)))
writeFileSync(join(folder, 'download-commit.mjs'), readFileSync(new URL('../desktop-bridge/download-commit.mjs', import.meta.url)))
writeFileSync(join(folder, 'download-electron-network.mjs'), readFileSync(new URL('../desktop-bridge/download-electron-network.mjs', import.meta.url)))
const { sendCdp, nativeKeyEvent } = await import(pathToFileURL(join(folder, 'bridge.mjs')))
after(() => { delete globalThis.__nativeInputElectron; assert.ok(resolve(folder).startsWith(resolve(tmpdir()) + sep)); rmSync(folder, { recursive: true, force: true }) })

function page(id, type = 'webview') {
  const seen = { text: [], keys: [], cdp: [] }
  const guest = {
    id, getType: () => type, isDestroyed: () => false,
    insertText: async text => { seen.text.push(text) },
    sendInputEvent: event => { seen.keys.push(event) },
    focus: () => { assert.fail('input must preserve OS focus') },
    debugger: { isAttached: () => true, sendCommand: async (method, params) => { seen.cdp.push({ method, params }); return {} } },
  }
  pages.set(id, guest)
  return { guest, seen }
}

test('webview text and keys target the requested guest without CDP redirection or focus', async () => {
  pages.clear()
  const first = page(1), second = page(2)
  await sendCdp(2, 'Input.insertText', { text: '目标页面' })
  await sendCdp(2, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace' })
  await sendCdp(2, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace' })
  assert.deepEqual(first.seen, { text: [], keys: [], cdp: [] })
  assert.deepEqual(second.seen.text, ['目标页面'])
  assert.deepEqual(second.seen.keys.map(e => [e.type, e.keyCode]), [['keyDown', 'Backspace'], ['keyUp', 'Backspace']])
  assert.deepEqual(second.seen.cdp, [])
})

test('Enter and Space retain character input while key release adds no second character', async () => {
  const { seen } = page(3)
  await sendCdp(3, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', text: '\r' })
  await sendCdp(3, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', text: '\r' })
  await sendCdp(3, 'Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', text: ' ' })
  assert.deepEqual(seen.keys.map(e => [e.type, e.keyCode]), [['keyDown', 'Enter'], ['char', '\r'], ['keyUp', 'Enter'], ['keyDown', 'Space'], ['char', ' ']])
})

test('arrows, modifier bits and keypad flags survive native key conversion', () => {
  assert.deepEqual(nativeKeyEvent({ type: 'rawKeyDown', key: 'ArrowLeft', modifiers: 15, location: 3, autoRepeat: true }), {
    type: 'keyDown', keyCode: 'Left', modifiers: ['alt', 'control', 'meta', 'shift', 'isKeypad', 'isAutoRepeat'],
  })
  assert.throws(() => nativeKeyEvent({ type: 'wrong', key: 'Enter' }), /type/)
  assert.throws(() => nativeKeyEvent({ type: 'keyDown' }), /key/)
})

test('native failures reject and recover the guest queue without falling back to another input channel', async () => {
  const { guest, seen } = page(4)
  guest.insertText = async () => { throw new Error('renderer unavailable') }
  await assert.rejects(sendCdp(4, 'Input.insertText', { text: 'x' }), /renderer unavailable/)
  await sendCdp(4, 'Runtime.evaluate', { expression: '1' })
  assert.deepEqual(seen.cdp.map(e => e.method), ['Runtime.evaluate'])
})

test('non-webview targets retain their normal CDP path', async () => {
  const { seen } = page(5, 'window')
  await sendCdp(5, 'Input.insertText', { text: 'window' })
  assert.deepEqual(seen.text, [])
  assert.equal(seen.cdp[0].method, 'Input.insertText')
})

test('a hung CDP or native text command quarantines only its guest', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const native of [false, true]) {
    const id = native ? 71 : 70
    const { guest, seen } = page(id)
    const original = guest.debugger.sendCommand
    if (native) guest.insertText = () => new Promise(() => {})
    else guest.debugger.sendCommand = () => new Promise(() => {})
    const method = native ? 'Input.insertText' : 'Runtime.evaluate'
    const stuck = sendCdp(id, method, { text: 'x' })
    const rejected = assert.rejects(stuck, new RegExp(`cdp command ${method} on guest ${id} did not answer within 15000ms`))
    await sendCdp(5, 'Runtime.evaluate', {})
    t.mock.timers.tick(14_999)
    assert.deepEqual(seen.cdp, [])
    t.mock.timers.tick(1)
    await rejected
    guest.debugger.sendCommand = original
    await assert.rejects(sendCdp(id, 'Runtime.evaluate', {}), /close and reopen/)
    assert.equal(seen.cdp.length, 0)
    await sendCdp(5, 'Runtime.evaluate', {})
  }
})

test('an operation deadline sizes the bridge command timeout and carries a stable code', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const { guest } = page(73)
  guest.debugger.sendCommand = () => new Promise(() => {})
  const deadline = Date.now() + 20_000
  const stuck = sendCdp(73, 'Runtime.evaluate', { expression: 'while(1){}' }, undefined, deadline)
  const rejected = assert.rejects(stuck, error => {
    assert.equal(error.code, 'BROWSER_CDP_TIMEOUT')
    assert.match(error.message, /did not answer within 21000ms/)
    return true
  })
  // The command enters through its per-guest queue, so flush that microtask before
  // advancing time; otherwise the clock is ticked before the timer exists.
  await Promise.resolve()
  await Promise.resolve()
  t.mock.timers.tick(20_999)
  t.mock.timers.tick(1)
  await rejected
})

test('late command effects cannot overwrite a later command on the same page', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const native of [false, true]) {
    const id = native ? 75 : 74
    const { guest } = page(id)
    const effects = []
    let finish
    const execute = async (_method, params) => {
      if (params.text === 'old') await new Promise(resolve => { finish = resolve })
      effects.push(params.text)
      return {}
    }
    if (native) guest.insertText = text => execute('', { text })
    else guest.debugger.sendCommand = execute
    const method = native ? 'Input.insertText' : 'Runtime.evaluate'
    const first = assert.rejects(sendCdp(id, method, { text: 'old' }), /did not answer within 15000ms/)
    const queued = assert.rejects(sendCdp(id, method, { text: 'new' }), /close and reopen/)
    // Let the first command enter Chromium before advancing its deadline.
    await Promise.resolve()
    await Promise.resolve()
    t.mock.timers.tick(15_000)
    await Promise.all([first, queued])
    assert.deepEqual(effects, [])
    assert.deepEqual(effects, [], 'no later input was sent before the uncertain operation settled')
    finish()
    await new Promise(resolve => setImmediate(resolve))
    await sendCdp(id, method, { text: 'new' })
    assert.deepEqual(effects, ['old', 'new'], 'the page takes commands again once the late one settles')
    const replacement = page(id)
    await sendCdp(id, 'Runtime.evaluate', {})
    assert.equal(replacement.seen.cdp.length, 1, 'a replacement webContents is not quarantined')
  }
})

test('successful and rejected commands clear their timeout timers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { guest } = page(72)
  await sendCdp(72, 'Runtime.evaluate', {})
  guest.debugger.sendCommand = async () => { throw new Error('command failed') }
  await assert.rejects(sendCdp(72, 'Runtime.evaluate', {}), /command failed/)
  t.mock.timers.tick(30_000)
})
