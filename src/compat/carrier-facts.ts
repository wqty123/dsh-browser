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
  /** The automation channel was verified. External browsers need a live CDP endpoint; the plugin-managed Electron carrier may prove its embedded debugger surface with a bounded spawn probe because the plugin owns how that surface is created. */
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
    ? fact('available', ['no-cdp', 'synthetic-dom-input'], panelEvidence)
    : probedAbsent
      ? fact('unavailable', ['panel-absent'], panelEvidence)
      : fact('unknown', ['not-probed'], panelEvidence))
  const automationEvidence = [evidence('web-panel-facts', 'verified', 'web iframe panel is controlled through the authenticated guest command channel; it is not CDP and input is synthetic DOM input', at)]
  const automationStatus: SupportStatus = present ? 'available' : probedAbsent ? 'unavailable' : 'unknown'
  const automationLimitations = present ? ['no-cdp', 'synthetic-dom-input'] : probedAbsent ? ['panel-absent'] : ['not-probed']
  const automationFact = fact(automationStatus, automationLimitations, automationEvidence)
  facts.cdp = automationFact
  facts.liveSnapshot = automationFact
  facts.interaction = automationFact
  facts.referenceCapture = automationFact
  const unsupportedEvidence = [evidence('web-panel-facts', 'verified', 'web iframe automation cannot capture screenshots, manage native tabs, save downloads, or export cookies', at)]
  for (const capability of ['screenshot', 'download', 'cookies', 'tabs'] as const) {
    facts[capability] = fact('unavailable', ['web-panel-carrier-limit'], unsupportedEvidence)
  }
  facts[VISIBLE_CAPABILITY] = present
    ? fact('available', ['synthetic-dom-input', 'no-cdp'], panelEvidence)
    : probedAbsent
      ? fact('unavailable', ['panel-absent'], panelEvidence)
      : fact('unknown', ['not-probed'], panelEvidence)
  put(facts, HOST_CAPABILITIES, fact('unavailable', ['not-a-desktop-sidebar-host'], automationEvidence))
  return facts
}

