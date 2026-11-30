/** Shared helpers for read-only compatibility facts. */
import { createHash } from 'node:crypto'
import type { CarrierCapabilityFact, EvidenceConfidence, EvidenceRef, SupportStatus } from './contracts.ts'

/** JSON with object keys sorted recursively, so hashes do not depend on construction order. */
export function stableJson(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(entry => stableJson(entry)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
  return `{${entries.join(',')}}`
}

/** Stable content hash for fact inputs; never a host version comparison. */
export function factHash(value: unknown): string {
  return `sha256:${createHash('sha256').update(stableJson(value)).digest('hex')}`
}

export function evidence(source: string, confidence: EvidenceConfidence, detail: string, at?: string): EvidenceRef {
  return { source, confidence, detail, ...at === undefined ? {} : { at } }
}

export function capabilityFact(status: SupportStatus, limitations: readonly string[], evidence: readonly EvidenceRef[]): CarrierCapabilityFact {
  return { status, limitations: Object.freeze([...limitations]), evidence: Object.freeze([...evidence]) }
}
