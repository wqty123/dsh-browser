/**
 * Serialization-first compatibility contracts. These types describe facts and decisions; they
 * must stay free of host probes, settings readers, providers, and tool registration code.
 * @module dsh-browser/compat/contracts
 */

export type CompatSchemaVersion = 'dsh.browser.compat/v1'
export type PolicySchemaVersion = 'dsh.browser.policy/v1'
export type RuntimePreferencesSchemaVersion = 'dsh.browser.runtime-preferences/v1'
export type ExecutionSchemaVersion = 'dsh.browser.execution/v1'
export type SupportStatus = 'available' | 'degraded' | 'unavailable' | 'unknown'
export type EvidenceConfidence = 'verified' | 'probed' | 'inferred' | 'absent'
export type CarrierName = 'sidebar' | 'webPanel' | 'chrome' | 'edge' | 'electron' | 'none'

export interface EvidenceRef {
  readonly source: string
  readonly confidence: EvidenceConfidence
  readonly detail: string
  readonly at?: string
}

export interface HostProfile {
  readonly schema: CompatSchemaVersion
  readonly kind: 'official-supported' | 'tauri' | 'official-unsupported' | 'third-party-shell' | 'web' | 'none'
  readonly os: 'win32' | 'darwin' | 'linux' | 'other'
  readonly arch?: string
  readonly root?: string
  readonly version?: string
  readonly runtime?: string
  readonly patch: {
    readonly allowed: boolean
    readonly surface: 'desktop-bridge' | 'tauri-host' | 'web-client' | 'none'
    readonly reasonCode: string
  }
  readonly evidence: readonly EvidenceRef[]
}

export interface CarrierCapabilityFact {
  readonly status: SupportStatus
  readonly limitations: readonly string[]
  readonly evidence: readonly EvidenceRef[]
}

export interface CapabilityInventory {
  readonly schema: CompatSchemaVersion
  readonly host: HostProfile
  readonly carriers: {
    readonly sidebar: Record<string, CarrierCapabilityFact>
    readonly webPanel: Record<string, CarrierCapabilityFact>
    readonly chrome: Record<string, CarrierCapabilityFact>
    readonly edge: Record<string, CarrierCapabilityFact>
    readonly electron: Record<string, CarrierCapabilityFact>
  }
  readonly protocols: {
    readonly browserBridge?: { readonly version?: number; readonly methods: readonly string[]; readonly errorCodes: readonly string[] }
    readonly nativeViews?: { readonly version?: number; readonly persistentSession?: boolean; readonly methods?: readonly string[] }
    readonly childTabs?: { readonly version?: number; readonly modes: readonly ('url-only' | 'native-opener')[]; readonly methods?: readonly string[] }
    readonly sidebarCompanion?: { readonly version: 1; readonly methods: readonly string[] }
  }
  readonly generatedAt: string
  readonly cacheKey: string
}

export interface CompatibilityDecision {
  readonly schema: CompatSchemaVersion
  readonly feature: string
  readonly status: SupportStatus
  readonly reasonCode: string
  readonly messageKey: string
  readonly userAction?: string
  readonly fallback?: {
    readonly feature: string
    readonly carrier: CarrierName
    readonly automatic: boolean
  }
  readonly evidence: readonly EvidenceRef[]
  readonly policyRevision?: string
}

export interface PolicySnapshot {
  readonly schema: PolicySchemaVersion
  readonly revision: string
  readonly settingsHash: string
  readonly capabilityHash: string
  readonly gates: {
    readonly execute: boolean
    readonly download: boolean
    readonly credentialRead: boolean
    readonly credentialWrite: boolean
    readonly agentPasswordFill: boolean
    readonly remoteView: boolean
    readonly history: boolean
  }
  readonly browser: {
    readonly channel: string
    readonly headless: 'auto' | 'headless' | 'windowed'
    readonly systemProfile: 'user' | 'plugin'
    readonly allowHandoff: boolean
    readonly quiet: boolean
  }
  readonly createdAt: string
}

export interface RuntimePreferencesSnapshot {
  readonly schema: RuntimePreferencesSchemaVersion
  readonly revision: string
  readonly history: {
    readonly enabled: boolean
    readonly maxEntries: number
    readonly maxAgeDays: number
  }
  readonly ui: {
    readonly autoExpandOnce: boolean
    readonly closeWithSession: boolean
    readonly virtualCursor: boolean
    readonly quiet: boolean
  }
  readonly vision: {
    readonly strategy: 'auto' | 'nonVisual'
  }
  readonly cookies: {
    readonly persist: boolean
  }
  readonly credentials: {
    readonly keyProtection: 'auto' | 'os-required' | 'file-key'
  }
  readonly delivery: {
    readonly tool: string
    readonly args: Readonly<Record<string, string>>
    readonly onFail: 'keep-local' | 'stop'
    readonly sites: Readonly<Record<string, string>>
  }
  readonly network: {
    readonly webFetchAllowPrivateNetwork: boolean
    readonly webFetchProxyUrl: string
  }
  readonly downloads: {
    readonly allowExecutables: boolean
    readonly allowedExtensions: readonly string[]
  }
  readonly createdAt: string
}

export interface ExecutionSnapshot {
  readonly schema: ExecutionSchemaVersion
  readonly revision: string
  readonly policy: PolicySnapshot
  readonly preferences: RuntimePreferencesSnapshot
  readonly createdAt: string
}

export const COMPAT_SCHEMA: CompatSchemaVersion = 'dsh.browser.compat/v1'
export const POLICY_SCHEMA: PolicySchemaVersion = 'dsh.browser.policy/v1'
export const RUNTIME_PREFERENCES_SCHEMA: RuntimePreferencesSchemaVersion = 'dsh.browser.runtime-preferences/v1'
export const EXECUTION_SCHEMA: ExecutionSchemaVersion = 'dsh.browser.execution/v1'
