import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { CredentialVault, openCredentialVault } from '../lib/host/credential-vault.js'

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-keychain-'))
  return { file: join(dir, 'credential-vault.json'), keyFile: join(dir, 'credential-vault.key') }
}

function corruptBase64(text) {
  return `${text.startsWith('A') ? 'B' : 'A'}${text.slice(1)}`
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
  assert.equal(migrated.protection().securityLevel, 'os-login')
  assert.equal(migrated.protection().migrationRecommended, false)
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

test('explicit file-key migration keeps the newly written key usable after restart', async () => {
  const { file, keyFile } = await fixture()
  let masterKey
  const first = await CredentialVault.open(file, keyFile, {
    keyProtection: 'os-required',
    protectKey: async key => {
      masterKey = Buffer.from(key)
      return { kind: 'electron-safe-storage', data: 'test-envelope' }
    },
  })
  const canary = 'file-key-migration-canary-77ac'
  const meta = await first.add({ origin: 'https://downgrade.example', username: 'alice', password: canary })
  const before = JSON.parse(await readFile(file, 'utf8'))
  const migrated = await CredentialVault.open(file, keyFile, {
    keyProtection: 'file-key',
    unprotectKey: async () => Buffer.from(masterKey),
  })
  assert.equal(migrated.protection().backend, 'file-key')
  assert.equal(migrated.protection().securityLevel, 'file-only')
  assert.equal(migrated.protection().migrationRecommended, true)
  assert.equal(existsSync(keyFile), true)
  const after = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(JSON.stringify(after.entries.find(entry => entry.id === meta.id).secret), JSON.stringify(before.entries.find(entry => entry.id === meta.id).secret))
  const reopened = await CredentialVault.open(file, keyFile, { keyProtection: 'file-key' })
  const credential = await reopened.use(meta.id, 'https://downgrade.example')
  assert.equal(credential.password, canary)
  credential.password = ''
  masterKey.fill(0)
})

test('migration preserves a concurrent edit and old instances cannot restore its envelope', async () => {
  const { file, keyFile } = await fixture()
  const original = await CredentialVault.open(file, keyFile, { keyProtection: 'file-key' })
  let release
  const gate = new Promise(resolve => { release = resolve })
  let masterKey
  const migration = CredentialVault.open(file, keyFile, {
    keyProtection: 'os-required',
    unprotectKey: async () => Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'base64'),
    protectKey: async key => {
      masterKey = Buffer.from(key)
      await gate
      return { kind: 'linux-secret-service', data: 'race-test-account' }
    },
  })
  await original.add({ origin: 'https://race-one.example', username: 'one', password: 'race-one-secret' })
  release()
  await migration
  await original.add({ origin: 'https://race-two.example', username: 'two', password: 'race-two-secret' })
  const document = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(document.protector.kind, 'linux-secret-service')
  assert.deepEqual(document.entries.map(entry => entry.origin).sort(), ['https://race-one.example', 'https://race-two.example'])
  masterKey.fill(0)
})

test('serialized vault opens cannot overwrite entries with a late empty setup', async () => {
  const { file, keyFile } = await fixture()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const firstOpen = openCredentialVault(file, keyFile, {
    keyProtection: 'file-key',
    protectKey: async (key, path, preference) => {
      await gate
      writeFileSync(path, key.toString('base64'), { mode: 0o600 })
      return { kind: 'file-key' }
    },
  })
  const secondOpen = openCredentialVault(file, keyFile, { keyProtection: 'file-key' })
  release()
  const first = await firstOpen
  await first.add({ origin: 'https://overlap.example', username: 'alice', password: 'overlap-secret' })
  const second = await secondOpen
  assert.deepEqual(second.list().map(entry => entry.origin), ['https://overlap.example'])
})

