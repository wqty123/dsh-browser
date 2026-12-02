/**
 * Read-only compatibility report route. The report is compiled from facts on each GET; it never
 * patches a host, launches a browser, provisions a runtime, or writes settings.
 * @module dsh-browser/browser-electron/compat-route
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { COMPAT_REPORT_ROUTE } from '../../assets/browser-policy.mjs'
import { collectCompatibilityFacts, type CollectCompatibilityFactsOptions } from '../compat/collect-facts.ts'
import { compileCapabilityInventory } from '../compat/capability-inventory.ts'
import { compilePolicySnapshot } from '../compat/policy-snapshot.ts'
import { compileCompatibilityDecisions } from '../compat/decision-compiler.ts'
import { compileCompatReport, type CompatReport } from '../compat/report.ts'
import { replyJson } from '../host/json-reply.ts'
import { sameOrigin } from '../host/origin-admission.ts'

export { COMPAT_REPORT_ROUTE }

export interface CompatReportDeps {
  readonly pluginVersion?: string
  readonly collect?: (options?: CollectCompatibilityFactsOptions) => ReturnType<typeof collectCompatibilityFacts>
}

/** Compile one redacted report. Purely read-only apart from the local process memory it uses. */
export function createCompatReport(deps: CompatReportDeps = {}): CompatReport {
  const facts = (deps.collect ?? collectCompatibilityFacts)()
  const inventory = compileCapabilityInventory(facts)
  const policy = compilePolicySnapshot(facts.settings, inventory.cacheKey, facts.generatedAt)
  const decisions = compileCompatibilityDecisions(inventory, policy)
  return compileCompatReport({
    inventory,
    policy,
    decisions,
    ...deps.pluginVersion === undefined ? {} : { pluginVersion: deps.pluginVersion },
    generatedAt: facts.generatedAt,
  })
}

/** GET the machine-readable report. Reads follow the same browser-origin rule as settings reads. */
export async function handleCompatReport(request: IncomingMessage, response: ServerResponse, deps: CompatReportDeps = {}): Promise<void> {
  if (request.method !== 'GET') {
    replyJson(response, 405, { ok: false, error: 'method-not-allowed' })
    return
  }
  if (!sameOrigin(request)) {
    replyJson(response, 403, { ok: false, error: 'not-same-origin' })
    return
  }
  try {
    replyJson(response, 200, { ok: true, report: createCompatReport(deps) })
  } catch (error) {
    replyJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}
