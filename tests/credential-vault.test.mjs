import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CredentialVault } from '../src/host/credential-vault.ts'

test('replacing a saved credential preserves its note unless a new note is supplied', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-credential-vault-'))
  t.after(() => { rmSync(directory, { recursive: true, force: true }) })
  const vault = await CredentialVault.open(join(directory, 'vault.json'), join(directory, 'vault.key'))
  await vault.add({ origin: 'https://example.com', username: 'user', password: 'old-secret', note: 'work account' })
  const replaced = await vault.add({ origin: 'https://example.com', username: 'user', password: 'new-secret' })
  assert.equal(replaced.note, 'work account')
  const used = await vault.use(replaced.id, 'https://example.com')
  assert.equal(used.password, 'new-secret')
})


test('credential use requires the complete scheme, host and port origin to match', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-credential-vault-'))
  t.after(() => { rmSync(directory, { recursive: true, force: true }) })
  const vault = await CredentialVault.open(join(directory, 'vault.json'), join(directory, 'vault.key'))
  const entry = await vault.add({ origin: 'https://login.example.com:8443/account/signin', username: 'user', password: 'secret' })
  assert.equal((await vault.use(entry.id, 'https://login.example.com:8443/another/path')).password, 'secret')
  for (const wrong of [
    'http://login.example.com:8443/account/signin',
    'https://sub.login.example.com:8443/account/signin',
    'https://login.example.com/account/signin',
    'https://login.example.com:9443/account/signin',
  ]) {
    await assert.rejects(vault.use(entry.id, wrong), /origin does not match/)
  }
})


test('protection diagnostics survive an unknown protector kind from a newer vault', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-credential-vault-'))
  t.after(() => { rmSync(directory, { recursive: true, force: true }) })
  const file = join(directory, 'vault.json')
  const vault = await CredentialVault.open(file, join(directory, 'vault.key'))
  await vault.add({ origin: 'https://example.com', username: 'user', password: 'secret' })
  const { readFileSync, writeFileSync } = await import('node:fs')
  const document = JSON.parse(readFileSync(file, 'utf8'))
  document.protector = { kind: 'future-keychain', data: 'opaque' }
  writeFileSync(file, JSON.stringify(document, null, 2), { mode: 0o600 })
  const info = vault.protection()
  assert.equal(info.backend, 'future-keychain')
  assert.equal(info.displayName, 'future-keychain')
  assert.equal(info.securityLevel, 'file-only')
})
