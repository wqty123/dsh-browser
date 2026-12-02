/**
 * Electron composition root's implementation of the compatibility host-probe port.
 * Keeping the object here gives the plugin entry and the read-only CLI one composition seam without
 * letting the compat layer import carrier implementation modules.
 */
import { detectDesktopShell } from './bridge-status.ts'
import { readBridgeSidebarCompanion } from './bridge-endpoint.ts'
import { hasElectronRuntime } from './electron-provision.ts'
import { detectBrowser } from './system-browser.ts'
import type { CompatibilityHostProbes } from '../compat/host-probes.ts'

/** Read-only machine probes for this process. */
export function electronCompatibilityHostProbes(): CompatibilityHostProbes {
  return Object.freeze({
    detectShell: () => detectDesktopShell(),
    readSidebarCompanion: () => readBridgeSidebarCompanion(),
    detectBrowser,
    hasElectronRuntime,
  })
}
