/**
 * Read-only compatibility report route (L3 shadow mode). A GET collects L1 facts, compiles L2
 * decisions and returns the redacted report; it never writes settings, launches a browser,
 * patches a host or starts provisioning, and nothing here feeds tool registration or provider choice.
 * @module dsh-browser/browser-electron/compat-route
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { COMPAT_REPORT_ROUTE, URL_PARSE_BASE } from '../../assets/browser-policy.mjs'
import { collectCompatibilityFacts, type CompatibilityFacts } from '../compat/collect-facts.ts'
import { compileCapabilityInventory } from '../compat/capability-inventory.ts'
import { compilePolicySnapshot } from '../compat/policy-snapshot.ts'
import { compileCompatibilityDecisions } from '../compat/decision-compiler.ts'
import { compileCompatReport, type CompatReport } from '../compat/report.ts'
import { summarizeCompatUserActions, type CompatUserActionId, type CompatUserActionSummary } from '../compat/user-actions.ts'
import type { CapabilityInventory } from '../compat/contracts.ts'
import { isDirectLoopback } from './authenticated-route.ts'
import { replyJson } from './json-reply.ts'
import { sameOrigin } from './settings-route.ts'

export { COMPAT_REPORT_ROUTE }

export interface CompatReportDeps {
  /** Read-only fact collection; defaults to the real L1 collector. */
  readonly collect?: () => CompatibilityFacts
  readonly pluginVersion?: () => string | undefined
}

export interface CompatReportView {
  readonly report: CompatReport
  readonly actions: readonly CompatUserActionSummary[]
}

/** Collect, compile and redact one report. Shared by the route and any local debug caller. */
/** Saving a browser that discovery found missing would replace a working carrier with one that only explains it is absent. */
function missingBrowserChoices(inventory: CapabilityInventory): CompatUserActionId[] {
  return (['chrome', 'edge'] as const)
    .filter(channel => Object.values(inventory.carriers[channel]).some(fact => fact.limitations.includes('executable-or-cdp-unavailable')))
    .map(channel => `choose-${channel}` as const)
}

export function buildCompatReport(deps: CompatReportDeps = {}): CompatReportView {
  const facts = (deps.collect ?? (() => collectCompatibilityFacts()))()
  const inventory = compileCapabilityInventory(facts)
  const policy = compilePolicySnapshot(facts.settings, inventory.cacheKey, facts.generatedAt)
  const decisions = compileCompatibilityDecisions(inventory, policy)
  const pluginVersion = deps.pluginVersion?.()
  const report = compileCompatReport({ inventory, policy, decisions, ...pluginVersion === undefined ? {} : { pluginVersion } })
  return { report, actions: summarizeCompatUserActions(report.decisions, missingBrowserChoices(inventory)) }
}

/**
 * GET returns the full redacted report; `?view=summary` returns only counts and structured actions
 * for the compact settings entry. Admission matches the credentials route: same-origin read rule
 * plus a direct loopback socket with no forwarding headers.
 */
export function createCompatReportHandler(deps: CompatReportDeps = {}): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  return async (request, response) => {
    if (request.method !== 'GET' && request.method !== undefined) {
      response.writeHead(405, { allow: 'GET' })
      response.end()
      return
    }
    if (!sameOrigin(request, false)) { replyJson(response, 403, { ok: false, error: 'not-same-origin' }); return }
    if (!isDirectLoopback(request)) { replyJson(response, 403, { ok: false, error: 'local-request-required' }); return }
    let view: CompatReportView
    try {
      view = buildCompatReport(deps)
    } catch {
      // Probe failures can carry local paths in their messages; the report is for sharing.
      replyJson(response, 500, { ok: false, error: 'compat-report-failed' })
      return
    }
    const summaryOnly = new URL(request.url ?? '/', URL_PARSE_BASE).searchParams.get('view') === 'summary'
    if (summaryOnly) {
      const { report, actions } = view
      replyJson(response, 200, {
        ok: true,
        schema: report.schema,
        generatedAt: report.generatedAt,
        policyRevision: report.policy.revision,
        hostKind: report.host.kind,
        summary: report.summary,
        actions,
      })
      return
    }
    replyJson(response, 200, { ok: true, ...view })
  }
}
