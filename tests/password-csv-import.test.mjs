import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parsePasswordCsv } from '../tools/password-csv.mjs'

test('password CSV parsing preserves quoted secrets and normalizes origins without leaking them into errors', () => {
  const parsed = parsePasswordCsv('url,username,password,note\nhttps://example.com/login,user,"p,a""ss","a note"\nnot-a-url,bad,secret\nhttps://example.com/other,user2,pass2\n')
  assert.deepEqual(parsed.entries.map(entry => ({ origin: entry.origin, username: entry.username, password: entry.password, note: entry.note })), [
    { origin: 'https://example.com', username: 'user', password: 'p,a"ss', note: 'a note' },
    { origin: 'https://example.com', username: 'user2', password: 'pass2', note: undefined },
  ])
  assert.equal(parsed.errors.length, 1)
  assert.equal(parsed.errors[0].line, 3)
  assert.equal(JSON.stringify(parsed).includes('not-a-url'), false, 'row errors do not copy the rejected URL text')
})

test('password CSV importer dry-run reports counts only and never prints credentials', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-password-csv-'))
  try {
    const file = join(dir, 'passwords.csv')
    writeFileSync(file, 'url,username,password\nhttps://example.com/,user,secret-one\nhttps://example.com/,user,secret-two\nftp://bad,user,secret-three\n')
    const run = spawnSync(process.execPath, ['tools/import-password-csv.mjs', file, '--dry-run'], { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8' })
    assert.equal(run.status, 1)
    const output = run.stdout
    const report = JSON.parse(output)
    assert.deepEqual({ valid: report.valid, duplicates: report.duplicates, invalid: report.invalid }, { valid: 1, duplicates: 1, invalid: 1 })
    assert.equal(output.includes('secret-'), false)
    assert.equal(output.includes('user'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
