/**
 * Chrome-side backend of the in-page autofill dropdown, shared by the proxied sidebar
 * guest (postMessage transport) and native sidebar guests (polled CDP binding events).
 * The page only ever receives metadata; plaintext reaches it inside the one-shot fill
 * reply after the user explicitly picks an account, exactly like the toolbar fill.
 */
import { AUTOFILL_PROFILE_ROUTE, CREDENTIALS_ROUTE } from '../../../assets/browser-policy.mjs'
import { rememberSubmittedUsername, recalledUsername } from '../../browser/credential-pairing.ts'
import { publishCredentialCandidate } from './credential-candidates.ts'
import { publishOtpauthOffer } from './otpauth-offers.ts'

export interface AutofillHostContext {
  readonly owner: string
  readonly pageId: string
  /** Chrome-observed page URL; the page's own claims about its URL are never trusted. */
  readonly url: string | undefined
  /** Deliver one reply message into the page (postMessage or Runtime.evaluate). */
  readonly deliver: (message: Record<string, unknown>) => void
  readonly token: string
}

interface CredentialMetaRow {
  readonly id: string
  readonly origin: string
  readonly username: string
  readonly matchKind?: 'exact' | 'related'
  readonly hasTotp?: boolean
}

/**
 * Plugin routes are authenticated with the host session. electron-rs can place the panel and
 * the forwarded loopback route on different loopback pseudo-hosts, where the default same-origin
 * credentials mode would omit that session. Keep the session explicit here; shell Origin/Referer
 * admission in the route is the browser-boundary half of the same fix.
 */
function autofillInit(init: RequestInit): RequestInit {
  return { ...init, credentials: 'include' }
}

const reportedFailures = new Set<string>()

function reportFailure(error: unknown): void {
  const detail = (error instanceof Error ? error.message : String(error)).slice(0, 200)
  if (reportedFailures.has(detail)) return
  if (reportedFailures.size >= 20) reportedFailures.clear()
  reportedFailures.add(detail)
  console.warn('[dsh-browser] autofill request failed:', detail)
}

async function credentialPost(body: Record<string, unknown>, fill = false): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json' }
  if (fill) headers['x-dsh-browser-user-fill'] = '1'
  const response = await fetch(CREDENTIALS_ROUTE, autofillInit({ method: 'POST', headers, body: JSON.stringify(body) }))
  const data = await response.json().catch(() => ({})) as Record<string, unknown>
  if (!response.ok || data.ok !== true) throw new Error(typeof data.error === 'string' ? data.error : 'credential request failed')
  return data
}


const PROFILE_KINDS = new Set(['email', 'tel', 'name', 'username'])

interface ProfileEntryRow {
  readonly id: string
  readonly value: string
}

async function listProfile(kind: string): Promise<readonly ProfileEntryRow[]> {
  const response = await fetch(`${AUTOFILL_PROFILE_ROUTE}?kind=${encodeURIComponent(kind)}`, autofillInit({ headers: { accept: 'application/json' } }))
  const data = await response.json().catch(() => ({})) as { ok?: boolean; entries?: unknown }
  if (!response.ok || data.ok !== true || !Array.isArray(data.entries)) return []
  return data.entries.flatMap((value): ProfileEntryRow[] => {
    if (typeof value !== 'object' || value === null) return []
    const row = value as { id?: unknown; value?: unknown }
    return typeof row.id === 'string' && typeof row.value === 'string' ? [{ id: row.id, value: row.value }] : []
  })
}

