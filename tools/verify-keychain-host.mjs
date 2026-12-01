#!/usr/bin/env node
/**
 * Verify the real OS keychain backends on this machine. Run on each release host:
 *   node tools/verify-keychain-host.mjs
 *   node tools/verify-keychain-host.mjs --require-os
 * No vault password or persistent key material is used; the probe round-trips random bytes.
 */
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const moduleUrl = pathToFileURL(resolve(root, 'lib/browser-electron/credential-vault.js')).href

export async function verifyKeychainHost() {
  const { verifyOperatingSystemKeychains } = await import(moduleUrl)
  return await verifyOperatingSystemKeychains()
}

export function formatKeychainReport(report) {
  const lines = [`platform=${report.platform}${report.electron === undefined ? '' : ` electron=${report.electron}`}`]
  for (const backend of report.backends) {
    lines.push(`${backend.backend}: ${backend.available ? 'available' : `unavailable${backend.detail === undefined ? '' : ` (${backend.detail})`}`}`)
  }
  lines.push(`os-keychain: ${report.available ? 'available' : 'unavailable'}`)
  return lines.join('\n')
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const report = await verifyKeychainHost()
    if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2))
    else console.log(formatKeychainReport(report))
    if (process.argv.includes('--require-os') && !report.available) process.exitCode = 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 2
  }
}
