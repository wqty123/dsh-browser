/**
 * Authenticated loopback boundary for the non-sensitive autofill profile.
 * The route intentionally shares no implementation or storage with the credential vault.
 * @module dsh-browser/browser-electron/autofill-profile-route
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { URL_PARSE_BASE } from '../../assets/browser-policy.mjs'
import { isDirectLoopback } from '../host/authenticated-route.ts'
import { readJsonBody } from '../host/http-body.ts'
import { writeJsonText } from '../host/json-reply.ts'
import { sameOrigin } from '../host/origin-admission.ts'
import { chromeReferer } from './chrome-referer.ts'
import {
  AUTOFILL_PROFILE_KINDS,
  candidateAllowed,
  isAutofillProfileKind,
  openAutofillProfile,
  type AutofillProfileCandidate,
  type AutofillProfileKind,
  type AutofillProfileStore,
} from '../host/autofill-profile.ts'

function reply(response: ServerResponse, status: number, body: unknown): void {
  writeJsonText(response, status, JSON.stringify(body), {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store, private',
    'x-content-type-options': 'nosniff',
  })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface RecordBody extends Partial<AutofillProfileCandidate> {
  readonly entries?: unknown
}

interface DeleteBody {
  readonly id?: string
  readonly kind?: string
  readonly all?: boolean
}

function candidatesOf(body: RecordBody): AutofillProfileCandidate[] {
  const source = Array.isArray(body.entries) ? body.entries : [body]
  return source.flatMap((value): AutofillProfileCandidate[] => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return []
    const row = value as Record<string, unknown>
    if (typeof row.kind !== 'string' || typeof row.value !== 'string') return []
    return [{
      kind: row.kind,
      value: row.value,
      ...typeof row.inputType === 'string' ? { inputType: row.inputType } : {},
      ...typeof row.autocomplete === 'string' ? { autocomplete: row.autocomplete } : {},
      ...row.otp === true ? { otp: true } : {},
      ...row.payment === true ? { payment: true } : {},
      ...row.sensitiveForm === true ? { sensitiveForm: true } : {},
    }]
  })
}

function deleteSpec(request: IncomingMessage, body: DeleteBody): { readonly id?: string; readonly kind?: AutofillProfileKind; readonly all: boolean } {
  const url = new URL(request.url ?? '/', URL_PARSE_BASE)
  const id = body.id ?? url.searchParams.get('id') ?? undefined
  const rawKind = body.kind ?? url.searchParams.get('kind') ?? undefined
  const kind = isAutofillProfileKind(rawKind) ? rawKind : undefined
  const all = body.all === true || url.searchParams.get('all') === '1' || url.searchParams.get('all') === 'true'
  return { ...(id === undefined ? {} : { id }), ...(kind === undefined ? {} : { kind }), all }
}

/** Handle GET/POST/DELETE for the local non-sensitive profile. */
export async function handleAutofillProfileRequest(
  request: IncomingMessage,
  response: ServerResponse,
  openProfile: () => AutofillProfileStore = () => openAutofillProfile(),
): Promise<void> {
  const method = request.method ?? 'GET'
  if (!sameOrigin(request, method !== 'GET') || !isDirectLoopback(request) || !chromeReferer(request)) {
    reply(response, 403, { ok: false, error: 'cross-origin request refused' })
    return
  }
  try {
    const profile = openProfile()
    if (method === 'GET') {
      const url = new URL(request.url ?? '/', URL_PARSE_BASE)
      const rawKind = url.searchParams.get('kind')
      const prefix = url.searchParams.get('prefix') ?? undefined
      const limit = Number.isSafeInteger(Number(url.searchParams.get('limit'))) && url.searchParams.has('limit')
        ? Math.max(1, Math.min(20, Number(url.searchParams.get('limit'))))
        : 20
      if (rawKind !== null && rawKind !== '') {
        if (!isAutofillProfileKind(rawKind)) {
          reply(response, 400, { ok: false, error: 'unsupported autofill profile field kind' })
          return
        }
        reply(response, 200, { ok: true, entries: profile.list(rawKind, { ...(prefix === undefined ? {} : { prefix }), limit }) })
        return
      }
      const entries = Object.fromEntries(AUTOFILL_PROFILE_KINDS.map(kind => [kind, profile.list(kind, { limit })]))
      reply(response, 200, { ok: true, entries })
      return
    }
    if (method === 'POST') {
      const body = await readJsonBody<RecordBody>(request, 16 * 1024)
      const recorded = []
      let skipped = 0
      for (const candidate of candidatesOf(body).slice(0, 100)) {
        if (!candidateAllowed(candidate)) {
          skipped += 1
          continue
        }
        try {
          recorded.push(profile.record(candidate.kind as AutofillProfileKind, candidate.value))
        } catch {
          skipped += 1
        }
      }
      reply(response, 200, { ok: true, recorded: recorded.length, skipped, entries: recorded })
      return
    }
    if (method === 'DELETE') {
      const body = await readJsonBody<DeleteBody>(request, 4 * 1024)
      const spec = deleteSpec(request, body)
      if (spec.id !== undefined) {
        reply(response, 200, { ok: true, removed: profile.remove(spec.id) ? 1 : 0 })
        return
      }
      if (spec.all || spec.kind !== undefined) {
        reply(response, 200, { ok: true, removed: spec.all ? profile.clear() : profile.clear(spec.kind) })
        return
      }
      reply(response, 400, { ok: false, error: 'delete requires an id, kind, or all=1' })
      return
    }
    response.writeHead(405, { allow: 'GET, POST, DELETE' })
    response.end()
  } catch (error) {
    reply(response, 400, { ok: false, error: errorMessage(error) })
  }
}
