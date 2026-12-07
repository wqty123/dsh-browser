import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'

const directory = mkdtempSync(join(tmpdir(), 'sidebar-download-'))
const network = {
  requests: [],
  scenario(request) {
    request.emit('response', responseOf(Buffer.from('authenticated bytes')))
  },
  request(options) {
    this.requests.push(options)
    const request = new EventEmitter()
    request.followRedirect = () => { request.followed = true }
    request.abort = () => request.emit('abort')
    request.end = () => queueMicrotask(() => this.scenario(request))
    return request
  },
}
globalThis.__downloadElectron = { app: { whenReady: async () => {}, on() {} }, net: network, webContents: { getAllWebContents: () => [] } }
let source = readFileSync(new URL('../desktop-bridge/plugin-browser-bridge.js', import.meta.url), 'utf8')
source = source.replace(/import \{([^}]+)\} from ['"]electron['"]/, 'const {$1} = globalThis.__downloadElectron')
source = source.replace(/^start\(\)$/m, '').replace(/^main\(\)$/m, '')
source += '\nexport { downloadGuest };\n'
writeFileSync(join(directory, 'bridge.mjs'), source)
for (const name of ['guest-proxy.mjs', 'native-guests.mjs', 'download-commit.mjs', 'download-electron-network.mjs']) {
  writeFileSync(join(directory, name), readFileSync(new URL(`../desktop-bridge/${name}`, import.meta.url)))
}
const { downloadGuest } = await import(pathToFileURL(join(directory, 'bridge.mjs')))
after(() => {
  delete globalThis.__downloadElectron
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep))
  rmSync(directory, { recursive: true, force: true })
})
const guest = { session: { marker: 'authenticated-session' }, getURL: () => 'https://sidebar.example.test/panel' }
const parts = () => readdirSync(directory).filter(name => name.endsWith('.part'))

function responseOf(bytes, statusCode = 200, headers = {}) {
  const response = Readable.from([bytes], { objectMode: false })
  response.statusCode = statusCode
  response.headers = { 'content-length': [String(bytes.length)], ...headers }
  return response
}

test('download streams bytes through the guest session with cookies enabled', async () => {
  network.scenario = request => {
    request.emit('redirect', 302, 'GET', '/final')
    request.emit('response', responseOf(Buffer.from('authenticated bytes')))
  }
  const target = join(directory, 'valid.txt')
  const evidence = await downloadGuest(guest, 'https://example.com/file', target)
  assert.equal(readFileSync(target, 'utf8'), 'authenticated bytes')
  assert.equal(network.requests.at(-1).credentials, 'include')
  assert.equal(network.requests.at(-1).redirect, 'manual')
  assert.equal(network.requests.at(-1).session, guest.session)
  assert.deepEqual(network.requests.at(-1).headers, { referer: 'https://sidebar.example.test/' })
  assert.equal(evidence.mechanism, 'browser-session-network')
  assert.equal(evidence.finalOrigin, 'https://example.com')
  assert.equal(evidence.redirected, true)
  assert.deepEqual(parts(), [])
})

test('an existing destination survives and temporary download files are cleaned', async () => {
  network.scenario = request => request.emit('response', responseOf(Buffer.from('replacement')))
  const target = join(directory, 'existing.txt')
  writeFileSync(target, 'original')
  await assert.rejects(downloadGuest(guest, 'https://example.com/file', target), /EEXIST/)
  assert.equal(readFileSync(target, 'utf8'), 'original')
  assert.deepEqual(parts(), [])
})

test('interrupted responses leave no destination or partial file', async () => {
  network.scenario = request => {
    const response = responseOf(Buffer.from('partial'))
    response.headers = {}
    queueMicrotask(() => response.destroy(new Error('connection lost')))
    request.emit('response', response)
  }
  const target = join(directory, 'broken.txt')
  await assert.rejects(downloadGuest(guest, 'https://example.com/file', target), /connection lost/)
  assert.equal(existsSync(target), false)
  assert.deepEqual(parts(), [])
})

test('HTTP failures and declared oversized downloads never create a destination', async () => {
  const target = join(directory, 'blocked.txt')
  network.scenario = request => request.emit('response', responseOf(Buffer.alloc(0), 403))
  await assert.rejects(downloadGuest(guest, 'https://example.com/file', target), /403/)
  network.scenario = request => request.emit('response', responseOf(Buffer.alloc(0), 200, { 'content-length': [String(256 * 1024 * 1024 + 1)] }))
  await assert.rejects(downloadGuest(guest, 'https://example.com/file', target), /too large/)
  assert.equal(existsSync(target), false)
})

test('invalid URL schemes and relative paths are refused before network access', async () => {
  const before = network.requests.length
  await assert.rejects(downloadGuest(guest, 'file:///private', join(directory, 'private')), /HTTP/)
  await assert.rejects(downloadGuest(guest, 'https://example.com/file', 'relative.txt'), /absolute/)
  assert.equal(network.requests.length, before)
})
