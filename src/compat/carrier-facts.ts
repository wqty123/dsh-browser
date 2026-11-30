/**
 * Carrier facts collection. These are capability facts with explicit evidence and limitations,
 * not product decisions: a later decision compiler decides which feature may use which carrier.
 */
import type { CapabilityInventory, CarrierCapabilityFact, EvidenceRef, HostProfile, SupportStatus } from './contracts.ts'
import { capabilityFact, evidence, factHash } from './fact-utils.ts'

const MANUAL_CAPABILITIES = ['panel', 'panel-navigation', 'reference-service'] as const
const AUTOMATION_CAPABILITIES = ['cdp', 'liveSnapshot', 'screenshot', 'interaction', 'download', 'cookies', 'tabs', 'referenceCapture'] as const
const HOST_CAPABILITIES = ['sidebar', 'nativeViews', 'childTabs'] as const
const VISIBLE_CAPABILITY = 'visible-controllable-carrier'

export interface BinaryCarrierInput {
  /** Executable discovery result; undefined means not probed. */
  readonly detected?: boolean
  /** A live CDP endpoint was verified; executable discovery alone does not prove this. */
  readonly cdp?: boolean
  readonly detail?: string
}

export interface CarrierFactsInput {
  readonly host: HostProfile
  readonly protocols?: CapabilityInventory['protocols']
  readonly protocolEvidence?: readonly EvidenceRef[]
  readonly webPanel?: { readonly present?: boolean; readonly detail?: string }
  readonly system?: Partial<Record<'chrome' | 'edge' | 'electron', BinaryCarrierInput>>
  readonly at?: string
}

type Carriers = CapabilityInventory['carriers']
type CarrierFacts = Record<string, CarrierCapabilityFact>

function put(facts: CarrierFacts, capabilities: readonly string[], fact: CarrierCapabilityFact): void {
  for (const capability of capabilities) facts[capability] = fact
}

function fact(status: SupportStatus, limitations: readonly string[], evidenceRows: readonly EvidenceRef[]): CarrierCapabilityFact {
  return capabilityFact(status, limitations, evidenceRows)
}

function manualPanelFacts(input: CarrierFactsInput): CarrierFacts {
  const at = input.at
  const present = input.webPanel?.present ?? input.host.kind === 'web'
  const detail = input.webPanel?.detail ?? (present ? 'web panel host present' : input.webPanel?.present === false ? 'web panel host absent' : 'web panel presence not probed')
  const panelEvidence = [evidence('web-panel-facts', input.webPanel?.present === undefined ? 'inferred' : 'probed', detail, at)]
  const facts: CarrierFacts = {}
  const probedAbsent = input.webPanel?.present === false
  put(facts, MANUAL_CAPABILITIES, present
    ? fact('available', ['manual-only', 'no-cdp', 'no-automation'], panelEvidence)
    : probedAbsent
      ? fact('unavailable', ['panel-absent'], panelEvidence)
      : fact('unknown', ['not-probed'], panelEvidence))
  const automationEvidence = [evidence('web-panel-facts', 'verified', 'web iframe panel has no CDP or trusted automation surface', at)]
  put(facts, AUTOMATION_CAPABILITIES, fact('unavailable', ['no-cdp', 'no-automation'], automationEvidence))
  facts[VISIBLE_CAPABILITY] = fact('unavailable', ['manual-only'], automationEvidence)
  put(facts, HOST_CAPABILITIES, fact('unavailable', ['not-a-desktop-sidebar-host'], automationEvidence))
  return facts
}

