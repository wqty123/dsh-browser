import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CredentialVault, openCredentialVault } from '../src/host/credential-vault.ts'
import { generateTotp, parseTotpSecret } from '../src/host/totp.ts'
import { generateStrongPassword } from '../src/host/password-generator.ts'

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-credential-upgrade-'))
  t.after(() => { rmSync(directory, { recursive: true, force: true }) })
  return { file: join(directory, 'vault.json'), keyFile: join(directory, 'vault.key') }
}

test('TOTP matches RFC 6238 vectors and parses otpauth URIs', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
  assert.equal(generateTotp(secret, 59_000).code, '287082')
  assert.equal(generateTotp(`otpauth://totp/example?secret=${secret}&digits=8&period=30`, 59_000).code, '94287082')
  assert.equal(generateTotp(`otpauth://totp/example?secret=${secret}&digits=8&period=30`, 1_111_111_109_000).code, '07081804')
  assert.deepEqual(parseTotpSecret(' gez dgnbv-gy3tqojq '), { secret: 'GEZDGNBVGY3TQOJQ', digits: 6, period: 30 })
})

test('soft-deleted credentials restore, purge explicitly, and auto-purge after thirty days', async t => {
  const { file, keyFile } = fixture(t)
  const vault = await CredentialVault.open(file, keyFile)
  const entry = await vault.add({ origin: 'https://example.com', username: 'user', password: 'secret' })
  assert.equal(await vault.remove(entry.id), true)
  assert.equal(vault.list().length, 0)
  assert.equal(vault.list(undefined, { includeDeleted: true }).length, 1)
  await assert.rejects(vault.use(entry.id, 'https://example.com'), /credential not found/)
  assert.equal(await vault.restore(entry.id), true)
  assert.equal((await vault.use(entry.id, 'https://example.com')).password, 'secret')

  assert.equal(await vault.remove(entry.id), true)
  const document = JSON.parse(readFileSync(file, 'utf8'))
  document.entries[0].deletedAt = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString()
  writeFileSync(file, JSON.stringify(document, null, 2), { mode: 0o600 })
  await CredentialVault.open(file, keyFile)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).entries.length, 0)

  const second = await vault.add({ origin: 'https://example.com', username: 'other', password: 'secret' })
  await vault.remove(second.id)
  assert.equal(await vault.purge(second.id), true)
  assert.equal(vault.list(undefined, { includeDeleted: true }).some(item => item.id === second.id), false)
})

test('TOTP secrets are encrypted and generate local codes', async t => {
  const { file, keyFile } = fixture(t)
  const vault = await CredentialVault.open(file, keyFile)
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
  const entry = await vault.add({ origin: 'https://example.com', username: 'user', password: 'secret', totpSecret: `otpauth://totp/example?secret=${secret}` })
  assert.equal(entry.hasTotp, true)
  assert.equal(readFileSync(file, 'utf8').includes(secret), false)
  assert.equal((await vault.totp(entry.id, 59_000)).code, '287082')
})

test('same-site related lookup orders exact credentials before sibling subdomains', async t => {
  const { file, keyFile } = fixture(t)
  const vault = await CredentialVault.open(file, keyFile)
  await vault.add({ origin: 'https://accounts.example.com', username: 'related', password: 'secret' })
  await vault.add({ origin: 'https://login.example.com', username: 'exact', password: 'secret' })
  await vault.add({ origin: 'https://example.com.evil.test', username: 'other', password: 'secret' })
  const rows = vault.listRelated('https://login.example.com/signin')
  assert.deepEqual(rows.map(row => [row.username, row.matchKind]), [['exact', 'exact'], ['related', 'related']])
})

test('replacing a saved credential preserves its TOTP secret unless a replacement is supplied', async t => {
  const { file, keyFile } = fixture(t)
  const vault = await CredentialVault.open(file, keyFile)
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
  const original = await vault.add({ origin: 'https://example.com', username: 'user', password: 'old', totpSecret: secret })
  const replaced = await vault.add({ origin: 'https://example.com', username: 'user', password: 'new' })
  assert.equal(replaced.hasTotp, true)
  assert.equal((await vault.totp(replaced.id, 59_000)).code, '287082')
  assert.equal((await vault.use(replaced.id, 'https://example.com')).password, 'new')
  assert.notEqual(original.id, replaced.id)
})

test('re-added accounts keep independent deleted versions in trash', async t => {
  const { file, keyFile } = fixture(t)
  const vault = await CredentialVault.open(file, keyFile)
  const first = await vault.add({ origin: 'https://example.com', username: 'user', password: 'first' })
  await vault.remove(first.id)
  const second = await vault.add({ origin: 'https://example.com', username: 'user', password: 'second' })
  await vault.remove(second.id)
  const deleted = vault.list(undefined, { includeDeleted: true }).filter(item => item.deletedAt !== undefined)
  assert.deepEqual(deleted.map(item => item.id).sort(), [first.id, second.id].sort())
})

test('an unchanged cached vault open still purges trash that expires later', async t => {
  const { file, keyFile } = fixture(t)
  const vault = await CredentialVault.open(file, keyFile)
  const entry = await vault.add({ origin: 'https://cache-expiry.example', username: 'user', password: 'secret' })
  await vault.remove(entry.id)
  const document = JSON.parse(readFileSync(file, 'utf8'))
  document.entries[0].deletedAt = new Date(Date.now() - 29 * 24 * 60 * 60 * 1000).toISOString()
  writeFileSync(file, JSON.stringify(document, null, 2), { mode: 0o600 })
  await openCredentialVault(file, keyFile)
  const realNow = Date.now
  Date.now = () => realNow() + 2 * 24 * 60 * 60 * 1000
  t.after(() => { Date.now = realNow })
  await openCredentialVault(file, keyFile)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).entries.length, 0)
})

test('local audit flags weak, cross-origin reused and insecure HTTP passwords', async t => {
  const { file, keyFile } = fixture(t)
  const vault = await CredentialVault.open(file, keyFile)
  const weak = await vault.add({ origin: 'https://a.example.com', username: 'weak', password: 'password123' })
  const reusedA = await vault.add({ origin: 'https://a.example.org', username: 'one', password: 'Correct-Horse-9!' })
  await vault.add({ origin: 'https://b.example.org', username: 'two', password: 'Correct-Horse-9!' })
  const http = await vault.add({ origin: 'http://example.net', username: 'http', password: 'Another-Strong-9!' })
  await vault.add({ origin: 'http://localhost', username: 'local', password: 'Loopback-Strong-9!' })
  const audit = await vault.audit()
  const flags = Object.fromEntries(audit.entries.map(row => [row.id, row.flags]))
  assert.equal(flags[weak.id].weak, true)
  assert.equal(flags[reusedA.id].reused, true)
  assert.equal(flags[http.id].insecureHttp, true)
  assert.deepEqual(audit.summary, { total: 5, weak: 1, reused: 2, insecureHttp: 1 })
})

test('strong password generator is random and always covers required character classes', () => {
  const first = generateStrongPassword()
  const second = generateStrongPassword()
  assert.equal(first.length, 20)
  assert.notEqual(first, second)
  for (const password of [first, second]) {
    assert.match(password, /[a-z]/u)
    assert.match(password, /[A-Z]/u)
    assert.match(password, /[0-9]/u)
    assert.match(password, /[^a-zA-Z0-9]/u)
  }
})