test('an unchanged vault cache is reused until any write invalidates it', async () => {
  const { file, keyFile } = await fixture()
  await openCredentialVault(file, keyFile, { keyProtection: 'file-key' })
  const first = await openCredentialVault(file, keyFile, { keyProtection: 'file-key' })
  const unchanged = await openCredentialVault(file, keyFile, { keyProtection: 'file-key' })
  assert.equal(unchanged, first)
  await first.add({ origin: 'https://cached.example', username: 'alice', password: 'cached-secret' })
  const afterWrite = await openCredentialVault(file, keyFile, { keyProtection: 'file-key' })
  assert.notEqual(afterWrite, first)
  assert.equal((await afterWrite.use(first.list()[0].id, 'https://cached.example')).password, 'cached-secret')
})

test('a stale cached vault write invalidates its protection state', async () => {
  const { file, keyFile } = await fixture()
  await openCredentialVault(file, keyFile, { keyProtection: 'file-key' })
  const first = await openCredentialVault(file, keyFile, { keyProtection: 'file-key' })
  const external = await CredentialVault.open(file, keyFile, { keyProtection: 'file-key' })
  await external.add({ origin: 'https://external-writer.example', username: 'alice', password: 'external-writer-secret' })
  await first.add({ origin: 'https://stale-writer.example', username: 'alice', password: 'stale-writer-secret' })
  const reopened = await openCredentialVault(file, keyFile, { keyProtection: 'file-key' })
  assert.notEqual(reopened, first)
  assert.deepEqual(reopened.list().map(entry => entry.origin).sort(), ['https://external-writer.example', 'https://stale-writer.example'])
})

test('a mismatched file key cannot add logins encrypted under the wrong key', async () => {
  const { file, keyFile } = await fixture()
  const original = await CredentialVault.open(file, keyFile, { keyProtection: 'file-key' })
  await original.add({ origin: 'https://matching.example', username: 'alice', password: 'matching-secret' })
  const { writeFile } = await import('node:fs/promises')
  await writeFile(keyFile, Buffer.alloc(32, 7).toString('base64'), { mode: 0o600 })
  await assert.rejects(CredentialVault.open(file, keyFile, { keyProtection: 'file-key' }), /cannot be decrypted/)
})

test('one damaged entry does not block healthy logins or keychain migration', async () => {
  const { file, keyFile } = await fixture()
  const original = await CredentialVault.open(file, keyFile, { keyProtection: 'file-key' })
  await original.add({ origin: 'https://damaged.example', username: 'damaged', password: 'damaged-secret' })
  const healthy = await original.add({ origin: 'https://healthy.example', username: 'healthy', password: 'healthy-secret' })
  const document = JSON.parse(await readFile(file, 'utf8'))
  const damaged = document.entries.find(entry => entry.username === 'damaged')
  damaged.secret.data = corruptBase64(damaged.secret.data)
  const { writeFile } = await import('node:fs/promises')
  await writeFile(file, JSON.stringify(document, null, 2), { mode: 0o600 })
  const reopened = await CredentialVault.open(file, keyFile, { keyProtection: 'file-key' })
  assert.equal((await reopened.use(healthy.id, 'https://healthy.example')).password, 'healthy-secret')
  const migrated = await CredentialVault.open(file, keyFile, {
    keyProtection: 'os-required',
    protectKey: async () => ({ kind: 'linux-secret-service', data: 'damaged-entry-test-account' }),
  })
  assert.equal(migrated.protection().backend, 'linux-secret-service')
})

test('legacy all-damaged entries can be removed but cannot hide a wrong-key write', async () => {
  const { file, keyFile } = await fixture()
  const original = await CredentialVault.open(file, keyFile, { keyProtection: 'file-key' })
  await original.add({ origin: 'https://legacy-damaged.example', username: 'old', password: 'old-secret' })
  const document = JSON.parse(await readFile(file, 'utf8'))
  delete document.keyFingerprint
  document.entries[0].secret.data = corruptBase64(document.entries[0].secret.data)
  const { writeFile } = await import('node:fs/promises')
  await writeFile(file, JSON.stringify(document, null, 2), { mode: 0o600 })
  const recovered = await CredentialVault.open(file, keyFile, { keyProtection: 'file-key' })
  assert.equal(recovered.list().length, 1)
  await assert.rejects(recovered.add({ origin: 'https://new.example', username: 'new', password: 'new-secret' }), /cannot be verified/)
  assert.equal(await recovered.remove(recovered.list()[0].id), true)
  await recovered.add({ origin: 'https://new.example', username: 'new', password: 'new-secret' })
  assert.equal((await recovered.use(recovered.list().find(entry => entry.origin === 'https://new.example').id, 'https://new.example')).password, 'new-secret')
})