function sidebarFacts(input: CarrierFactsInput): CarrierFacts {
  const at = input.at
  const protocols = input.protocols ?? {}
  const facts: CarrierFacts = {}
  const bridge = protocols.browserBridge !== undefined
  const hostCanSidebar = input.host.kind === 'official-supported' || input.host.kind === 'tauri'
  const bridgeEvidence = [
    evidence('sidebar-facts', bridge ? 'probed' : 'absent', bridge ? 'desktop browser bridge protocol present' : 'desktop browser bridge protocol not present', at),
    ...(input.protocolEvidence ?? []),
  ]
  const sidebarStatus: SupportStatus = bridge ? 'available' : hostCanSidebar ? 'unknown' : 'unavailable'
  const sidebarFact = fact(sidebarStatus, bridge ? [] : ['bridge-not-probed'], bridgeEvidence)
  facts.sidebar = sidebarFact
  put(facts, MANUAL_CAPABILITIES, sidebarFact)

  const nativeStatus: SupportStatus = protocols.nativeViews !== undefined ? 'available' : bridge ? 'unavailable' : sidebarStatus === 'unavailable' ? 'unavailable' : 'unknown'
  const nativeEvidence = [evidence('sidebar-facts', protocols.nativeViews !== undefined ? 'probed' : bridge ? 'probed' : 'absent', protocols.nativeViews !== undefined ? 'nativeViews protocol present' : 'nativeViews protocol not present', at)]
  facts.nativeViews = fact(nativeStatus, nativeStatus === 'available' ? [] : ['nativeViews-unavailable-or-unprobed'], nativeEvidence)

  const modes = protocols.childTabs?.modes ?? []
  const childStatus: SupportStatus = modes.includes('native-opener') ? 'available' : modes.includes('url-only') ? 'degraded' : nativeStatus === 'available' ? 'unavailable' : nativeStatus
  const childLimitations = modes.includes('native-opener') ? [] : modes.includes('url-only') ? ['url-only', 'no-native-opener'] : ['childTabs-unavailable-or-unprobed']
  facts['childTabs'] = fact(childStatus, childLimitations, [evidence('sidebar-facts', modes.length > 0 ? 'probed' : 'absent', modes.length > 0 ? `childTabs modes: ${modes.join(', ')}` : 'childTabs protocol not present', at)])

  const automationStatus: SupportStatus = nativeStatus === 'available' ? 'available' : bridge ? 'unknown' : nativeStatus
  const automationLimitations = automationStatus === 'available'
    ? []
    : bridge
      ? ['legacy-automation-endpoint-not-probed', 'nativeViews-unavailable']
      : ['nativeViews-or-automation-endpoint-required']
  const automationDetail = nativeStatus === 'available'
    ? 'sidebar automation inferred from nativeViews command surface'
    : bridge
      ? 'renderer desktop bridge is present, but its automation endpoint has not been probed'
      : 'sidebar automation cannot be inferred without nativeViews or an automation endpoint'
  const automationEvidence = [evidence('sidebar-facts', automationStatus === 'available' ? 'inferred' : 'absent', automationDetail, at)]
  put(facts, AUTOMATION_CAPABILITIES, fact(automationStatus, automationLimitations, automationEvidence))
  facts[VISIBLE_CAPABILITY] = fact(automationStatus, automationLimitations, automationEvidence)

  return facts
}

function systemFacts(carrier: 'chrome' | 'edge' | 'electron', input: CarrierFactsInput): CarrierFacts {
  const at = input.at
  const probe = input.system?.[carrier]
  const facts: CarrierFacts = {}
  const status: SupportStatus = probe?.cdp === true ? 'available' : probe?.detected === false ? 'unavailable' : 'unknown'
  const probeEvidence = [evidence(`${carrier}-facts`, probe?.detected === undefined && probe?.cdp === undefined ? 'absent' : 'probed', probe?.detail ?? `${carrier} ${probe?.cdp === true ? 'live CDP verified' : probe?.detected === true ? 'executable detected; CDP not probed' : probe?.detected === false ? 'executable not detected' : 'not probed'}`, at)]
  const limitations = status === 'available' ? [] : [probe?.detected === false ? 'executable-or-cdp-unavailable' : probe?.detected === true ? 'cdp-not-probed' : 'not-probed']
  put(facts, AUTOMATION_CAPABILITIES, fact(status, limitations, probeEvidence))
  facts[VISIBLE_CAPABILITY] = fact(status === 'available' ? 'unknown' : status, ['windowing-not-probed'], probeEvidence)
  const notManual = fact('unavailable', ['not-a-web-panel'], [evidence(`${carrier}-facts`, 'verified', `${carrier} is an automation carrier, not the in-client manual panel`, at)])
  put(facts, MANUAL_CAPABILITIES, notManual)
  put(facts, HOST_CAPABILITIES, fact('unavailable', ['not-a-desktop-sidebar-host'], probeEvidence))
  return facts
}

/** Collect facts for every carrier without changing existing runtime behavior. */
export function collectCarrierFacts(input: CarrierFactsInput): Carriers {
  return {
    sidebar: sidebarFacts(input),
    webPanel: manualPanelFacts(input),
    chrome: systemFacts('chrome', input),
    edge: systemFacts('edge', input),
    electron: systemFacts('electron', input),
  }
}

/** Cache key input excludes evidence timestamps and prose details; semantically identical facts share it. */
export function carrierFactsCacheKey(input: CarrierFactsInput): string {
  return factHash({
    host: {
      kind: input.host.kind,
      os: input.host.os,
      arch: input.host.arch,
      root: input.host.root,
      version: input.host.version,
      runtime: input.host.runtime,
      patch: input.host.patch,
    },
    protocols: input.protocols,
    webPanel: input.webPanel?.present,
    system: Object.fromEntries(['chrome', 'edge', 'electron'].map(carrier => [carrier, { detected: input.system?.[carrier as 'chrome' | 'edge' | 'electron']?.detected, cdp: input.system?.[carrier as 'chrome' | 'edge' | 'electron']?.cdp }])),
  })
}
