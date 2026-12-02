#!/usr/bin/env node
/** Import a browser password CSV into the encrypted dsh-browser vault. */
import { existsSync, readFileSync } from 'node:fs'
import { credentialVaultPath, openCredentialVault } from '../lib/host/credential-vault.js'
import { SettingsStore } from '../lib/browser-electron/settings-store.js'
import { parsePasswordCsv } from './password-csv.mjs'

const args = process.argv.slice(2)
const file = args.find(value => !value.startsWith('--'))
const dryRun = args.includes('--dry-run')
if (file === undefined || args.includes('--help')) {
  console.error('usage: node tools/import-password-csv.mjs <passwords.csv> [--dry-run]\n\nImports Chromium/Firefox-shaped url,username,password CSV rows into the encrypted vault.\nThe importer prints counts only, never usernames or passwords. Delete the plaintext CSV after verifying the import.')
  process.exit(file === undefined ? 2 : 0)
}


function keyProtectionPreference() {
  try { return new SettingsStore().get().credentials.keyProtection } catch { return 'auto' }
}

function assertNodeReadableVault() {
  const file = credentialVaultPath()
  if (!existsSync(file)) {
    const preference = keyProtectionPreference()
    if (process.platform === 'darwin' && preference !== 'file-key' && process.env.DSH_BROWSER_ALLOW_FILE_KEY_IMPORT !== '1') {
      throw new Error('no credential vault exists yet, and creating one outside the Desktop host would use the weaker file-key fallback on macOS; add the first credential in the browser settings or explicitly choose Owner-only key file, then rerun this importer')
    }
    return
  }
  let protector
  try { protector = JSON.parse(readFileSync(file, 'utf8'))?.protector?.kind } catch { return }
  if (protector === 'electron-safe-storage' || protector === 'macos-keychain') {
    throw new Error(`this vault is protected by ${protector}, which is only available inside the Desktop/Electron host; import is refused rather than weakening or corrupting the vault`)
  }
}

const parsed = parsePasswordCsv(readFileSync(file, 'utf8'))
const unique = new Map()
for (const entry of parsed.entries) unique.set(`${entry.origin}\n${entry.username}`, entry)
const duplicates = parsed.entries.length - unique.size
if (dryRun) {
  console.log(JSON.stringify({ ok: parsed.errors.length === 0, dryRun: true, valid: unique.size, duplicates, invalid: parsed.errors.length, errors: parsed.errors }, null, 2))
  process.exit(parsed.errors.length === 0 ? 0 : 1)
}
assertNodeReadableVault()
const vault = await openCredentialVault(undefined, undefined, { keyProtection: keyProtectionPreference() })
let imported = 0
const failures = [...parsed.errors]
for (const entry of unique.values()) {
  try {
    await vault.add({ origin: entry.origin, username: entry.username, password: entry.password, ...(entry.note === undefined ? {} : { note: entry.note }) })
    entry.password = ''
    imported += 1
  } catch (error) {
    entry.password = ''
    failures.push({ line: entry.line, error: error instanceof Error ? error.message : String(error) })
  }
}
console.log(JSON.stringify({ ok: failures.length === 0, imported, duplicates, failed: failures.length, errors: failures }, null, 2))
if (failures.length > 0) process.exit(1)
