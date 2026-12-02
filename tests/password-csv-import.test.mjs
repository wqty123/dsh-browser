import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parseCsv, parsePasswordCsv } from '../tools/password-csv.mjs'
import { CredentialVault } from '../lib/browser-electron/credential-vault.js'

const run = promisify(execFile)

test('password CSV parsing handles quoted commas, CRLF, and row validation', () => {
  assert.deepEqual(parseCsv('a,b\r\n"x,y","z""q"\r\n'), [['a', 'b'], ['x,y', 'z"q']])
  const parsed = parsePasswordCsv('name,url,username,password,note\r\nExample,https://example.com/login,alice,"p,ss","work"\r\nBad,ftp://bad.example,bob,secret,\r\n')
  assert.equal(parsed.entries.length, 1)
  assert.equal(parsed.entries[0].origin, 'https://example.com')
  assert.equal(parsed.entries[0].password, 'p,ss')
  assert.equal(parsed.errors.length, 1)
  assert.equal(parsed.errors[0].line, 3)
  parsed.entries[0].password = ''
})

test('the importer dry-run prints counts without usernames or passwords', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-password-import-'))
  const csv = join(dir, 'passwords.csv')
  await writeFile(csv, 'url,username,password\nhttps://example.com,alice,csv-import-canary-91f\nftp://bad.example,bob,secret\n')
  const result = await run(process.execPath, ['tools/import-password-csv.mjs', csv, '--dry-run'], { cwd: new URL('..', import.meta.url).pathname }).catch(error => error)
  assert.equal(result.code, 1)
  assert.match(result.stdout, /"valid": 1/)
  assert.match(result.stdout, /"invalid": 1/)
  assert.doesNotMatch(result.stdout + result.stderr, /alice|csv-import-canary-91f|bob|secret/)
})

test('vault add upserts imported credentials by exact origin and username', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-password-import-vault-'))
  const vault = await CredentialVault.open(join(dir, 'vault.json'), join(dir, 'vault.key'), { keyProtection: 'file-key' })
  await vault.add({ origin: 'https://example.com/login', username: 'alice', password: 'first-secret' })
  await vault.add({ origin: 'https://example.com', username: 'alice', password: 'second-secret' })
  assert.equal(vault.list().length, 1)
  const credential = await vault.use(vault.list()[0].id, 'https://example.com')
  assert.equal(credential.password, 'second-secret')
  credential.password = ''
})
