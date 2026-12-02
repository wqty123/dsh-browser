/**
 * Diagnostic export and control for memory-only browser audit events.
 * The route never accepts or returns cookie values, credentials, page bodies, typed text,
 * reference contents, or file contents.
 * @module dsh-browser/browser-electron/audit-route
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { AUDIT_ROUTE } from '../../assets/browser-policy.mjs'
import { auditEventFromReceipt, browserAudit, type AuditEvent } from '../browser/audit.ts'
import { browserInvocations, type ActionReceipt } from '../browser/invocation.ts'
import { readJsonBody } from '../host/http-body.ts'
import { replyJson } from '../host/json-reply.ts'
import { isDirectLoopback } from '../host/authenticated-route.ts'
import { sameOrigin } from '../host/origin-admission.ts'
import type { PersistentAuditStore } from './persistent-audit.ts'

export { AUDIT_ROUTE }

/** GET exports diagnostics; POST enables/disables future recording; DELETE clears retained events. */
export interface AuditRouteDeps {
  readonly persistent?: PersistentAuditStore
}

function mergedAudit(persistent: PersistentAuditStore | undefined): ReturnType<typeof browserAudit.export> {
  const memory = browserAudit.export(browserInvocations.list(), browserInvocations.droppedCount)
  if (persistent === undefined) return memory
  const durable = persistent.list()
  const memoryReceiptIds = new Set(memory.receipts.map(receipt => receipt.traceId))
  const receipts = [
    ...durable.filter(receipt => !memoryReceiptIds.has(receipt.traceId)),
    ...memory.receipts,
  ]
  const memoryEventIds = new Set(memory.events.map(event => event.traceId))
  const durableEvents = durable
    .map(receipt => auditEventFromReceipt(receipt))
    .filter((event): event is AuditEvent => event !== undefined && !memoryEventIds.has(event.traceId))
  return {
    ...memory,
    events: [...durableEvents, ...memory.events],
    receipts,
  }
}

export async function handleAudit(request: IncomingMessage, response: ServerResponse, deps: AuditRouteDeps = {}): Promise<void> {
  const writing = request.method !== 'GET'
  if (!sameOrigin(request, writing) || (writing && !isDirectLoopback(request))) {
    replyJson(response, 403, { ok: false, error: writing ? 'local-request-required' : 'not-same-origin' })
    return
  }
  if (request.method === 'GET') {
    // Durable evidence crosses restarts and therefore has a larger blast radius than the
    // in-memory diagnostic ledger. Remote operators keep the pre-existing memory view; only
    // a direct local caller can read cross-session forensic evidence.
    replyJson(response, 200, { ok: true, audit: mergedAudit(isDirectLoopback(request) ? deps.persistent : undefined) })
    return
  }
  if (request.method === 'DELETE') {
    const durableCleared = deps.persistent?.clear() ?? true
    if (!durableCleared) {
      replyJson(response, 500, { ok: false, error: 'audit-clear-failed' })
      return
    }
    browserAudit.clear()
    browserInvocations.clear()
    replyJson(response, 200, { ok: true, cleared: true })
    return
  }
  if (request.method === 'POST') {
    try {
      const body = await readJsonBody<{ enabled?: unknown }>(request)
      if (typeof body.enabled !== 'boolean') {
        replyJson(response, 400, { ok: false, error: 'enabled must be a boolean' })
        return
      }
      browserAudit.setEnabled(body.enabled)
      replyJson(response, 200, { ok: true, enabled: browserAudit.isEnabled() })
    } catch (error) {
      replyJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  replyJson(response, 405, { ok: false, error: 'method-not-allowed' })
}
