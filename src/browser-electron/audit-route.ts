/**
 * Diagnostic export and control for memory-only browser audit events.
 * The route never accepts or returns cookie values, credentials, page bodies, typed text,
 * reference contents, or file contents.
 * @module dsh-browser/browser-electron/audit-route
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { AUDIT_ROUTE } from '../../assets/browser-policy.mjs'
import { browserAudit } from '../browser/audit.ts'
import { browserInvocations } from '../browser/invocation.ts'
import { readJsonBody } from './http-body.ts'
import { replyJson } from './json-reply.ts'
import { isDirectLoopback } from './authenticated-route.ts'
import { sameOrigin } from './settings-route.ts'

export { AUDIT_ROUTE }

/** GET exports diagnostics; POST enables/disables future recording; DELETE clears retained events. */
export async function handleAudit(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const writing = request.method !== 'GET'
  if (!sameOrigin(request, writing) || (writing && !isDirectLoopback(request))) {
    replyJson(response, 403, { ok: false, error: writing ? 'local-request-required' : 'not-same-origin' })
    return
  }
  if (request.method === 'GET') {
    replyJson(response, 200, { ok: true, audit: browserAudit.export(browserInvocations.list(), browserInvocations.droppedCount) })
    return
  }
  if (request.method === 'DELETE') {
    browserAudit.clear()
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
