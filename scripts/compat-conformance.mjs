#!/usr/bin/env node
/**
 * Validate a community shell protocol description and print a machine-readable conformance result.
 * Input JSON shape:
 * {
 *   "browserBridge": { "methods": ["acquire", "release", "onOpenRequested"], "persistentSession": true },
 *   "nativeViews": { "present": true, "methods": ["acquire", "attach", "command", "onState", "release"], "persistentSession": true },
 *   "childTabs": { "version": 2, "methods": ["registerOwner", "onCreated", "onClosed", "adopt"] },
 *   "sidebarRight": { "methods": ["nativeSlot", "openReservedTab"] },
 *   "errorCodes": ["BROWSER_BRIDGE_VERSION_MISMATCH", "BROWSER_BRIDGE_PROTOCOL_MISMATCH", "BROWSER_BRIDGE_OUTDATED", "BROWSER_NATIVE_SURFACE_UNAVAILABLE", "BROWSER_NATIVE_CHILD_UNAVAILABLE"],
 *   "settings": {},
 *   "webPanelPresent": false
 * }
 */
import { readFileSync } from 'node:fs'

const [
  { collectCompatibilityFacts },
  { compileCapabilityInventory },
  { compilePolicySnapshot },
  { compileCompatibilityDecisions },
  { compileCompatReport },
  { settingsFactsFromRaw },
] = await Promise.all([
  import('../lib/compat/collect-facts.js'),
  import('../lib/compat/capability-inventory.js'),
  import('../lib/compat/policy-snapshot.js'),
  import('../lib/compat/decision-compiler.js'),
  import('../lib/compat/report.js'),
  import('../lib/compat/settings-facts.js'),
])

const REQUIRED_METHODS = {
  browserBridge: ['acquire', 'release', 'onOpenRequested'],
  nativeViews: ['acquire', 'attach', 'command', 'onState', 'release'],
  childTabs1: ['onRequested'],
  childTabs2: ['registerOwner', 'onCreated', 'onClosed', 'adopt'],
}
const REQUIRED_ERROR_CODES = [
  'BROWSER_BRIDGE_VERSION_MISMATCH',
  'BROWSER_BRIDGE_PROTOCOL_MISMATCH',
  'BROWSER_BRIDGE_OUTDATED',
  'BROWSER_NATIVE_SURFACE_UNAVAILABLE',
  'BROWSER_NATIVE_CHILD_UNAVAILABLE',
]
const methodNames = value => Array.isArray(value) ? value.filter(name => typeof name === 'string') : []
const functionsFor = names => Object.fromEntries(names.map(name => [name, () => {}]))
const missing = (present, required) => required.filter(name => !present.includes(name))

function usage() {
  console.error('usage: node scripts/compat-conformance.mjs <shell-protocol-fixture.json>')
  process.exitCode = 2
}