test('removing part of a legacy vault with an unverified key does not fingerprint that key', async () => {
  const { file, keyFile } = await fixture()
  const original = await CredentialVault.open(file, keyFile, { keyProtection: 'file-key' })
  await original.add({ origin: 'https://legacy-one.example', username: 'one', password: 'one-secret' })
  await original.add({ origin: 'https://legacy-two.example', username: 'two', password: 'two-secret' })
  const originalKey = await readFile(keyFile, 'utf8')
  const document = JSON.parse(await readFile(file, 'utf8'))
  delete document.keyFingerprint
  document.entries[0].secret.data = corruptBase64(document.entries[0].secret.data)
  const { writeFile } = await import('node:fs/promises')
  await writeFile(file, JSON.stringify(document, null, 2), { mode: 0o600 })
  await writeFile(keyFile, Buffer.alloc(32, 9).toString('base64'), { mode: 0o600 })
  const unverified = await CredentialVault.open(file, keyFile, { keyProtection: 'file-key' })
  assert.equal(await unverified.remove(unverified.list()[0].id), true)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).keyFingerprint, undefined)
  await writeFile(keyFile, originalKey, { mode: 0o600 })
  const restored = await CredentialVault.open(file, keyFile, { keyProtection: 'file-key' })
  assert.equal(restored.list().length, 1)
})

test('overlapping first-time setup converges on one decryptable vault key', async () => {
  const { file, keyFile } = await fixture()
  let releaseFirst
  let releaseSecond
  const firstGate = new Promise(resolve => { releaseFirst = resolve })
  const secondGate = new Promise(resolve => { releaseSecond = resolve })
  const protect = gate => async key => {
    await Promise.resolve()
    if (!existsSync(keyFile)) writeFileSync(keyFile, key.toString('base64'), { mode: 0o600, flag: 'wx' })
    await gate
    return { kind: 'file-key' }
  }
  const firstOpen = CredentialVault.open(file, keyFile, { keyProtection: 'file-key', protectKey: protect(firstGate) })
  const secondOpen = CredentialVault.open(file, keyFile, { keyProtection: 'file-key', protectKey: protect(secondGate) })
  releaseFirst()
  releaseSecond()
  const [first, second] = await Promise.all([firstOpen, secondOpen])
  const firstEntry = await first.add({ origin: 'https://setup-race-one.example', username: 'one', password: 'setup-one-secret' })
  const secondEntry = await second.add({ origin: 'https://setup-race-two.example', username: 'two', password: 'setup-two-secret' })
  const reopened = await CredentialVault.open(file, keyFile, { keyProtection: 'file-key' })
  assert.equal((await reopened.use(firstEntry.id, 'https://setup-race-one.example')).password, 'setup-one-secret')
  assert.equal((await reopened.use(secondEntry.id, 'https://setup-race-two.example')).password, 'setup-two-secret')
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

test('file-key fallback exposes the OS keychain failure without exposing key material', async () => {
  const { file, keyFile } = await fixture()
  const vault = await CredentialVault.open(file, keyFile, {
    protectKey: async (key, path, _preference, _overwrite, diagnostics) => {
      diagnostics.osFailure = 'simulated OS keychain unavailable'
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeFile(path, key.toString('base64'), { mode: 0o600 })
      return { kind: 'file-key' }
    },
  })
  const protection = vault.protection()
  assert.equal(protection.backend, 'file-key')
  assert.equal(protection.securityLevel, 'file-only')
  assert.equal(protection.migrationRecommended, true)
  assert.equal(protection.reason, 'simulated OS keychain unavailable')
})
