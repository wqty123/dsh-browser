/**
 * Protocol probe adapter: host-features decides whether a protocol object is usable; this module
 * only serializes that outcome as evidence. It makes no product decision and never writes state.
 */
import type { CapabilityInventory, EvidenceRef } from './contracts.ts'
import { desktopBrowserBridge, nativeChildTabs, nativeViews, urlChildTabs } from './host-features.ts'
import { evidence } from './fact-utils.ts'

const NATIVE_VIEW_METHODS = ['acquire', 'attach', 'command', 'onState', 'release']
const URL_CHILD_TAB_METHODS = ['onRequested']
const NATIVE_CHILD_TAB_METHODS = ['registerOwner', 'onCreated', 'onClosed', 'adopt']

export interface ProtocolFacts {
  readonly protocols: CapabilityInventory['protocols']
  readonly evidence: readonly EvidenceRef[]
}

function functionNames(value: object, expected: readonly string[] = []): readonly string[] {
  const names = new Set([...expected, ...Object.keys(value)])
  return [...names].filter(key => typeof (value as Record<string, unknown>)[key] === 'function').sort()
}

/**
 * Probe the host protocols visible from one scope. Passing a fixture global keeps this read-only
 * and deterministic; production callers may pass `globalThis` later without changing the shape.
 */
export function probeHostProtocols(scope: object = globalThis, at?: string): ProtocolFacts {
  const bridge = desktopBrowserBridge(scope)
  const views = nativeViews(bridge ?? scope)
  const urlTabs = urlChildTabs(bridge)
  const nativeTabs = nativeChildTabs(bridge)
  const details: EvidenceRef[] = []
  const protocols: {
    browserBridge?: CapabilityInventory['protocols']['browserBridge']
    nativeViews?: CapabilityInventory['protocols']['nativeViews']
    childTabs?: CapabilityInventory['protocols']['childTabs']
    sidebarCompanion?: CapabilityInventory['protocols']['sidebarCompanion']
  } = {}

  if (bridge === undefined) {
    details.push(evidence('desktop-bridge-probe', 'absent', 'protocol 1 browser bridge not present', at))
  } else {
    const methods = functionNames(bridge, ['acquire', 'release', 'onOpenRequested'])
    protocols.browserBridge = { version: 1, methods, errorCodes: [] }
    details.push(evidence('desktop-bridge-probe', 'probed', `protocol 1 methods: ${methods.join(', ') || 'none enumerable'}`, at))
  }

  const companion = bridge?.sidebarCompanion
  if (companion?.protocolVersion === 1 && Array.isArray(companion.methods) && companion.methods.every(name => typeof name === 'string')) {
    const methods = [...new Set(companion.methods)].sort()
    protocols.sidebarCompanion = { version: 1, methods: Object.freeze(methods) }
    details.push(evidence('sidebar-companion-probe', 'probed', `methods: ${methods.join(', ') || 'none declared'}`, at))
  } else if (companion !== undefined) {
    details.push(evidence('sidebar-companion-probe', 'absent', 'sidebarCompanion declaration malformed', at))
  } else {
    details.push(evidence('sidebar-companion-probe', 'absent', 'sidebarCompanion declaration not present', at))
  }

  if (views !== undefined) {
    protocols.nativeViews = { version: 1, methods: functionNames(views, NATIVE_VIEW_METHODS), ...views.persistentSession === true ? { persistentSession: true } : {} }
    details.push(evidence('native-views-probe', 'probed', `protocol 1${views.persistentSession === true ? ' with persistentSession' : ''}`, at))
  } else {
    details.push(evidence('native-views-probe', 'absent', 'nativeViews protocol 1 not present', at))
  }

  const modes: ('url-only' | 'native-opener')[] = []
  if (urlTabs !== undefined) modes.push('url-only')
  if (nativeTabs !== undefined) modes.push('native-opener')
  if (modes.length > 0) {
    const version = nativeTabs !== undefined ? 2 : 1
    const tabObject = nativeTabs ?? urlTabs
    protocols.childTabs = {
      version,
      modes: Object.freeze(modes),
      methods: tabObject === undefined ? [] : functionNames(tabObject, version === 2 ? NATIVE_CHILD_TAB_METHODS : URL_CHILD_TAB_METHODS),
    }
    details.push(evidence('child-tabs-probe', 'probed', `modes: ${modes.join(', ')}`, at))
  } else {
    details.push(evidence('child-tabs-probe', 'absent', 'childTabs protocol not present', at))
  }

  return { protocols, evidence: Object.freeze(details) }
}
