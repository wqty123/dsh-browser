/**
 * Compatibility tool projection: turns compiled `CompatibilityDecision`s into a per-tool
 * registration plan before any tool is registered, so an unsupported tool is hidden or degraded up
 * front instead of failing when the model calls it.
 *
 * Rules, in order:
 * - escape tools (help, doctor, loader) are always registered;
 * - a tool whose feature reports a closed policy gate is `refuse`d: registered, refused at call time
 *   with the taxonomy error, and additionally hidden while the gate is closed where the registry
 *   supports conditional visibility (gates are live settings, registration happens once);
 * - otherwise the best serving feature decides: available registers, degraded registers with a
 *   notice, unknown and unavailable hide. `unknown` is never treated as available, and a decision's
 *   fallback is reported, never taken: the tool stays hidden.
 * @module dsh-browser/compat/tool-projection
 */
import type { CompatibilityDecision, SupportStatus } from './contracts.ts'
import type { PolicyGateName } from './feature-catalog.ts'
import { closedGateOf, gateReason } from './decision-compiler.ts'
import { BROWSER_ERROR_TAXONOMY } from './error-codes.ts'
import { BROWSER_TOOL_NAMES, toolCapabilityDeclaration } from './tool-capabilities.ts'

export type ToolProjectionMode = 'register' | 'degrade' | 'refuse' | 'hide'

export interface ToolProjection {
  readonly tool: string
  readonly mode: ToolProjectionMode
  readonly status: SupportStatus
  /** The feature whose decision chose the mode. */
  readonly feature?: string
  readonly reasonCode: string
  readonly messageKey: string
  readonly userAction?: string
  /** Taxonomy error code a refused or hidden call reports. */
  readonly errorCode?: string
  /** Policy gates checked live at call time (every gated tool, whatever its mode). */
  readonly gates: readonly PolicyGateName[]
  /** Hidden from the model while a gate is closed; false where the registry cannot hide conditionally. */
  readonly hiddenWhileGateClosed: boolean
  /** Explicit, non-automatic fallback the decision offered; reported only. */
  readonly fallback?: CompatibilityDecision['fallback']
}

export interface ToolProjectionOptions {
  /** Registry capability probe: whether a `when` visibility predicate is honoured. */
  readonly conditionalVisibility: boolean
}

export interface BrowserToolProjection {
  readonly tools: ReadonlyMap<string, ToolProjection>
  /** Projection of one tool; an uncataloged tool is hidden (fail closed). */
  readonly get: (tool: string) => ToolProjection
  readonly summary: Readonly<Record<ToolProjectionMode, readonly string[]>>
}

const RANK: Record<SupportStatus, number> = { unavailable: 0, unknown: 1, degraded: 2, available: 3 }

function errorCodeFor(reasonCode: string): string | undefined {
  return BROWSER_ERROR_TAXONOMY.find(entry => entry.reasonCode === reasonCode)?.code
}

function missingDecision(feature: string): CompatibilityDecision {
  return {
    schema: 'dsh.browser.compat/v1',
    feature,
    status: 'unknown',
    reasonCode: 'decision-missing',
    messageKey: 'compat.status.unknown',
    userAction: 'report-compatibility',
    evidence: [],
  }
}

function fromDecision(tool: string, mode: ToolProjectionMode, decision: CompatibilityDecision, gates: readonly PolicyGateName[], options: ToolProjectionOptions): ToolProjection {
  const errorCode = mode === 'hide' || mode === 'refuse' ? errorCodeFor(decision.reasonCode) ?? 'BROWSER_CARRIER_CAPABILITY_UNAVAILABLE' : undefined
  return Object.freeze({
    tool,
    mode,
    status: decision.status,
    feature: decision.feature,
    reasonCode: decision.reasonCode,
    messageKey: decision.messageKey,
    ...decision.userAction === undefined ? {} : { userAction: decision.userAction },
    ...errorCode === undefined ? {} : { errorCode },
    gates,
    hiddenWhileGateClosed: gates.length > 0 && options.conditionalVisibility,
    ...decision.fallback === undefined ? {} : { fallback: Object.freeze({ ...decision.fallback, automatic: false }) },
  })
}

