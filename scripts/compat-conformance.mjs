#!/usr/bin/env node
/**
 * Validate a community shell protocol description and print a machine-readable conformance result.
 * Input JSON shape:
 * {
 *   "browserBridge": { "methods": ["acquire", "release", "onOpenRequested"], "persistentSession": true },
 *   "nativeViews": { "present": true, "persistentSession": true },
 *   "childTabs": { "version": 2 },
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

const REQUIRED_BRIDGE_METHODS = ['acquire', 'release', 'onOpenRequested']
const REQUIRED_ERROR_CODES = [
  'BROWSER_BRIDGE_VERSION_MISMATCH',
  'BROWSER_BRIDGE_PROTOCOL_MISMATCH',
  'BROWSER_BRIDGE_OUTDATED',
  'BROWSER_NATIVE_SURFACE_UNAVAILABLE',
  'BROWSER_NATIVE_CHILD_UNAVAILABLE',
]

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
    const methods = Array.isArray(bridgeInput.methods) ? bridgeInput.methods.filter(name => typeof name === 'string') : []
    const bridge = Object.fromEntries(methods.map(name => [name, () => {}]))
    if (bridgeInput.persistentSession === true) bridge.persistentSession = true
    if (input.nativeViews?.present === true) {
      bridge.nativeViews = { protocolVersion: 1, ...input.nativeViews.persistentSession === true ? { persistentSession: true } : {} }
    }
    if (input.childTabs?.version === 1 || input.childTabs?.version === 2) bridge.childTabs = { protocolVersion: input.childTabs.version }
    const scope = methods.length === 0 && input.nativeViews?.present !== true && input.childTabs === undefined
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
    const presentMethods = inventory.protocols.browserBridge?.methods ?? []
    const missingMethods = REQUIRED_BRIDGE_METHODS.filter(name => !presentMethods.includes(name))
    const missingProtocols = [
      ...inventory.protocols.browserBridge === undefined ? ['browserBridge'] : [],
      ...inventory.protocols.nativeViews === undefined ? ['nativeViews'] : [],
      ...inventory.protocols.childTabs === undefined ? ['childTabs'] : [],
    ]
    const level = inventory.protocols.browserBridge === undefined || missingMethods.length > 0
      ? 'nonconformant'
      : inventory.protocols.nativeViews !== undefined && inventory.protocols.childTabs?.version === 2
        ? 'full-sidebar-automation'
        : inventory.protocols.nativeViews !== undefined
          ? 'degraded-sidebar-automation'
          : 'manual-or-legacy-sidebar'
    const relevant = Object.fromEntries(decisions
      .filter(decision => ['sidebar.acquire', 'sidebar.nativeViews', 'sidebar.childTabs', 'browser.navigate', 'browser.observe', 'browser.interaction', 'maintenance.patch'].includes(decision.feature))
      .map(decision => [decision.feature, { status: decision.status, reasonCodes: decision.reasonCodes, userAction: decision.userAction }]))
    process.stdout.write(JSON.stringify({
      schema: 'dsh.browser.conformance/v1',
      ok: level === 'full-sidebar-automation' || level === 'degraded-sidebar-automation',
      level,
      missing: {
        methods: missingMethods,
        protocols: missingProtocols,
        errorCodes: REQUIRED_ERROR_CODES,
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
