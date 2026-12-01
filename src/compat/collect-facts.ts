/**
 * Read-only compatibility facts collector. This is the L1 aggregation seam: it reads the host,
 * protocol objects, settings, and binary discovery results, then leaves all product decisions to L2.
 */
import type { DesktopShellReport } from '../browser-electron/desktop-shell.ts'
import { detectDesktopShell } from '../browser-electron/bridge-status.ts'
import { detectBrowser } from '../browser-electron/system-browser.ts'
import { readBridgeSidebarCompanion, type BridgeSidebarCompanionState } from '../browser-electron/bridge-endpoint.ts'
import { hasElectronRuntime } from '../browser-electron/electron-provision.ts'
import type { CapabilityInventory, EvidenceRef, HostProfile } from './contracts.ts'
import { hostProfile } from './host-profile.ts'
import { probeHostProtocols } from './protocol-probes.ts'
import { readSettingsFacts, type SettingsFacts } from './settings-facts.ts'
import { collectCarrierFacts, carrierFactsCacheKey, type BinaryCarrierInput, type CarrierFactsInput } from './carrier-facts.ts'

export interface CompatibilityFacts {
  readonly host: HostProfile
  readonly protocols: CapabilityInventory['protocols']
  readonly protocolEvidence: readonly EvidenceRef[]
  readonly settings: SettingsFacts
  readonly carriers: CapabilityInventory['carriers']
  readonly cacheKey: string
  readonly generatedAt: string
}

export interface CollectCompatibilityFactsOptions {
  /** Fixture/output overrides; when present the corresponding real probe is not called. */
  readonly host?: HostProfile
  readonly shell?: DesktopShellReport
  readonly detectShell?: () => DesktopShellReport
  readonly scope?: object
  readonly sidebarCompanion?: BridgeSidebarCompanionState
  readonly settings?: SettingsFacts
  readonly settingsPath?: string
  readonly system?: Partial<Record<'chrome' | 'edge' | 'electron', BinaryCarrierInput>>
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly web?: boolean
  readonly webPanelPresent?: boolean
  readonly webPatchable?: boolean
  readonly at?: string
}

function detected(detail: string | undefined, found: boolean): BinaryCarrierInput {
  return { detected: found, detail }
}

/**
 * Collect the current facts. Every probe here is read-only: no browser is launched, no host patch
 * is written, no settings file is created or repaired, and no provisioning is started.
 */
export function collectCompatibilityFacts(options: CollectCompatibilityFactsOptions = {}): CompatibilityFacts {
  const at = options.at ?? new Date().toISOString()
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const host = options.host ?? hostProfile({
    shell: options.shell ?? (options.detectShell ?? detectDesktopShell)(),
    platform,
    arch: options.arch,
    web: options.web,
    webPatchable: options.webPatchable,
    at,
  })
  const probedProtocols = probeHostProtocols(options.scope ?? globalThis, at)
  const companion = options.sidebarCompanion ?? (options.scope === undefined ? readBridgeSidebarCompanion() : undefined)
  let protocols: CapabilityInventory['protocols'] = { ...probedProtocols.protocols }
  const protocolEvidence = [...probedProtocols.evidence]
  if (companion !== undefined) {
    protocolEvidence.push({
      source: 'bridge-endpoint-probe',
      confidence: companion.status === 'declared' ? 'probed' : 'absent',
      detail: companion.detail,
      at,
    })
    if (protocols.sidebarCompanion === undefined && companion.status === 'declared') {
      protocols = { ...protocols, sidebarCompanion: { version: 1, methods: Object.freeze([...companion.methods]) } }
    }
  }
  const protocolFacts = { protocols, evidence: Object.freeze(protocolEvidence) }
  const settingsOptions = options.settingsPath === undefined ? { at } : { path: options.settingsPath, at }
  const settings = options.settings ?? readSettingsFacts(settingsOptions)
  const chrome = options.system?.chrome === undefined ? detectBrowser('chrome', env, platform) : undefined
  const edge = options.system?.edge === undefined ? detectBrowser('edge', env, platform) : undefined
  const electronPresent = options.system?.electron === undefined ? hasElectronRuntime() : false
  const system: CarrierFactsInput['system'] = {
    chrome: options.system?.chrome ?? detected(chrome?.path ?? 'Chrome executable not found', chrome !== undefined),
    edge: options.system?.edge ?? detected(edge?.path ?? 'Edge executable not found', edge !== undefined),
    electron: options.system?.electron ?? detected(electronPresent ? 'Electron runtime present' : 'Electron runtime not present', electronPresent),
  }
  const carrierInput: CarrierFactsInput = {
    host,
    protocols: protocolFacts.protocols,
    protocolEvidence: protocolFacts.evidence,
    webPanel: options.webPanelPresent === undefined
      ? host.kind === 'web' ? {} : undefined
      : { present: options.webPanelPresent },
    system,
    at,
  }
  return {
    host,
    protocols: protocolFacts.protocols,
    protocolEvidence: protocolFacts.evidence,
    settings,
    carriers: collectCarrierFacts(carrierInput),
    cacheKey: carrierFactsCacheKey(carrierInput),
    generatedAt: at,
  }
}
