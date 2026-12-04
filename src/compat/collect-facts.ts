/**
 * Read-only compatibility facts collector. This is the L1 aggregation seam: it reads the host,
 * protocol objects, settings, and binary discovery results through the compat probe port, then
 * leaves all product decisions to L2.
 */
import type { CapabilityInventory, EvidenceRef, HostProfile } from './contracts.ts'
import { hostProfile } from './host-profile.ts'
import {
  compatibilityHostProbes,
  type CompatibilityHostProbes,
  type CompatibilityShellReport,
  type SidebarCompanionProbeState,
} from './host-probes.ts'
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
  readonly shell?: CompatibilityShellReport
  readonly detectShell?: () => CompatibilityShellReport
  readonly probes?: CompatibilityHostProbes
  readonly scope?: object
  readonly sidebarCompanion?: SidebarCompanionProbeState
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

function unprobed(detail: string): BinaryCarrierInput {
  return { detail }
}

function systemBrowserFact(
  kind: 'chrome' | 'edge',
  probes: CompatibilityHostProbes | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): BinaryCarrierInput {
  if (probes?.detectBrowser === undefined) return unprobed(`${kind} host probe unavailable`)
  const browser = probes.detectBrowser(kind, env, platform)
  const label = kind === 'chrome' ? 'Chrome' : 'Edge'
  return detected(browser?.path ?? `${label} executable not found`, browser !== undefined)
}

function electronFact(probes: CompatibilityHostProbes | undefined): BinaryCarrierInput {
  if (probes?.hasElectronRuntime === undefined) return unprobed('electron host probe unavailable')
  const present = probes.hasElectronRuntime()
  const automation = probes.probeElectronAutomation?.()
  const detectedRuntime = present || automation === true
  const detail = automation === true
    ? 'Electron runtime spawn probe passed; embedded automation is available'
    : automation === false
      ? detectedRuntime ? 'Electron runtime present, but its spawn probe failed' : 'Electron runtime not present'
      : detectedRuntime ? 'Electron runtime present; embedded automation not probed' : 'Electron runtime not present'
  return { detected: detectedRuntime, ...automation === undefined ? {} : { cdp: automation }, detail }
}

/**
 * Collect the current facts. Every probe here is read-only: no browser is launched, no host patch
 * is written, no settings file is created or repaired, and no provisioning is started.
 *
 * Machine probes come from the composition root through {@link CompatibilityHostProbes}; fixtures
 * can override each fact directly. If no shell fact or probe exists at all, collection fails rather
 * than inventing a `none` host.
 */
export function collectCompatibilityFacts(options: CollectCompatibilityFactsOptions = {}): CompatibilityFacts {
  const at = options.at ?? new Date().toISOString()
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const probes = options.probes ?? compatibilityHostProbes()
  // A host override is a complete fact override: probing the machine anyway would make even a
  // deterministic fixture depend on host health.
  const shell = options.host === undefined ? options.shell ?? options.detectShell?.() ?? probes?.detectShell?.() : undefined
  if (options.host === undefined && shell === undefined) {
    throw new Error('compatibility host probes are not registered')
  }
  const host = options.host ?? hostProfile({
    ...shell === undefined ? {} : { shell },
    platform,
    arch: options.arch,
    web: options.web,
    webPatchable: options.webPatchable,
    at,
  })
  const probedProtocols = probeHostProtocols(options.scope ?? globalThis, at)
  const companion = options.sidebarCompanion ?? (options.scope === undefined ? probes?.readSidebarCompanion?.() : undefined)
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
  const system: CarrierFactsInput['system'] = {
    chrome: options.system?.chrome ?? systemBrowserFact('chrome', probes, env, platform),
    edge: options.system?.edge ?? systemBrowserFact('edge', probes, env, platform),
    electron: options.system?.electron ?? electronFact(probes),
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
