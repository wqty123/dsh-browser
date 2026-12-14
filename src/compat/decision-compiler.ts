/**
 * CompatibilityDecision compiler. This is pure shadow-mode logic: it reads inventory/policy facts
 * and explains what each feature can do; it does not register tools or select a runtime provider.
 */
import { BROWSER_FEATURES, BROWSER_FEATURE_MAP, type BrowserFeature, type PolicyGateName } from './feature-catalog.ts'
import { COMPAT_SCHEMA, type CapabilityInventory, type CarrierCapabilityFact, type CompatibilityDecision, type EvidenceRef, type PolicySnapshot, type SupportStatus } from './contracts.ts'
import { evidence } from './fact-utils.ts'

const CARRIERS = ['sidebar', 'webPanel', 'chrome', 'edge', 'electron'] as const
type RuntimeCarrier = typeof CARRIERS[number]
const INTRINSIC_CAPABILITIES = new Set(['plugin-host', 'settings', 'diagnostics'])
const RANK: Record<SupportStatus, number> = { unavailable: 0, unknown: 1, degraded: 2, available: 3 }
const STATUS_BY_RANK: Record<number, SupportStatus> = { 0: 'unavailable', 1: 'unknown', 2: 'degraded', 3: 'available' }

function dedupeEvidence(rows: readonly EvidenceRef[]): readonly EvidenceRef[] {
  const seen = new Set<string>()
  return rows.filter(row => {
    const key = `${row.source}\0${row.confidence}\0${row.detail}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function missingFact(carrier: RuntimeCarrier, capability: string): CarrierCapabilityFact {
  return {
    status: 'unavailable',
    limitations: ['not-applicable'],
    evidence: [evidence(`${carrier}-facts`, 'absent', `capability ${capability} is not applicable to this carrier`)],
  }
}

interface CarrierEvaluation {
  readonly rank: number
  readonly limitations: readonly string[]
  readonly evidence: readonly EvidenceRef[]
}

function evaluateCarrier(inventory: CapabilityInventory, carrier: RuntimeCarrier, capabilities: readonly string[]): CarrierEvaluation {
  const rows = capabilities.map(capability => inventory.carriers[carrier][capability] ?? missingFact(carrier, capability))
  const rank = Math.min(...rows.map(row => RANK[row.status]))
  return {
    rank,
    limitations: [...new Set(rows.flatMap(row => row.limitations))],
    evidence: rows.flatMap(row => row.evidence),
  }
}

function gateDecision(feature: BrowserFeature, gate: PolicyGateName, policy: PolicySnapshot): CompatibilityDecision {
  const gateDetails: Record<string, readonly [string, string, string | undefined]> = {
    execute: ['execute-gate-off', 'compat.error.executeDisabled', 'enable-execute'],
    download: ['download-gate-off', 'compat.error.downloadDisabled', 'enable-download'],
    credentialRead: ['credential-read-gate-off', 'compat.error.authDisabled', 'open-settings'],
    credentialWrite: ['credential-write-gate-off', 'compat.error.authWriteDisabled', 'open-settings'],
    remoteView: ['remote-view-gate-off', 'compat.error.remoteViewDisabled', 'open-settings'],
    history: ['history-gate-off', 'compat.error.historyDisabled', 'open-settings'],
  }
  const [reasonCode, messageKey, userAction] = gateDetails[gate] ?? ['policy-gate-off', 'compat.error.policyGate', 'open-settings']
  return {
    schema: COMPAT_SCHEMA,
    feature: feature.id,
    status: 'unavailable',
    reasonCode,
    messageKey,
    ...userAction === undefined ? {} : { userAction },
    evidence: [evidence('policy-snapshot', 'verified', `policy gate ${gate} is off`)],
    policyRevision: policy.revision,
  }
}

function decisionForCapabilities(feature: BrowserFeature, inventory: CapabilityInventory, policy: PolicySnapshot): CompatibilityDecision {
  const capabilities = feature.capabilities.filter(capability => !INTRINSIC_CAPABILITIES.has(capability))
  let status: SupportStatus
  let limitations: readonly string[] = []
  let rows: readonly EvidenceRef[] = []
  if (capabilities.length === 0) {
    status = 'available'
    rows = inventory.host.evidence
  } else if (capabilities.length === 1 && capabilities[0] === 'host-patch') {
    status = inventory.host.patch.allowed ? 'available' : 'unavailable'
    limitations = inventory.host.patch.allowed ? [] : ['host-patch-refused']
    rows = inventory.host.evidence
  } else {
    const evaluations = CARRIERS.map(carrier => evaluateCarrier(inventory, carrier, capabilities))
    const best = evaluations.reduce((best, row) => row.rank > best.rank ? row : best, evaluations[0]!)
    status = STATUS_BY_RANK[best.rank] ?? 'unknown'
    limitations = best.limitations
    rows = best.evidence
  }

  let reasonCode = status === 'available' ? 'carrier-capability-available' : status === 'degraded' ? 'carrier-capability-degraded' : status === 'unknown' ? 'carrier-capability-unknown' : 'carrier-capability-unavailable'
  let messageKey = status === 'available' ? 'compat.status.available' : status === 'degraded' ? 'compat.status.degraded' : status === 'unknown' ? 'compat.status.unknown' : 'compat.error.carrierCapability'
  const systemBrowserAction = (): 'choose-chrome' | 'choose-edge' => {
    const chrome = inventory.carriers.chrome.cdp?.status ?? 'unavailable'
    const edge = inventory.carriers.edge.cdp?.status ?? 'unavailable'
    return RANK[edge] > RANK[chrome] ? 'choose-edge' : 'choose-chrome'
  }
  let userAction: string | undefined
  if (status === 'unavailable' || status === 'unknown') userAction = 'report-compatibility'
  if (feature.id.startsWith('panel.') && status !== 'available') {
    if (status === 'unavailable') {
      reasonCode = 'panel-unavailable'
      messageKey = 'compat.error.panelUnavailable'
    }
    userAction = systemBrowserAction()
  } else if (feature.capabilities.includes('nativeViews') && status === 'unavailable') {
    reasonCode = 'native-surface-unavailable'
    messageKey = 'compat.error.nativeSurfaceUnavailable'
    userAction = 'install-bridge'
  } else if (feature.capabilities.includes('childTabs') && status !== 'available') {
    reasonCode = 'native-child-unavailable'
    messageKey = 'compat.error.nativeChildUnavailable'
    userAction = status === 'degraded' ? undefined : systemBrowserAction()
  } else if (capabilities.includes('host-patch') && status !== 'available') {
    reasonCode = inventory.host.patch.reasonCode
    messageKey = 'compat.error.hostPatchUnavailable'
    userAction = undefined
  }

  if (feature.id.startsWith('sidebar.') && status === 'unavailable' && (inventory.host.kind === 'web' || inventory.host.kind === 'none')) {
    reasonCode = 'native-sidebar-host-not-applicable'
    messageKey = 'compat.status.unavailable'
    userAction = undefined
    rows = [...rows, evidence('decision-compiler', 'verified', `host kind ${inventory.host.kind} has no native desktop sidebar surface`)]
  }

  return {
    schema: COMPAT_SCHEMA,
    feature: feature.id,
    status,
    reasonCode,
    messageKey,
    ...userAction === undefined ? {} : { userAction },
    ...fallbackDecision(feature, inventory, policy, status),
    evidence: dedupeEvidence([
      ...rows,
      ...limitations.length > 0 ? [evidence('decision-compiler', 'inferred', `limitations: ${limitations.join(', ')}`)] : [],
    ]),
    policyRevision: policy.revision,
  }
}

function fallbackDecision(feature: BrowserFeature, inventory: CapabilityInventory, policy: PolicySnapshot, status: SupportStatus): Pick<CompatibilityDecision, 'fallback'> {
  if (feature.fallback === undefined || status === 'available') return {}
  const target = BROWSER_FEATURE_MAP.get(feature.fallback.feature)
  if (target === undefined || target.id === feature.id) return {}
  const decision = decisionForCapabilities(target, inventory, policy)
  return decision.status === 'available' || decision.status === 'degraded' ? { fallback: feature.fallback } : {}
}

/** Compile one decision per registered feature; unknown remains unknown rather than optimistic. */
export function compileCompatibilityDecision(feature: BrowserFeature, inventory: CapabilityInventory, policy: PolicySnapshot): CompatibilityDecision {
  const closedGate = feature.gates.find(gate => policy.gates[gate] !== true)
  return closedGate === undefined ? decisionForCapabilities(feature, inventory, policy) : gateDecision(feature, closedGate, policy)
}

/** Shadow-mode decision set for the whole feature catalog. */
export function compileCompatibilityDecisions(inventory: CapabilityInventory, policy: PolicySnapshot): readonly CompatibilityDecision[] {
  return Object.freeze(BROWSER_FEATURES.map(feature => compileCompatibilityDecision(feature, inventory, policy)))
}
