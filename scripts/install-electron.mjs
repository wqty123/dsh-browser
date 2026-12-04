#!/usr/bin/env node
/** Provision the standalone Electron runtime into `$DSH_HOME/dsh-builtin-browser-host/electron-runtime` (or an explicitly selected external package). */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ensureElectronWrapperPackage } from './electron-package-bootstrap.mjs'

const label = '[dsh-builtin-browser]'
const MANAGED_ELECTRON_VERSION = '44.10.0'

function managedRuntimeDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'dsh-builtin-browser-host', 'electron-runtime')
}

function retryInstructions() {
  console.error(`${label} Retry from Settings → Browser → Readiness, or rerun dsh-browser-install-electron after fixing the reported network/package-manager problem. ELECTRON_MIRROR or DSH_BROWSER_ELECTRON_PACKAGE can select a mirror or an existing package. The sidebar needs no standalone runtime.`)
}


async function ensurePackage(override) {
  const runtimeDir = managedRuntimeDir()
  console.log(`${label} Preparing the Electron installer package in ${runtimeDir}...`)
  return ensureElectronWrapperPackage({
    override,
    runtimeDir,
    version: process.env.DSH_BROWSER_ELECTRON_VERSION || MANAGED_ELECTRON_VERSION,
    stdio: ['ignore', 'inherit', 'inherit'],
  })
}

async function install() {
  if (process.env.ELECTRON_SKIP_BINARY_DOWNLOAD) {
    console.log(`${label} Electron download skipped: ELECTRON_SKIP_BINARY_DOWNLOAD is set.`)
    return 0
  }
  const directory = await ensurePackage(process.env.DSH_BROWSER_ELECTRON_PACKAGE)
  const manifest = join(directory, 'package.json')
  const metadata = JSON.parse(readFileSync(manifest, 'utf8'))
  if (metadata.name !== 'electron') throw new Error('The external package must be named electron.')
  const installer = join(directory, 'install.js')
  if (!existsSync(installer)) throw new Error(`The installed electron package is incomplete: missing ${installer}`)
  const { version } = metadata
  console.log(`${label} Preparing Electron ${String(version)}. A missing runtime needs a network download; an existing runtime is reused.`)
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [installer], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'inherit', 'inherit'],
      windowsHide: true,
    })
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  if (result.code !== 0) {
    console.error(`${label} Electron installation failed (${result.signal ? `signal ${result.signal}` : `exit ${String(result.code)}`}). Fix the reported network, checksum or permission error before retrying.`)
    retryInstructions()
    return result.code ?? 1
  }
  console.log(`${label} Electron runtime is ready.`)
  return 0
}

try {
  process.exitCode = await install()
} catch (error) {
  console.error(`${label} ${error instanceof Error ? error.message : String(error)}`)
  retryInstructions()
  process.exitCode = 1
}