const file = process.argv[2]
if (file === undefined) usage()
else {
  try {
    const input = JSON.parse(readFileSync(file, 'utf8'))
    const bridgeInput = input.browserBridge ?? {}
    const bridgeMethods = methodNames(bridgeInput.methods)
    const bridge = functionsFor(bridgeMethods)
    if (bridgeInput.persistentSession === true) bridge.persistentSession = true

    const nativeInput = input.nativeViews ?? {}
    const nativeMethods = methodNames(nativeInput.methods)
    if (nativeInput.present === true) {
      bridge.nativeViews = {
        protocolVersion: 1,
        ...functionsFor(nativeMethods),
        ...nativeInput.persistentSession === true ? { persistentSession: true } : {},
      }
    }

    const childVersion = input.childTabs?.version
    const childMethods = methodNames(input.childTabs?.methods)
    if (childVersion === 1 || childVersion === 2) bridge.childTabs = { protocolVersion: childVersion, ...functionsFor(childMethods) }
    const sidebarRightMethods = methodNames(input.sidebarRight?.methods)
    bridge.sidebarCompanion = { protocolVersion: 1, methods: sidebarRightMethods }
    const declaredErrorCodes = methodNames(input.errorCodes)

    const scope = bridgeMethods.length === 0 && nativeInput.present !== true && input.childTabs === undefined
      ? {}
      : { dshDesktop: { protocolVersion: 1, browser: bridge } }
    const at = '2026-01-01T00:00:00.000Z'
    const facts = collectCompatibilityFacts({
      shell: {
        kind: 'third-party-shell',
        patchable: false,
        reason: 'community shell conformance input',
        recommendedCarrier: 'chrome',
        version: typeof input.version === 'string' ? input.version : 'unknown',
      },
      scope,
      settings: settingsFactsFromRaw(input.settings ?? {}, at),
      webPanelPresent: input.webPanelPresent === true,
      system: {
        chrome: { detected: false, detail: 'conformance fixture excludes system carriers' },
        edge: { detected: false, detail: 'conformance fixture excludes system carriers' },
        electron: { detected: false, detail: 'conformance fixture excludes system carriers' },
      },
      at,
    })
    const inventory = compileCapabilityInventory(facts)
    const policy = compilePolicySnapshot(facts.settings, inventory.cacheKey, at)
    const decisions = compileCompatibilityDecisions(inventory, policy)
    const report = compileCompatReport({ inventory, policy, decisions, generatedAt: at })

    const presentBridgeMethods = inventory.protocols.browserBridge?.methods ?? []
    const presentNativeMethods = inventory.protocols.nativeViews?.methods ?? []
    const presentChildMethods = inventory.protocols.childTabs?.methods ?? []
    const childRequired = childVersion === 2 ? REQUIRED_METHODS.childTabs2 : childVersion === 1 ? REQUIRED_METHODS.childTabs1 : []
    const companionRequired = [
      ...nativeInput.present === true ? ['nativeSlot'] : [],
      ...childVersion === 2 ? ['openReservedTab'] : [],
    ]
    const missingMethods = {
      browserBridge: missing(presentBridgeMethods, REQUIRED_METHODS.browserBridge),
      nativeViews: nativeInput.present === true ? missing(presentNativeMethods, REQUIRED_METHODS.nativeViews) : [],
      childTabs: missing(presentChildMethods, childRequired),
      sidebarRight: missing(sidebarRightMethods, companionRequired),
    }
    const missingProtocols = [
      ...inventory.protocols.browserBridge === undefined ? ['browserBridge'] : [],
      ...inventory.protocols.nativeViews === undefined ? ['nativeViews'] : [],
      ...inventory.protocols.childTabs === undefined ? ['childTabs'] : [],
    ]
    const bridgeComplete = inventory.protocols.browserBridge !== undefined && missingMethods.browserBridge.length === 0
    const nativeComplete = inventory.protocols.nativeViews !== undefined && missingMethods.nativeViews.length === 0
    const childComplete = input.childTabs === undefined || missingMethods.childTabs.length === 0
    const level = !bridgeComplete || (nativeInput.present === true && !nativeComplete) || !childComplete || missingMethods.sidebarRight.length > 0
      ? 'nonconformant'
      : nativeComplete && inventory.protocols.childTabs?.version === 2
        ? 'full-sidebar-automation'
        : nativeComplete
          ? 'degraded-sidebar-automation'
          : 'manual-or-legacy-sidebar'
    const relevant = Object.fromEntries(decisions
      .filter(decision => ['sidebar.acquire', 'sidebar.nativeViews', 'sidebar.childTabs', 'browser.navigate', 'browser.observe', 'browser.interaction', 'maintenance.patch'].includes(decision.feature))
      .map(decision => [decision.feature, { status: decision.status, reasonCode: decision.reasonCode, userAction: decision.userAction }]))
    const companionUnavailable = (feature, method) => {
      if (!missingMethods.sidebarRight.includes(method) || relevant[feature] === undefined) return
      relevant[feature] = {
        status: 'unavailable',
        reasonCode: `sidebar-right-${method}-missing`,
        userAction: 'implement-shell-sidebar-right',
      }
    }
    companionUnavailable('sidebar.nativeViews', 'nativeSlot')
    companionUnavailable('sidebar.childTabs', 'openReservedTab')
    process.stdout.write(JSON.stringify({
      schema: 'dsh.browser.conformance/v1',
      ok: level === 'full-sidebar-automation' || level === 'degraded-sidebar-automation',
      level,
      missing: {
        methods: missingMethods,
        protocols: missingProtocols,
        errorCodes: missing(declaredErrorCodes, REQUIRED_ERROR_CODES),
      },
      decisions: relevant,
      report,
    }, null, 2) + '\n')
    if (level === 'nonconformant') process.exitCode = 1
  } catch (error) {
    console.error(`compat-conformance: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
