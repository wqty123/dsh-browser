/** Project feature decisions onto model-facing tool visibility. */
import type { CompatibilityDecision, SupportStatus } from './contracts.ts'
import { featuresForTool, type BrowserFeature } from './feature-catalog.ts'
import { collectCompatibilityFacts } from './collect-facts.ts'
import { compileCapabilityInventory } from './capability-inventory.ts'
import { compilePolicySnapshot } from './policy-snapshot.ts'
import { compileCompatibilityDecisions } from './decision-compiler.ts'

export interface ToolProjectionEntry {
  readonly tool: string
  readonly visible: boolean
  readonly status: SupportStatus
  readonly features: readonly string[]
  readonly reasonCodes: readonly string[]
}

const RANK: Record<SupportStatus, number> = { unavailable: 0, unknown: 1, degraded: 2, available: 3 }
const worst = (statuses: readonly SupportStatus[]): SupportStatus => statuses.reduce((a, b) => RANK[b] < RANK[a] ? b : a, 'available')

/**
 * Features used for tool projection. T2 automation features win over manual/product-surface
 * mentions of the same tool: a visible panel does not make an agent automation tool available.
 */
export function projectionFeaturesForTool(tool: string): readonly BrowserFeature[] {
  // These two tools are operation-shaped rather than capability-shaped: auth splits read/write
  // gates inside one schema, and `do` mixes script-free steps with eval/wait_js. A whole-tool
  // projection would deny operations their existing per-operation gates intentionally allow.
  if (tool === 'dsh_browser_auth' || tool === 'dsh_browser_do') return Object.freeze([])
  const features = featuresForTool(tool)
  const automation = features.filter(feature => feature.tier === 'T2')
  return Object.freeze(automation.length > 0 ? automation : features)
}

export function projectTool(tool: string, decisions: readonly CompatibilityDecision[]): ToolProjectionEntry {
  const features = projectionFeaturesForTool(tool)
  if (features.length === 0) {
    return Object.freeze({ tool, visible: true, status: 'available', features: [], reasonCodes: [] })
  }
  const byFeature = new Map(decisions.map(decision => [decision.feature, decision]))
  if (tool === 'dsh_browser_open') {
    const automation = byFeature.get('browser.navigate')
    const manual = ['panel.navigate', 'panel.open'].map(feature => byFeature.get(feature)).filter(decision => decision !== undefined)
    const manualStatus = manual.length === 0 ? 'unavailable' : worst(manual.map(decision => decision.status))
    const automationStatus = automation?.status ?? 'unavailable'
    const manualRank = RANK[manualStatus]
    const automationRank = RANK[automationStatus]
    const status: SupportStatus = automationRank === RANK.available
      ? 'available'
      : manualRank >= RANK.degraded || automationRank === RANK.degraded
        ? 'degraded'
        : Math.max(manualRank, automationRank) === RANK.unknown
          ? 'unknown'
          : 'unavailable'
    const reasonCodes = [
      ...automation !== undefined && automationStatus !== 'available' ? [automation.reasonCode] : [],
      ...manualRank >= RANK.degraded && automationRank < RANK.available ? ['manual-panel-fallback'] : [],
      ...manualRank < RANK.degraded ? manual.map(decision => decision.reasonCode) : [],
    ]
    return Object.freeze({
      tool,
      visible: status !== 'unavailable',
      status,
      features: Object.freeze(['browser.navigate', 'panel.navigate', 'panel.open']),
      reasonCodes: Object.freeze([...new Set(reasonCodes)]),
    })
  }
  const selected = features.map(feature => byFeature.get(feature.id)).filter(decision => decision !== undefined)
  const status = worst(selected.map(decision => decision.status))
  return Object.freeze({
    tool,
    visible: status !== 'unavailable',
    status,
    features: Object.freeze(features.map(feature => feature.id)),
    reasonCodes: Object.freeze([...new Set(selected.flatMap(decision => decision.reasonCode === 'carrier-capability-available' && status !== 'unavailable' ? [] : [decision.reasonCode]))]),
  })
}

export function projectTools(tools: readonly string[], decisions: readonly CompatibilityDecision[]): ReadonlyMap<string, ToolProjectionEntry> {
  return new Map(tools.map(tool => [tool, projectTool(tool, decisions)] as const))
}

/** Current-host projection. Purely a compile over read-only facts; no provider or host writes. */
export function collectToolProjection(tools: readonly string[]): ReadonlyMap<string, ToolProjectionEntry> {
  const facts = collectCompatibilityFacts()
  const inventory = compileCapabilityInventory(facts)
  const policy = compilePolicySnapshot(facts.settings, inventory.cacheKey, facts.generatedAt)
  return projectTools(tools, compileCompatibilityDecisions(inventory, policy))
}
