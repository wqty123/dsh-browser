/**
 * Tool capability declarations: which catalog features (and therefore which carrier capabilities
 * and policy gates) each model-facing browser tool depends on. Derived from `BROWSER_FEATURES`, the
 * single source of truth; this module adds no second map, only the per-tool view of it.
 * @module dsh-browser/compat/tool-capabilities
 */
import { BROWSER_FEATURES, type FeatureTier, type PolicyGateName } from './feature-catalog.ts'

/** Tools that projection never hides: guidance, diagnostics and the group loader are the escape/report path. */
export const ESCAPE_TOOLS: ReadonlySet<string> = new Set(['dsh_browser_help', 'dsh_browser_doctor', 'dsh_browser_load_tools'])

export interface ToolCapabilityDeclaration {
  readonly tool: string
  /** Catalog features that can each serve the tool; the tool is usable when any one of them is. */
  readonly features: readonly string[]
  /** Union of the serving features' gates; any closed gate refuses the tool. */
  readonly gates: readonly PolicyGateName[]
  /** Union of the serving features' capabilities, for diagnostics. */
  readonly capabilities: readonly string[]
  /** Lowest tier among the serving features. */
  readonly tier: FeatureTier
  /** Never hidden by compatibility projection. */
  readonly escape: boolean
}

function declare(tool: string): ToolCapabilityDeclaration {
  const features = BROWSER_FEATURES.filter(feature => feature.tools.includes(tool))
  return Object.freeze({
    tool,
    features: Object.freeze(features.map(feature => feature.id)),
    gates: Object.freeze([...new Set(features.flatMap(feature => feature.gates))]),
    capabilities: Object.freeze([...new Set(features.flatMap(feature => feature.capabilities))]),
    tier: features.map(feature => feature.tier).sort()[0] ?? 'T0',
    escape: ESCAPE_TOOLS.has(tool),
  })
}

/** Every cataloged tool, in first-mention catalog order. */
export const BROWSER_TOOL_NAMES: readonly string[] = Object.freeze([...new Set(BROWSER_FEATURES.flatMap(feature => feature.tools))])

export const BROWSER_TOOL_DECLARATIONS: ReadonlyMap<string, ToolCapabilityDeclaration> = new Map(BROWSER_TOOL_NAMES.map(tool => [tool, declare(tool)]))

/** The declaration of one tool; undefined for a tool the catalog does not know. */
export function toolCapabilityDeclaration(tool: string): ToolCapabilityDeclaration | undefined {
  return BROWSER_TOOL_DECLARATIONS.get(tool)
}

/**
 * Drift between the tools a surface registers and the tools the catalog declares.
 * @param registered - tool names the tool layer defines or registers.
 * @returns tools registered without a catalog feature, and cataloged tools nothing registers.
 */
export function toolCatalogDrift(registered: Iterable<string>): { readonly uncataloged: readonly string[]; readonly unregistered: readonly string[] } {
  const names = new Set(registered)
  return {
    uncataloged: [...names].filter(tool => !BROWSER_TOOL_DECLARATIONS.has(tool)).sort(),
    unregistered: BROWSER_TOOL_NAMES.filter(tool => !names.has(tool)).sort(),
  }
}
