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
}

const BARE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/u
// Embedded paths inside a sentence: drive-letter, UNC, and the usual per-user POSIX roots.
// Path segments may contain spaces (a user directory named "Alice Smith"), so an embedded path runs to the next
// list delimiter or the end of the detail; over-redacting trailing words is the safe side.
const EMBEDDED_PATH = /(?:[A-Za-z]:[\\/]|\\\\|\/(?:Users|home|private|var\/folders)\/)[^;,'"\n]+/gu

function sanitizeDetail(detail: string, root: string | undefined): string {
  let out = root === undefined || root === '' ? detail : detail.split(root).join('<host-root>')
  // A detail that is itself a path (an executable location, which may contain spaces) says nothing
  // beyond "found"; the status and confidence already carry that.
  if (BARE_PATH.test(out)) return '<path>'
  return out.replace(EMBEDDED_PATH, '<path>')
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
  }
}
