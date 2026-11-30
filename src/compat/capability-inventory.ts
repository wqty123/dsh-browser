/** CapabilityInventory compiler: freeze collected L1 facts into the contract shape. */
import { COMPAT_SCHEMA, type CapabilityInventory } from './contracts.ts'
import type { CompatibilityFacts } from './collect-facts.ts'

/**
 * Compile already-collected facts. Refresh policy stays outside this pure step: callers collect
 * fresh facts when host, settings, protocol scope, or binary inputs may have changed; cacheKey is
 * stable only for semantically identical inputs.
 */
export function compileCapabilityInventory(facts: CompatibilityFacts): CapabilityInventory {
  return {
    schema: COMPAT_SCHEMA,
    host: facts.host,
    carriers: facts.carriers,
    protocols: facts.protocols,
    generatedAt: facts.generatedAt,
    cacheKey: facts.cacheKey,
  }
}
