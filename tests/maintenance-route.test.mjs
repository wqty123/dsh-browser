import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { automaticMaintenanceRouteDeps, createAutomaticMaintenanceHandler } from '../lib/browser-electron/maintenance-route.js'
import { SettingsStore } from '../lib/host/settings-store.js'
import { makeUnpackedInstall } from './fake-asar.mjs'

const job = { id: 'reinstall-fixture', action: 'reinstall', phase: 'armed', at: new Date().toISOString() }
function fixture(overrides = {}) {
  const calls = []
  const handler = createAutomaticMaintenanceHandler({ supported: () => true, read: () => undefined,
    start: async action => { calls.push(action); return { ...job, action } }, ...overrides })
  const request = async (options = {}) => {
    const req = Readable.from([options.body ?? '{"action":"reinstall"}'])
    req.method = options.method ?? 'POST'
    req.headers = { host: '127.0.0.1:3456', origin: 'http://127.0.0.1:3456', ...options.headers }
    req.socket = { remoteAddress: options.remoteAddress ?? '127.0.0.1' }
    const res = Object.assign(new EventEmitter(), { statusCode: 0, setHeader() {},
      writeHead(code) { this.statusCode = code }, end(text) { this.body = JSON.parse(text); this.emit('finish') } })
    await handler(req, res)
    return res
  }
  return { request, calls }
}
test('maintenance protocol starts only an explicit valid local POST and returns accepted, never installed', async () => {
  const f = fixture()
  const r = await f.request()
  assert.equal(r.statusCode, 202)
  assert.equal(r.body.protocol, 1)
  assert.equal(r.body.accepted, true)
  assert.equal(r.body.job.phase, 'armed')
  assert.deepEqual(f.calls, ['reinstall'])
})
test('status reads do not start maintenance and retain the durable last outcome', async () => {
  const last = { ...job, phase: 'completed', ok: true, restarted: true }
  const f = fixture({ read: () => last })
  const r = await f.request({ method: 'GET' })
  assert.equal(r.statusCode, 200)
  assert.deepEqual(r.body.job, last)
  assert.deepEqual(f.calls, [])
})
test('remote, forwarded, and foreign-origin requests cannot start maintenance', async () => {
  for (const options of [{ remoteAddress: '192.168.1.8' }, { headers: { 'x-forwarded-for': '127.0.0.1' } },
    { headers: { origin: 'https://untrusted.invalid' } }]) {
    const f = fixture()
    assert.equal((await f.request(options)).statusCode, 403)
    assert.deepEqual(f.calls, [])
  }
})
test('invalid bodies and unsupported methods never reach the worker', async () => {
  for (const options of [{ body: '{}' }, { body: 'null' }, { body: 'bad JSON' }, { body: 'x'.repeat(5000) }, { method: 'DELETE' }]) {
    const f = fixture()
    assert.ok([400, 405].includes((await f.request(options)).statusCode))
    assert.deepEqual(f.calls, [])
  }
})
test('worker startup failure is reported without claiming completion', async () => {
  const f = fixture({ start: async () => { throw new Error('broker could not arm') } })
  const r = await f.request()
  assert.equal(r.statusCode, 409)
  assert.equal(r.body.ok, false)
  assert.match(r.body.error, /could not arm/)
})
test('unsupported platforms cannot begin maintenance', async () => {
  const f = fixture({ supported: () => false })
  assert.equal((await f.request()).statusCode, 409)
  assert.deepEqual(f.calls, [])
})
test('worker commit happens only after the accepted response is finished', async () => {
  let committed
  const f = fixture({ commit: async id => { committed = id } })
  const r = await f.request()
  assert.equal(r.statusCode, 202)
  assert.equal(committed, job.id)
})

test('the progress language follows the explicit supported interface locale', async () => {
  for (const locale of ['zh', 'en']) {
    let supplied
    const f = fixture({ start: async (action, options) => { supplied = options; return { ...job, action } } })
    const r = await f.request({ body: JSON.stringify({ action: 'reinstall', locale }) })
    assert.equal(r.statusCode, 202)
    assert.deepEqual(supplied, { locale })
  }
})

test('unsupported progress language is rejected without starting a worker', async () => {
  const f = fixture()
  const r = await f.request({ body: '{"action":"reinstall","locale":"unexpected"}' })
  assert.equal(r.statusCode, 400)
  assert.deepEqual(f.calls, [])
})
test('the acknowledgement says whether the panel must open the Desktop menu', async () => {
  assert.equal((await fixture().request()).body.quit, 'menu', 'Windows hosts keep the menu handoff by default')
  assert.equal((await fixture({ quit: () => 'self' }).request()).body.quit, 'self', 'macOS quits through its own Apple event')
})

