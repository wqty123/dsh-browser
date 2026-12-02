#!/usr/bin/env node
/**
 * Verify the real OS keychain backends on this machine. Run on each release host:
 *   node tools/verify-keychain-host.mjs
 *   node tools/verify-keychain-host.mjs --require-os
 * No vault password or persistent key material is used; the probe round-trips random bytes.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const builtModule = resolve(root, 'lib/browser-electron/credential-vault.js')
const moduleUrl = pathToFileURL(existsSync(builtModule) ? builtModule : resolve(root, 'src/browser-electron/credential-vault.ts')).href

export function mergeBackendReports(nodeReport, electronReport) {
  const backends = [...nodeReport.backends.filter(entry => entry.backend !== 'electron-safe-storage' && entry.backend !== 'macos-keychain')]
  for (const entry of electronReport.backends) {
    // The Windows vault deliberately uses DPAPI directly and never falls through to safeStorage.
    // Counting a safeStorage pass there would certify a backend the implementation cannot select.
    if (nodeReport.platform === 'win32' && entry.backend === 'electron-safe-storage') continue
    const index = backends.findIndex(existing => existing.backend === entry.backend)
    if (index === -1) backends.push(entry)
    else if (entry.available || !backends[index].available) backends[index] = entry
  }
  return {
    ...nodeReport,
    electron: electronReport.electron ?? nodeReport.electron,
    electronProbe: 'bare-electron',
    available: backends.some(entry => entry.available),
    backends,
  }
}

async function verifyThroughElectron(root, backendModuleUrl) {
  let electron
  try {
    const { resolveElectronPath } = await import(pathToFileURL(existsSync(resolve(root, 'lib/browser-electron/electron-paths.js')) ? resolve(root, 'lib/browser-electron/electron-paths.js') : resolve(root, 'src/browser-electron/electron-paths.ts')).href)
    electron = resolveElectronPath()
  } catch {
    return undefined
  }
  const directory = mkdtempSync(join(tmpdir(), 'dsh-keychain-probe-'))
  const runner = join(directory, 'probe.mjs')
  const output = join(directory, 'report.json')
  writeFileSync(runner, `import { app } from 'electron'
import { writeFileSync } from 'node:fs'
app.whenReady().then(async () => {
  const { verifyOperatingSystemKeychains } = await import(process.env.DSH_KEYCHAIN_VERIFY_MODULE)
  const report = await verifyOperatingSystemKeychains()
  writeFileSync(process.env.DSH_KEYCHAIN_VERIFY_OUTPUT, JSON.stringify(report))
  app.exit(0)
}).catch(error => {
  console.error(error instanceof Error ? error.message : String(error))
  app.exit(2)
})
`, { mode: 0o600 })
  try {
    const env = { ...process.env, DSH_KEYCHAIN_VERIFY_MODULE: backendModuleUrl, DSH_KEYCHAIN_VERIFY_OUTPUT: output }
    delete env.ELECTRON_RUN_AS_NODE
    const result = spawnSync(electron, [...process.env.DSH_KEYCHAIN_VERIFY_NO_SANDBOX === '1' ? ['--no-sandbox'] : [], runner], { env, encoding: 'utf8', timeout: 60_000 })
    if (result.status !== 0 || !existsSync(output)) return { error: (result.stderr || result.error?.message || `electron exited ${result.status}`).slice(0, 200) }
    return { report: JSON.parse(readFileSync(output, 'utf8')) }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function inRealElectronMain() {
  return process.versions.electron !== undefined && process.type === 'browser'
}

export async function verifyKeychainHost() {
  const { verifyOperatingSystemKeychains } = await import(moduleUrl)
  const direct = { ...await verifyOperatingSystemKeychains(), probe: inRealElectronMain() ? 'current-electron-main' : 'node' }
  if (direct.available || inRealElectronMain()) return direct
  const probed = await verifyThroughElectron(root, moduleUrl)
  if (probed?.report !== undefined) return mergeBackendReports(direct, probed.report)
  if (probed?.error !== undefined) {
    return {
      ...direct,
      backends: direct.backends.map(entry => entry.backend === 'electron-safe-storage' || entry.backend === 'macos-keychain'
        ? { ...entry, detail: `${entry.detail ?? 'unavailable'}; Electron probe failed: ${probed.error}` }
        : entry),
    }
  }
  return direct
}

export function formatKeychainReport(report) {
  const lines = [`platform=${report.platform}${report.electron === undefined ? '' : ` electron=${report.electron}`}${report.probe === undefined ? '' : ` probe=${report.probe}`}${report.electronProbe === undefined ? '' : ` electron-probe=${report.electronProbe}`}`]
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
