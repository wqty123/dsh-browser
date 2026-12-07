/** Machine-readable compatibility report projection. Read-only and safe to serialize. */
import { COMPAT_SCHEMA, type CapabilityInventory, type CompatibilityDecision, type CompatSchemaVersion, type EvidenceRef, type HostProfile, type PolicySnapshot, type SupportStatus } from './contracts.ts'

export interface CompatReport {
  readonly schema: CompatSchemaVersion
  readonly generatedAt: string
  readonly pluginVersion?: string
  readonly host: HostProfile
  readonly inventory: CapabilityInventory
  readonly policy: PolicySnapshot
  readonly decisions: readonly CompatibilityDecision[]
  readonly summary: Readonly<Record<SupportStatus, number>>
  readonly toolRegistration: {
    readonly mode: 'dynamic-settings-watch'
    readonly refresh: 'settings-file-change'
  }
}

function sanitizeDetail(detail: string, root: string | undefined): string {
  let out = root === undefined || root === '' ? detail : detail.split(root).join('<host-root>')
  const pathStart = out.search(/(?:[A-Za-z]:[\\/]|\/(?:home|Users|root|tmp|var|opt|usr|etc)(?:[\\/]))/u)
  if (pathStart >= 0) out = `${out.slice(0, pathStart)}<path>`
  if (/^(?:[A-Za-z]:[\\/]|\/)/u.test(out)) out = '<path>'
  return out
}

function sanitizeEvidence(rows: readonly EvidenceRef[], root: string | undefined): readonly EvidenceRef[] {
  return rows.map(row => ({ ...row, detail: sanitizeDetail(row.detail, root) }))
}

function sanitizeHost(host: HostProfile): HostProfile {
  return {
    ...host,
    ...host.root === undefined ? {} : { root: undefined },
    ...host.runtime === undefined ? {} : { runtime: sanitizeDetail(host.runtime, host.root) },
    evidence: sanitizeEvidence(host.evidence, host.root),
  }
}

function sanitizeInventory(inventory: CapabilityInventory): CapabilityInventory {
  const root = inventory.host.root
  const carriers = Object.fromEntries(Object.entries(inventory.carriers).map(([carrier, facts]) => [
    carrier,
    Object.fromEntries(Object.entries(facts).map(([capability, fact]) => [
      capability,
      { ...fact, evidence: sanitizeEvidence(fact.evidence, root) },
    ])),
  ])) as CapabilityInventory['carriers']
  return { ...inventory, host: sanitizeHost(inventory.host), carriers }
}

function summarize(decisions: readonly CompatibilityDecision[]): Readonly<Record<SupportStatus, number>> {
  const summary: Record<SupportStatus, number> = { available: 0, degraded: 0, unavailable: 0, unknown: 0 }
  for (const decision of decisions) summary[decision.status] += 1
  return summary
}

/**
 * Project decisions into a report a user or community-shell author can attach to diagnostics.
 * Host install roots and bare executable paths are redacted by default; evidence remains enough to
 * explain the decision without turning the report into a machine inventory of private paths.
 */
export function compileCompatReport(input: {
  readonly inventory: CapabilityInventory
  readonly policy: PolicySnapshot
  readonly decisions: readonly CompatibilityDecision[]
  readonly pluginVersion?: string
  readonly generatedAt?: string
  readonly redact?: boolean
}): CompatReport {
  const redact = input.redact !== false
  const inventory = redact ? sanitizeInventory(input.inventory) : input.inventory
  const root = input.inventory.host.root
  const decisions = redact
    ? input.decisions.map(decision => ({ ...decision, evidence: sanitizeEvidence(decision.evidence, root) }))
    : input.decisions
  return {
    schema: COMPAT_SCHEMA,
    generatedAt: input.generatedAt ?? inventory.generatedAt,
    ...input.pluginVersion === undefined ? {} : { pluginVersion: input.pluginVersion },
    host: inventory.host,
    inventory,
    policy: input.policy,
    decisions: Object.freeze(decisions),
    summary: summarize(decisions),
    toolRegistration: Object.freeze({ mode: 'dynamic-settings-watch', refresh: 'settings-file-change' }),
  }
}
