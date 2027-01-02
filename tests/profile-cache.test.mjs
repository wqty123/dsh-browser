import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BROWSER_PROFILE_DIR } from '../assets/browser-policy.mjs'
import { profileStorage } from '../lib/browser-electron/profile-cache.js'
import { acquireProfileLease } from '../lib/browser-electron/profile-lease.js'

test('DSH storage is lazy, isolated, and locked during cleanup', async t => {
  const home = await mkdtemp(join(tmpdir(), 'profile-cache-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = join(home, BROWSER_PROFILE_DIR)
  const profile = join(root, 'edge-profile')
  const primary = join(profile, 'Default')
  assert.deepEqual(await profileStorage(home, 'edge', false), { total: 0, cache: 0 })
  assert.deepEqual(await readdir(home), [])
  await assert.rejects(profileStorage(home, '../other', true))
  for (const name of ['Cache', 'Code Cache', 'GPUCache', 'Local Storage', 'Network', 'Service Worker']) {
    await mkdir(join(primary, name), { recursive: true })
    await writeFile(join(primary, name, 'data'), 'abc')
  }
  assert.deepEqual(await profileStorage(home, 'edge', false), { total: 18, cache: 9 })
  const lease = await acquireProfileLease(profile)
  try { await assert.rejects(profileStorage(home, 'edge', true)) } finally { await lease.release() }
  await writeFile(join(profile, 'SingletonLock'), '')
  await assert.rejects(profileStorage(home, 'edge', true))
  await rm(join(profile, 'SingletonLock'))
  assert.deepEqual(await profileStorage(home, 'edge', true), { total: 9, cache: 0 })
  for (const name of ['Local Storage', 'Network', 'Service Worker']) {
    assert.equal(await readFile(join(primary, name, 'data'), 'utf8'), 'abc')
  }
  await symlink(join(primary, 'Network'), join(primary, 'Cache'), 'junction')
  await assert.rejects(profileStorage(home, 'edge', true))
  await symlink(profile, join(root, 'chrome-profile'), 'junction')
  await assert.rejects(profileStorage(home, 'chrome', true))
  assert.equal(await readFile(join(primary, 'Network', 'data'), 'utf8'), 'abc')
})

test('storage endpoint rejects personal, temporary, mismatched and nonlocal profiles', async () => {
  const { profileStorageHandler } = await import('../lib/browser-electron/profile-cache.js')
  const settings = { browser: { channel: 'edge', systemProfile: 'user' }, cookies: { persist: true } }
  const handle = profileStorageHandler(() => settings)
  const req = { method: 'POST', socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost', origin: 'http://localhost', 'x-dsh-profile': 'edge' } }
  let code
  const res = { writeHead(status) { code = status }, end() {} }
  await handle(req, res)
  assert.equal(code, 409)
  settings.browser.systemProfile = 'plugin'
  settings.cookies.persist = false
  await handle(req, res)
  assert.equal(code, 409)
  settings.cookies.persist = true
  req.headers['x-dsh-profile'] = 'chrome'
  await handle(req, res)
  assert.equal(code, 409)
  req.socket.remoteAddress = '192.0.2.1'
  await handle(req, res)
  assert.equal(code, 403)
})
