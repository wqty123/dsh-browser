/**
 * Host-probe port for compatibility fact collection.
 *
 * The compat layer owns the questions; the Electron composition root owns the machine-specific
 * implementations. Registration is process-wide because the probes themselves are stateless machine
 * readers, not session state.
 */
export interface CompatibilityShellReport {
  readonly kind: 'official-supported' | 'tauri' | 'official-unsupported' | 'third-party-shell' | 'none'
  readonly patchable: boolean
  readonly reason?: string
  readonly root?: string
  readonly version?: string
  readonly runtime?: string
  readonly running?: boolean
}

export interface SidebarCompanionProbeState {
  readonly status: 'declared' | 'unprobed' | 'invalid' | 'unavailable'
  readonly methods: readonly string[]
  readonly detail: string
}

export interface SystemBrowserProbeResult {
  readonly path?: string
}

export interface CompatibilityHostProbes {
  readonly detectShell?: () => CompatibilityShellReport
  readonly readSidebarCompanion?: () => SidebarCompanionProbeState
  readonly detectBrowser?: (kind: 'chrome' | 'edge', env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => SystemBrowserProbeResult | undefined
  readonly hasElectronRuntime?: () => boolean
  /** Bounded probe that the standalone Electron binary can start enough to own its embedded automation surface. */
  readonly probeElectronAutomation?: () => boolean
}

const registrations: CompatibilityHostProbes[] = []

/**
 * Register the composition root's host probes. Overlapping compositions nest: disposing the newer
 * registration restores the older one, and disposing an older one never removes the newer.
 */
export function registerCompatibilityHostProbes(probes: CompatibilityHostProbes): () => void {
  const frozen = Object.freeze(probes)
  registrations.push(frozen)
  return () => {
    const index = registrations.lastIndexOf(frozen)
    if (index >= 0) registrations.splice(index, 1)
  }
}

/** Currently registered probes, or undefined before the composition root has mounted. */
export function compatibilityHostProbes(): CompatibilityHostProbes | undefined {
  return registrations.at(-1)
}
