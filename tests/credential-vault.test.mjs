import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CredentialVault } from '../src/browser-electron/credential-vault.ts'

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
