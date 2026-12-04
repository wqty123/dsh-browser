/**
 * Electron composition root's implementation of the compatibility host-probe port.
 * Keeping the object here gives the plugin entry and the read-only CLI one composition seam without
 * letting the compat layer import carrier implementation modules.
 */
import { spawnSync } from 'node:child_process'

import { detectDesktopShell } from './bridge-status.ts'
import { readBridgeSidebarCompanion } from './bridge-endpoint.ts'
import { hasElectronRuntime } from './electron-provision.ts'
import { resolveElectronPath } from './electron-paths.ts'
import { detectBrowser } from './system-browser.ts'
import type { CompatibilityHostProbes } from '../compat/host-probes.ts'


/**
 * Bounded proof that the standalone Electron binary can start. The plugin owns host-main and its
 * embedded debugger/automation path, so a successful version probe is the meaningful capability
 * fact; no page or window is created here.
 */
export function probeElectronAutomation(): boolean {
  try {
    const executable = resolveElectronPath()
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const result = spawnSync(executable, ['--version'], {
      encoding: 'utf8',
      env,
      timeout: 3_000,
      windowsHide: true,
    })
    return result.status === 0 && /^v?\d+\.\d+\.\d+/u.test(result.stdout.trim())
  } catch {
    return false
  }
}

/** Read-only machine probes for this process. */
export function electronCompatibilityHostProbes(): CompatibilityHostProbes {
  return Object.freeze({
    detectShell: () => detectDesktopShell(),
    readSidebarCompanion: () => readBridgeSidebarCompanion(),
    detectBrowser,
    hasElectronRuntime,
    probeElectronAutomation,
  })
}
