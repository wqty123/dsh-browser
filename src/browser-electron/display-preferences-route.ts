/**
 * Authentication-gated per-origin display preference document for the sidebar client.
 *
 * The renderer reads this once at start-up and writes each user change back here, so the
 * desktop native host and the standalone window can later consume the same per-origin record.
 * The route only edits display preferences: it cannot change carrier selection, actions or
 * credentials, and it never returns navigation history or page content.
 * @module dsh-browser/browser-electron/display-preferences-route
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readTextBody } from '../host/http-body.ts'
import { replyJson } from '../host/json-reply.ts'
import { sameOrigin } from '../host/origin-admission.ts'
import type { DisplayPreferencesStore } from '../host/display-preferences-store.ts'

/**
 * Serve `GET` (full preference map) and `PUT`/`POST` (one origin patch or a migration batch).
 * @param request - the incoming request.
 * @param response - the response to write.
 * @param store - the host-side display preference store.
 */
export async function handleDisplayPreferencesRequest(
  request: IncomingMessage,
  response: ServerResponse,
  store: DisplayPreferencesStore,
): Promise<void> {
  const method = request.method ?? 'GET'
  // Writes are browser-shaped only; a cross-site page must not move another origin's zoom or UA.
  if (!sameOrigin(request, method !== 'GET')) {
    replyJson(response, 403, { ok: false, error: 'cross-origin request refused' })
    return
  }
  if (method === 'GET') {
    replyJson(response, 200, { ok: true, preferences: store.list() })
    return
  }
  if (method !== 'PUT' && method !== 'POST') {
    response.writeHead(405, { allow: 'GET, PUT' })
    response.end()
    return
  }
  try {
    const text = await readTextBody(request)
    const body: unknown = text.trim() === '' ? {} : JSON.parse(text)
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new TypeError('an object body is required')
    const record = body as { origin?: unknown; patch?: unknown; preferences?: unknown }
    if (record.preferences !== undefined) {
      if (record.origin !== undefined || record.patch !== undefined) throw new TypeError('preferences cannot be combined with origin or patch')
      store.merge(record.preferences)
    } else if (typeof record.origin === 'string' && record.patch !== undefined) {
      if (record.patch === null || typeof record.patch !== 'object' || Array.isArray(record.patch)) throw new TypeError('patch must be an object')
      store.patch(record.origin, record.patch as Record<string, unknown>)
    } else {
      throw new TypeError('either { origin, patch } or { preferences } is required')
    }
    replyJson(response, 200, { ok: true, preferences: store.list() })
  } catch (error) {
    if (error instanceof TypeError || error instanceof SyntaxError) {
      replyJson(response, 400, { ok: false, error: `invalid display preferences: ${String(error.message ?? error)}` })
      return
    }
    replyJson(response, 500, { ok: false, error: 'display preferences could not be stored' })
  }
}