function sidebarFacts(input: CarrierFactsInput): CarrierFacts {
  const at = input.at
  const protocols = input.protocols ?? {}
  const facts: CarrierFacts = {}
  const missingMethods = (methods: readonly string[] | undefined, required: readonly string[]): readonly string[] =>
    required.filter(name => methods?.includes(name) !== true)
  const methodLimitations = (prefix: string, missing: readonly string[]): readonly string[] =>
    missing.length === 0 ? [] : [`${prefix}-missing-methods:${missing.join('+')}`]

  const bridge = protocols.browserBridge !== undefined
  const bridgeMissing = missingMethods(protocols.browserBridge?.methods, ['acquire', 'release', 'onOpenRequested'])
  const bridgeComplete = bridge && bridgeMissing.length === 0
  const hostCanSidebar = input.host.kind === 'official-supported' || input.host.kind === 'tauri'
  const bridgeEvidence = [
    evidence('sidebar-facts', bridge ? 'probed' : 'absent', bridge
      ? bridgeComplete ? 'desktop browser bridge protocol present' : `desktop browser bridge missing method(s): ${bridgeMissing.join(', ')}`
      : 'desktop browser bridge protocol not present', at),
    ...(input.protocolEvidence ?? []),
  ]
  const sidebarStatus: SupportStatus = bridgeComplete ? 'available' : bridge ? 'unavailable' : hostCanSidebar ? 'unknown' : 'unavailable'
  const sidebarFact = fact(sidebarStatus, bridgeComplete ? [] : bridge ? ['bridge-incomplete', ...methodLimitations('bridge', bridgeMissing)] : ['bridge-not-probed'], bridgeEvidence)
  facts.sidebar = sidebarFact
  put(facts, MANUAL_CAPABILITIES, sidebarFact)

  const nativePresent = protocols.nativeViews !== undefined
  const nativeMissing = missingMethods(protocols.nativeViews?.methods, ['acquire', 'attach', 'command', 'onState', 'release'])
  const nativeProtocolComplete = nativePresent && nativeMissing.length === 0
  const companion = protocols.sidebarCompanion
  const companionMethods = companion?.methods
  const nativeSlotDeclared = companionMethods?.includes('nativeSlot') === true
  const nativeComplete = nativeProtocolComplete && nativeSlotDeclared
  const nativeMethodLimitations = nativePresent ? methodLimitations('nativeViews', nativeMissing) : []
  const companionLimitation = companion === undefined ? ['sidebar-companion-unprobed'] : nativeSlotDeclared ? [] : ['sidebar-companion-missing:nativeSlot']
  const nativeStatus: SupportStatus = nativeComplete
    ? 'available'
    : nativeProtocolComplete && companion === undefined
      ? 'unknown'
      : nativePresent || bridge
        ? 'unavailable'
        : sidebarStatus === 'unavailable'
          ? 'unavailable'
          : 'unknown'
  const nativeEvidence = [evidence('sidebar-facts', nativePresent ? 'probed' : bridge ? 'probed' : 'absent', nativePresent
    ? nativeProtocolComplete
      ? nativeSlotDeclared
        ? 'nativeViews protocol and sidebar nativeSlot companion present'
        : companion === undefined
          ? 'nativeViews protocol present; sidebar nativeSlot companion not probed'
          : 'nativeViews protocol present; sidebar nativeSlot companion absent'
      : `nativeViews protocol missing method(s): ${nativeMissing.join(', ')}`
    : 'nativeViews protocol not present', at)]
  facts.nativeViews = fact(nativeStatus, nativeComplete ? [] : ['nativeViews-unavailable-or-unprobed', ...nativeMethodLimitations, ...companionLimitation], nativeEvidence)

  const modes = protocols.childTabs?.modes ?? []
  const childRequired = modes.includes('native-opener')
    ? ['registerOwner', 'onCreated', 'onClosed', 'adopt']
    : modes.includes('url-only') ? ['onRequested'] : []
  const childMissing = missingMethods(protocols.childTabs?.methods, childRequired)
  const childProtocolComplete = modes.length > 0 && childMissing.length === 0
  const needsReservedTab = modes.includes('native-opener')
  const reservedTabDeclared = companionMethods?.includes('openReservedTab') === true
  const childComplete = childProtocolComplete && (!needsReservedTab || reservedTabDeclared)
  const childStatus: SupportStatus = modes.includes('native-opener') && childComplete
    ? 'available'
    : modes.includes('url-only') && childComplete
      ? 'degraded'
      : childProtocolComplete && needsReservedTab && companion === undefined
        ? 'unknown'
        : modes.length > 0 || nativeStatus === 'available'
          ? 'unavailable'
          : nativeStatus
  const childCompanionLimitation = !needsReservedTab ? [] : companion === undefined ? ['sidebar-companion-unprobed'] : reservedTabDeclared ? [] : ['sidebar-companion-missing:openReservedTab']
  const childLimitations = modes.includes('native-opener') && childComplete
    ? []
    : modes.includes('url-only') && childComplete
      ? ['url-only', 'no-native-opener']
      : ['childTabs-unavailable-or-unprobed', ...methodLimitations('childTabs', childMissing), ...childCompanionLimitation]
  facts['childTabs'] = fact(childStatus, childLimitations, [evidence('sidebar-facts', modes.length > 0 ? 'probed' : 'absent', modes.length > 0
    ? childComplete ? `childTabs modes: ${modes.join(', ')}` : `childTabs missing method(s): ${childMissing.join(', ')}`
    : 'childTabs protocol not present', at)])

  const automationStatus: SupportStatus = nativeStatus === 'available' ? 'available' : bridge ? 'unknown' : nativeStatus
  const automationLimitations = automationStatus === 'available'
    ? []
    : bridge
      ? ['legacy-automation-endpoint-not-probed', 'nativeViews-unavailable', ...nativeMethodLimitations]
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
