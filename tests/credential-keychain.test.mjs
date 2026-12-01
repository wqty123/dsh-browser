import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CredentialVault } from '../lib/browser-electron/credential-vault.js'

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-keychain-'))
  return { file: join(dir, 'credential-vault.json'), keyFile: join(dir, 'credential-vault.key') }
}

test('file-key vault migrates by replacing only the master-key envelope', async () => {
  const { file, keyFile } = await fixture()
  const first = await CredentialVault.open(file, keyFile, { keyProtection: 'file-key' })
  const canary = 'keychain-migration-canary-8f41'
  const meta = await first.add({ origin: 'https://migration.example', username: 'alice', password: canary })
  const before = JSON.parse(await readFile(file, 'utf8'))
  const beforeSecret = JSON.stringify(before.entries.find(entry => entry.id === meta.id).secret)
  let masterKey
  const migrated = await CredentialVault.open(file, keyFile, {
    keyProtection: 'os-required',
    protectKey: async key => {
      masterKey = Buffer.from(key)
      return { kind: 'linux-secret-service', data: 'test-envelope' }
    },
    unprotectKey: async envelope => envelope.kind === 'file-key'
      ? Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'base64')
      : Buffer.from(masterKey),
  })
  assert.equal(migrated.protection().backend, 'linux-secret-service')
  const after = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(after.protector.kind, 'linux-secret-service')
  assert.equal(JSON.stringify(after.entries.find(entry => entry.id === meta.id).secret), beforeSecret)
  const reopened = await CredentialVault.open(file, keyFile, {
    keyProtection: 'os-required',
    unprotectKey: async () => Buffer.from(masterKey),
  })
  const credential = await reopened.use(meta.id, 'https://migration.example')
  assert.equal(credential.password, canary)
  credential.password = ''
  masterKey.fill(0)
  assert.equal((await readFile(file, 'utf8')).includes(canary), false)
})

test('os-required never silently falls back and file-key preference does not migrate', async () => {
  const { file, keyFile } = await fixture()
  await CredentialVault.open(file, keyFile, { keyProtection: 'file-key' })
  await assert.rejects(CredentialVault.open(file, keyFile, {
    keyProtection: 'os-required',
    protectKey: async () => { throw new Error('no OS keychain backend is available for the credential vault') },
  }), /no OS keychain backend/)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).protector.kind, 'file-key')
  let migrationAttempts = 0
  const unchanged = await CredentialVault.open(file, keyFile, {
    keyProtection: 'file-key',
    protectKey: async () => { migrationAttempts += 1; return { kind: 'file-key' } },
  })
  assert.equal(unchanged.protection().backend, 'file-key')
  assert.equal(migrationAttempts, 0)
})