function projectTool(tool: string, byFeature: ReadonlyMap<string, CompatibilityDecision>, options: ToolProjectionOptions): ToolProjection {
  const declaration = toolCapabilityDeclaration(tool)
  if (declaration === undefined) {
    return Object.freeze({ tool, mode: 'hide', status: 'unknown', reasonCode: 'tool-not-cataloged', messageKey: 'compat.status.unknown', userAction: 'report-compatibility', errorCode: 'BROWSER_CARRIER_CAPABILITY_UNAVAILABLE', gates: [], hiddenWhileGateClosed: false })
  }
  const decisions = declaration.features.map(feature => byFeature.get(feature) ?? missingDecision(feature))
  const gates = declaration.gates
  if (declaration.escape) {
    const decision = decisions[0] ?? missingDecision(declaration.features[0] ?? tool)
    return Object.freeze({ tool, mode: 'register', status: decision.status, feature: decision.feature, reasonCode: 'escape-path', messageKey: 'compat.status.available', gates, hiddenWhileGateClosed: false })
  }
  const gated = decisions.find(decision => closedGateOf(decision) !== undefined)
  if (gated !== undefined) return fromDecision(tool, 'refuse', gated, gates, options)
  const best = decisions.reduce((top, decision) => RANK[decision.status] > RANK[top.status] ? decision : top, decisions[0]!)
  const mode: ToolProjectionMode = best.status === 'available' ? 'register' : best.status === 'degraded' ? 'degrade' : 'hide'
  const withFallback = mode === 'hide' ? decisions.find(decision => decision.fallback !== undefined) : undefined
  return fromDecision(tool, mode, withFallback === undefined ? best : { ...best, fallback: withFallback.fallback }, gates, options)
}

/**
 * Project compiled decisions onto every cataloged tool.
 * @param decisions - `compileCompatibilityDecisions` output; a feature without a decision is unknown.
 * @param options - registry capability probes.
 */
export function projectBrowserTools(decisions: readonly CompatibilityDecision[], options: ToolProjectionOptions): BrowserToolProjection {
  const byFeature = new Map(decisions.map(decision => [decision.feature, decision]))
  const tools = new Map(BROWSER_TOOL_NAMES.map(tool => [tool, projectTool(tool, byFeature, options)]))
  const summary: Record<ToolProjectionMode, string[]> = { register: [], degrade: [], refuse: [], hide: [] }
  for (const projection of tools.values()) summary[projection.mode].push(projection.tool)
  return {
    tools,
    get: tool => tools.get(tool) ?? projectTool(tool, byFeature, options),
    summary: Object.freeze(Object.fromEntries(Object.entries(summary).map(([mode, names]) => [mode, Object.freeze(names.sort())])) as Record<ToolProjectionMode, readonly string[]>),
  }
}

/** Gate names in `gates` that are closed in the live settings. */
export function closedGates(gates: readonly PolicyGateName[], live: Readonly<Record<PolicyGateName, boolean>>): readonly PolicyGateName[] {
  return gates.filter(gate => live[gate] !== true)
}

/** Structured refusal for a call whose gate is closed: the taxonomy error code and its routing fields. */
export function gateRefusal(tool: string, gate: PolicyGateName): { readonly code: string; readonly message: string; readonly reasonCode: string; readonly userAction?: string } {
  const reason = gateReason(gate)
  const code = errorCodeFor(reason.reasonCode) ?? 'BROWSER_TOOL_FAILED'
  return {
    code,
    reasonCode: reason.reasonCode,
    ...reason.userAction === undefined ? {} : { userAction: reason.userAction },
    message: `${tool} is switched off by the ${gate} policy gate in browser settings (${reason.reasonCode}${reason.userAction === undefined ? '' : `; action: ${reason.userAction}`}). The model cannot lift it; ask the user to change the setting.`,
  }
}

/** One human/model-readable line per non-registered tool, for help and diagnostics. */
export function projectionNotes(projection: BrowserToolProjection): readonly string[] {
  return [...projection.tools.values()]
    .filter(entry => entry.mode !== 'register')
    .map(entry => `${entry.tool}: ${entry.mode} (${entry.reasonCode}${entry.userAction === undefined ? '' : `; action: ${entry.userAction}`}${entry.fallback === undefined ? '' : `; manual fallback: ${entry.fallback.feature} on ${entry.fallback.carrier}`})`)
}
