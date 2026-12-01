import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CredentialVault } from '../lib/browser-electron/credential-vault.js'
import { acquireVaultFileLock } from '../lib/browser-electron/vault-file-lock.js'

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
  const moduleUrl = pathToFileURL(join(packageRoot, 'lib/browser-electron/credential-vault.js')).href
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
  const lock = await acquireVaultFileLock(file, 2_000)
  lock.release()
  assert.equal(existsSync(lockPath), false)

  writeFileSync(lockPath, '{"pid":', { mode: 0o600 })
  utimesSync(lockPath, staleDate, staleDate)
  const recovered = await acquireVaultFileLock(file, 2_000)
  recovered.release()
  assert.equal(existsSync(lockPath), false, 'an interrupted lock write is recovered after the stale window')
})