async function profileWrite(method: 'POST' | 'DELETE', body?: Record<string, unknown>, query = ''): Promise<void> {
  const response = await fetch(`${AUTOFILL_PROFILE_ROUTE}${query}`, autofillInit({
    method,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
  if (!response.ok) throw new Error('autofill profile request failed')
}

async function listRelated(origin: string): Promise<readonly CredentialMetaRow[]> {
  const response = await fetch(`${CREDENTIALS_ROUTE}?origin=${encodeURIComponent(origin)}&related=1`, autofillInit({ headers: { accept: 'application/json' } }))
  const data = await response.json().catch(() => ({})) as { ok?: boolean; credentials?: CredentialMetaRow[] }
  if (!response.ok || data.ok !== true || !Array.isArray(data.credentials)) return []
  return data.credentials
}

function pageOrigin(ctx: AutofillHostContext): string | undefined {
  if (ctx.url === undefined) return undefined
  try {
    const origin = new URL(ctx.url).origin
    return /^https?:\/\//.test(ctx.url) ? origin : undefined
  } catch { return undefined }
}

function reply(ctx: AutofillHostContext, message: Record<string, unknown>): void {
  ctx.deliver({ ...message, token: ctx.token })
}

/** Handle one validated autofill message coming out of a guest page. */
export async function handleAutofillMessage(ctx: AutofillHostContext, data: Record<string, unknown>): Promise<void> {
  if (data.token !== ctx.token) return
  const origin = pageOrigin(ctx)
  const kind = typeof data.kind === 'string' ? data.kind : ''
  const requestId = Number.isSafeInteger(data.requestId) ? Number(data.requestId) : 0
  try {
    if (kind === 'query' && data.context === 'login') {
      if (origin === undefined) return
      const rows = await listRelated(origin)
      reply(ctx, {
        kind: 'accounts',
        requestId,
        accounts: rows.map(row => ({ id: row.id, username: row.username, origin: row.origin, matchKind: row.matchKind === 'related' ? 'related' : 'exact' })),
      })
      return
    }
    if (kind === 'query' && data.context === 'profile' && typeof data.profileKind === 'string' && PROFILE_KINDS.has(data.profileKind)) {
      const rows = await listProfile(data.profileKind)
      reply(ctx, {
        kind: 'profile',
        requestId,
        entries: rows.map(row => ({ id: row.id, value: row.value })),
      })
      return
    }
    if (kind === 'profile-record' && Array.isArray(data.entries)) {
      const entries = data.entries.slice(0, 20).filter(entry => typeof entry === 'object' && entry !== null)
      if (entries.length > 0) await profileWrite('POST', { entries })
      return
    }
    if (kind === 'profile-delete' && typeof data.id === 'string' && data.id !== '') {
      await profileWrite('DELETE', undefined, `?id=${encodeURIComponent(data.id)}`)
      return
    }
    if (kind === 'query' && data.context === 'otp') {
      if (origin === undefined) return
      const rows = await listRelated(origin)
      // A live second factor never crosses into a sibling site: exact origin only.
      const exact = rows.find(row => row.hasTotp === true && row.matchKind !== 'related')
      if (exact === undefined) {
        reply(ctx, { kind: 'totp', requestId, code: '' })
        return
      }
      try {
        const data = await credentialPost({ action: 'totp', id: exact.id })
        const totp = data.totp as { code?: string; remainingSeconds?: number; period?: number } | undefined
        reply(ctx, {
          kind: 'totp',
          requestId,
          code: typeof totp?.code === 'string' ? totp.code : '',
          remaining: Number(totp?.remainingSeconds) || 0,
          period: Number(totp?.period) || 30,
          username: exact.username,
        })
      } catch {
        reply(ctx, { kind: 'totp', requestId, code: '' })
      }
      return
    }
    if (kind === 'fill' && typeof data.id === 'string') {
      if (origin === undefined || data.userGesture !== true) return
      const prepare = await credentialPost({ action: 'prepare-use' })
      const token = typeof prepare.token === 'string' ? prepare.token : ''
      if (token === '') return
      const used = await credentialPost({ action: 'use', id: data.id, origin, token }, true)
      const credential = used.credential as { username?: string; password?: string } | undefined
      if (typeof credential?.username === 'string' && typeof credential?.password === 'string') {
        reply(ctx, { kind: 'fill', requestId, username: credential.username, password: credential.password, origin })
        credential.password = ''
      }
      return
    }
    if (kind === 'strong-password') {
      const generated = await credentialPost({ action: 'generate-password' })
      if (typeof generated.password === 'string' && generated.password !== '') {
        reply(ctx, { kind: 'strong-password', requestId, password: generated.password })
      }
      return
    }
    if (kind === 'otpauth' && typeof data.uri === 'string' && data.uri.length < 2048) {
      if (origin === undefined) return
      publishOtpauthOffer({ owner: ctx.owner, pageId: ctx.pageId, origin, uri: data.uri })
      return
    }
    if (kind === 'capture' && typeof data.username === 'string' && typeof data.password === 'string') {
      if (origin === undefined || ctx.url === undefined) return
      publishCredentialCandidate({ owner: ctx.owner, pageId: ctx.pageId, url: ctx.url, username: data.username.trim(), password: data.password })
      return
    }
    if (kind === 'capture-username' && typeof data.username === 'string') {
      if (origin === undefined || ctx.url === undefined) return
      rememberSubmittedUsername(ctx.owner, origin, data.username)
      return
    }
    if (kind === 'capture-password' && typeof data.password === 'string' && data.password !== '' && data.password.length <= 1024) {
      if (origin === undefined || ctx.url === undefined) return
      const username = recalledUsername(ctx.owner, origin)
      if (username === undefined) return
      publishCredentialCandidate({ owner: ctx.owner, pageId: ctx.pageId, url: ctx.url, username, password: data.password })
      return
    }
  } catch (error) {
    // Autofill is best-effort; a vault hiccup must never break the page. Keep one
    // sanitized diagnostic per failure shape, though: the previous empty catch made
    // authenticated-shell regressions indistinguishable from a missing page event.
    reportFailure(error)
  }
}
