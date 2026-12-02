#!/usr/bin/env node
/** Import a browser password CSV into the encrypted dsh-browser vault. */
import { readFileSync } from 'node:fs'
import { openCredentialVault } from '../lib/browser-electron/credential-vault.js'
import { parsePasswordCsv } from './password-csv.mjs'

const args = process.argv.slice(2)
const file = args.find(value => !value.startsWith('--'))
const dryRun = args.includes('--dry-run')
if (file === undefined || args.includes('--help')) {
  console.error('usage: node tools/import-password-csv.mjs <passwords.csv> [--dry-run]\n\nImports Chromium/Firefox-shaped url,username,password CSV rows into the encrypted vault.\nThe importer prints counts only, never usernames or passwords. Delete the plaintext CSV after verifying the import.')
  process.exit(file === undefined ? 2 : 0)
}

const parsed = parsePasswordCsv(readFileSync(file, 'utf8'))
const unique = new Map()
for (const entry of parsed.entries) unique.set(`${entry.origin}\n${entry.username}`, entry)
const duplicates = parsed.entries.length - unique.size
if (dryRun) {
  console.log(JSON.stringify({ ok: parsed.errors.length === 0, dryRun: true, valid: unique.size, duplicates, invalid: parsed.errors.length, errors: parsed.errors }, null, 2))
  process.exit(parsed.errors.length === 0 ? 0 : 1)
}
const vault = await openCredentialVault()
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
