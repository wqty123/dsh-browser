import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CredentialVault } from '../lib/host/credential-vault.js'
import { acquireSharedFileLock } from '../lib/host/shared-file-lock.js'

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))

function runChild(script, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => {
      if (code === 0) resolve(stdout)
      else reject(new Error(`child exited ${code}: ${stderr.slice(0, 500)}`))
    })
  })
}

test('independent processes serialize vault mutations without losing entries', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-vault-process-lock-'))
  t.after(() => { rmSync(directory, { recursive: true, force: true }) })
  const file = join(directory, 'vault.json')
  const keyFile = join(directory, 'vault.key')
  await CredentialVault.open(file, keyFile, { keyProtection: 'file-key' })
  const moduleUrl = pathToFileURL(join(packageRoot, 'lib/host/credential-vault.js')).href
  const child = `
    import { CredentialVault } from ${JSON.stringify(moduleUrl)}
    const [file, keyFile, worker] = process.argv.slice(1)
    const vault = await CredentialVault.open(file, keyFile, { keyProtection: 'file-key' })
    for (let index = 0; index < 4; index += 1) {
      await vault.add({ origin: 'https://worker-' + worker + '-' + index + '.example', username: 'user', password: 'test-password' })
    }
  `
  await Promise.all(Array.from({ length: 4 }, (_, worker) => runChild(child, [file, keyFile, String(worker)])))
  const reopened = await CredentialVault.open(file, keyFile, { keyProtection: 'file-key' })
  const origins = reopened.list().map(entry => entry.origin).sort()
  assert.equal(origins.length, 16)
  assert.equal(new Set(origins).size, 16)
  assert.equal(existsSync(`${file}.lock`), false, 'the last writer releases the mutation lock')
})

test('a lock left by a dead process is recovered without corrupting the vault file', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-vault-stale-lock-'))
  t.after(() => { rmSync(directory, { recursive: true, force: true }) })
  const file = join(directory, 'vault.json')
  const probe = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await new Promise(resolve => probe.once('close', resolve))
  const deadPid = probe.pid
  assert.equal(typeof deadPid, 'number')
  const lockPath = `${file}.lock`
  writeFileSync(lockPath, JSON.stringify({ pid: deadPid, token: 'stale-test-lock', at: new Date(Date.now() - 30_000).toISOString() }), { mode: 0o600 })
  const staleDate = new Date(Date.now() - 30_000)
  utimesSync(lockPath, staleDate, staleDate)
  const lock = await acquireSharedFileLock(file, 2_000)
  lock.release()
  assert.equal(existsSync(lockPath), false)

  writeFileSync(lockPath, '{"pid":', { mode: 0o600 })
  utimesSync(lockPath, staleDate, staleDate)
  const recovered = await acquireSharedFileLock(file, 2_000)
  recovered.release()
  assert.equal(existsSync(lockPath), false, 'an interrupted lock write is recovered after the stale window')
})

test('a lock past the stale window is recovered even while its recorded pid is still alive', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-vault-reused-pid-lock-'))
  t.after(() => { rmSync(directory, { recursive: true, force: true }) })
  const file = join(directory, 'vault.json')
  const lockPath = `${file}.lock`
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'reused-pid-lock', at: new Date(Date.now() - 30_000).toISOString() }), { mode: 0o600 })
  const staleDate = new Date(Date.now() - 30_000)
  utimesSync(lockPath, staleDate, staleDate)
  const lock = await acquireSharedFileLock(file, 2_000)
  lock.release()
  assert.equal(existsSync(lockPath), false, 'pid reuse by an unrelated live process must not keep an orphan lock busy forever')
})

test('a fresh lock held by a live process is never broken early', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-vault-live-lock-'))
  t.after(() => { rmSync(directory, { recursive: true, force: true }) })
  const file = join(directory, 'vault.json')
  const first = await acquireSharedFileLock(file, 2_000)
  await assert.rejects(acquireSharedFileLock(file, 300), /busy/, 'a live lock inside the stale window stays exclusive')
  first.release()
})

test('a live holder is never treated as stale, even past the stale window', { timeout: 20_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-vault-heartbeat-lock-'))
  t.after(() => { rmSync(directory, { recursive: true, force: true }) })
  const file = join(directory, 'vault.json')
  const lock = await acquireSharedFileLock(file, 2_000)
  await new Promise(resolve => setTimeout(resolve, 11_000))
  await assert.rejects(acquireSharedFileLock(file, 400), /busy/, 'a heartbeating live holder keeps the lock past the stale window')
  lock.release()
  const competitor = await acquireSharedFileLock(file, 2_000)
  competitor.release()
})

test('file-key migration protects the replacement key while holding the vault lock', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-vault-migration-lock-'))
  t.after(() => { rmSync(directory, { recursive: true, force: true }) })
  const file = join(directory, 'vault.json')
  const keyFile = join(directory, 'vault.key')
  const key = Buffer.alloc(32, 7)
  writeFileSync(file, JSON.stringify({
    schema: 'dsh.browser.credential-vault/v1',
    protector: { kind: 'electron-safe-storage', data: 'probe-envelope' },
    keyFingerprint: createHash('sha256').update(key).digest('base64'),
    entries: [],
  }), { mode: 0o600 })
  let protectSawLock = false
  await CredentialVault.open(file, keyFile, {
    keyProtection: 'file-key',
    unprotectKey: async () => key,
    protectKey: async () => {
      protectSawLock = existsSync(`${file}.lock`)
      writeFileSync(keyFile, key.toString('base64'), { mode: 0o600 })
      return { kind: 'file-key' }
    },
  })
  assert.equal(protectSawLock, true, 'the file key is published only while competing migrations are locked out')
  assert.equal(existsSync(keyFile), true)
})