test('legacy actions and mode selection are rejected before worker startup', async () => {
  for (const body of [{ action: 'install' }, { action: 'reinstall', mode: 'profile' }, { action: 'reinstall', hostStatus: { state: 'loaded' } }]) {
    const f = fixture()
    assert.equal((await f.request({ body: JSON.stringify(body) })).statusCode, 400)
    assert.deepEqual(f.calls, [])
  }
})

test('the remove-bridge action starts an uninstall worker', async () => {
  const f = fixture()
  const r = await f.request({ body: JSON.stringify({ action: 'uninstall' }) })
  assert.equal(r.statusCode, 202)
  assert.deepEqual(f.calls, ['uninstall'])
})

test('the remove-bridge action persists the manual-install opt-out before starting maintenance', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-maintenance-route-'))
  const install = makeUnpackedInstall({ fixtureRoot: dir })
  const previous = process.env.DSH_DESKTOP_PATH
  process.env.DSH_DESKTOP_PATH = install
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_DESKTOP_PATH
    else process.env.DSH_DESKTOP_PATH = previous
    rmSync(dir, { recursive: true, force: true })
  })
  const settings = join(dir, 'settings.json')
  const store = new SettingsStore(settings)
  store.update({ bridge: { autoInstall: true } })
  const deps = automaticMaintenanceRouteDeps({ busy: () => false, updatePreference: patch => store.update(patch) })
  await assert.rejects(deps.start('uninstall'), /forbidden in a test process|requires DSH Desktop on Windows or macOS/)
  assert.equal(new SettingsStore(settings).get().bridge.autoInstall, false)
})

test('missing dependency preflight returns its structured error and never commits', async () => {
  let commits = 0
  const f = fixture({ start: async () => { throw Object.assign(new Error('Dependency missing'), { code: 'REINSTALL_DEPENDENCY_MISSING' }) }, commit: async () => { commits++ } })
  const r = await f.request()
  assert.equal(r.statusCode, 409)
  assert.equal(r.body.code, 'REINSTALL_DEPENDENCY_MISSING')
  assert.equal(commits, 0)
})

test('an interrupted or dead job reads as retryable; a finished or live one does not', async () => {
  const deadWorker = 2_000_000_000 - 1
  for (const [phase, workerPid, expected] of [
    ['cancelled', undefined, true],
    ['failed', undefined, true],
    ['completed', undefined, false],
    ['closing', deadWorker, true],
    ['closing', process.pid, false],
  ]) {
    const last = { ...job, phase, ...(workerPid === undefined ? {} : { workerPid }) }
    const f = fixture({ read: () => last })
    const r = await f.request({ method: 'GET' })
    assert.equal(r.statusCode, 200)
    assert.equal(r.body.retryable, expected, `phase ${phase} pid ${workerPid}`)
  }
})

test('no job means nothing to retry', async () => {
  const f = fixture()
  const r = await f.request({ method: 'GET' })
  assert.equal(r.statusCode, 200)
  assert.equal(r.body.retryable, undefined)
})

test('on Windows a live PID alone does not keep a dead worker alive: the worker pipe must answer', async (t) => {
  if (process.platform !== 'win32') { t.skip('Windows-only PID-reuse check'); return }
  const { maintenanceWorkerPipeName } = await import('../lib/browser-electron/automatic-maintenance.js')
  const { createServer } = await import('node:net')
  const pipe = maintenanceWorkerPipeName('reused-pid-home', 'job-id')
  // A live PID that is not the worker (this very process) plus the pipe it would have opened.
  // Nothing listens on it, so the worker is dead despite the PID looking alive.
  const dead = { ...job, phase: 'closing', workerPid: process.pid, workerPipe: pipe }
  assert.equal((await fixture({ read: () => dead }).request({ method: 'GET' })).body.retryable, true)
  // The same PID with its pipe actually answering is a live worker: not retryable.
  const server = createServer(socket => socket.destroy())
  await new Promise(resolve => { server.once('error', resolve); server.listen(pipe, () => resolve()) })
  try {
    assert.equal(server.listening, true)
    assert.equal((await fixture({ read: () => dead }).request({ method: 'GET' })).body.retryable, false)
  } finally { server.close() }
})
