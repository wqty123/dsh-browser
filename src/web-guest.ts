/** Register only the CSP-sandboxed opaque-origin guest endpoint. */
import type { Context } from '@deepseek-ai/cordis'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { overlayScript } from './browser-reference/entry.ts'
import { GUEST_ACCESS_GLOBAL, GUEST_ACCESS_PARAM, GUEST_ACCESS_ROUTE, GUEST_ACCESS_REVOKE_ROUTE, GUEST_DOCUMENT_ROUTE } from '../assets/browser-policy.mjs'
import { GUEST_ROUTE, guestDocumentUrl, handleGuest } from './host/guest-route.ts'
import { authenticatedRoute, type BrowserConnection, type BrowserHttpHandler, type BrowserHttpPeer } from './host/authenticated-route.ts'
import { readJsonBody } from './host/http-body.ts'
import { replyJson } from './host/json-reply.ts'

/**
 * Live capabilities minted into app documents. They are renewed only through the authenticated
 * app-document route below; guest traffic itself never extends them, so a capability a browsed
 * page captured cannot keep itself alive after the owning document goes away.
 */
const guestAccessTokens = new Map<string, GuestAccessRecord>()
const guestAccessRevocations = new Map<string, string>()
const revokedGuestAccessKeys = new Map<string, ReturnType<typeof setTimeout>>()
export const MAX_GUEST_ACCESS_TOKENS = 4096
export const GUEST_ACCESS_IDLE_TIMEOUT_MS = 5 * 60_000

interface GuestInjectionPeer {
  readonly signal?: AbortSignal
}

interface GuestAccessRecord {
  readonly peer: GuestInjectionPeer | undefined
  abort?: () => void
  readonly revocation: string
  expiresAt: number
  expired: boolean
  timer: ReturnType<typeof setTimeout> | undefined
}

interface GuestAccessGrant {
  readonly token: string
  readonly expiresAt: number
  readonly revocation: string
}

function revokeGuestAccessToken(token: string): void {
  const record = guestAccessTokens.get(token)
  if (record === undefined) return
  guestAccessTokens.delete(token)
  if (guestAccessRevocations.get(record.revocation) === token) guestAccessRevocations.delete(record.revocation)
  if (record.timer !== undefined) clearTimeout(record.timer)
  if (record.abort !== undefined) record.peer?.signal?.removeEventListener('abort', record.abort)
}

function rememberRevokedGuestAccessKey(revocation: string): void {
  const existing = revokedGuestAccessKeys.get(revocation)
  if (existing !== undefined) clearTimeout(existing)
  const timer = setTimeout(() => { revokedGuestAccessKeys.delete(revocation) }, GUEST_ACCESS_IDLE_TIMEOUT_MS)
  ;(timer as { unref?: () => void }).unref?.()
  revokedGuestAccessKeys.set(revocation, timer)
  if (revokedGuestAccessKeys.size > MAX_GUEST_ACCESS_TOKENS) {
    const oldest = revokedGuestAccessKeys.keys().next().value
    if (oldest !== undefined) {
      clearTimeout(revokedGuestAccessKeys.get(oldest))
      revokedGuestAccessKeys.delete(oldest)
    }
  }
}

function expireGuestAccessToken(token: string): void {
  const record = guestAccessTokens.get(token)
  if (record === undefined) return
  if (record.timer !== undefined) clearTimeout(record.timer)
  record.timer = undefined
  record.expired = true
}

function scheduleGuestAccessExpiry(token: string, record: GuestAccessRecord): void {
  if (record.timer !== undefined) clearTimeout(record.timer)
  record.expired = false
  record.expiresAt = Date.now() + GUEST_ACCESS_IDLE_TIMEOUT_MS
  record.timer = setTimeout(() => { expireGuestAccessToken(token) }, GUEST_ACCESS_IDLE_TIMEOUT_MS)
  ;(record.timer as { unref?: () => void }).unref?.()
}

function issueGuestAccessToken(peer: GuestInjectionPeer | undefined, revocation = randomBytes(18).toString('base64url')): GuestAccessGrant {
  const token = randomBytes(24).toString('base64url')
  const signal = peer?.signal
  const record: GuestAccessRecord = { peer, revocation, expiresAt: 0, expired: false, timer: undefined }
  const previous = guestAccessRevocations.get(revocation)
  if (previous !== undefined) revokeGuestAccessToken(previous)
  if (signal !== undefined) {
    const abort = (): void => { revokeGuestAccessToken(token) }
    record.abort = abort
    signal.addEventListener('abort', abort, { once: true })
  }
  guestAccessTokens.set(token, record)
  guestAccessRevocations.set(revocation, token)
  scheduleGuestAccessExpiry(token, record)
  if (guestAccessTokens.size > MAX_GUEST_ACCESS_TOKENS) {
    const oldest = guestAccessTokens.keys().next().value
    if (oldest !== undefined) revokeGuestAccessToken(oldest)
  }
  return { token, expiresAt: record.expiresAt, revocation: record.revocation }
}

function sameGuestPeer(record: GuestAccessRecord, peer: BrowserHttpPeer | undefined): boolean {
  return record.peer === undefined || peer === undefined || record.peer === peer
}

function livePeer(peer: GuestInjectionPeer | undefined): boolean {
  return peer?.signal?.aborted !== true
}

function renewGuestAccessToken(token: unknown, peer: BrowserHttpPeer | undefined, revocation: unknown): GuestAccessGrant | undefined {
  if (!livePeer(peer) || typeof revocation !== 'string' || revocation === '' || revokedGuestAccessKeys.has(revocation)) return undefined
  const record = typeof token === 'string' ? guestAccessTokens.get(token) : undefined
  if (record !== undefined) {
    if (!sameGuestPeer(record, peer) || !revocationMatches(record, revocation)) return undefined
    if (!record.expired) {
      scheduleGuestAccessExpiry(token as string, record)
      return { token: token as string, expiresAt: record.expiresAt, revocation: record.revocation }
    }
  }
  return issueGuestAccessToken(peer, revocation)
}

function revocationMatches(record: GuestAccessRecord, revocation: unknown): boolean {
  if (typeof revocation !== 'string') return false
  const actual = Buffer.from(record.revocation, 'utf8')
  const presented = Buffer.from(revocation, 'utf8')
  return actual.byteLength === presented.byteLength && timingSafeEqual(actual, presented)
}

function revokeOwnedGuestAccessToken(token: unknown, peer: BrowserHttpPeer | undefined, revocation: unknown): void {
  if (typeof token !== 'string' || typeof revocation !== 'string' || revocation === '') return
  let currentToken = token
  let record = guestAccessTokens.get(currentToken)
  if (record === undefined) {
    const rotated = guestAccessRevocations.get(revocation)
    if (rotated !== undefined) {
      currentToken = rotated
      record = guestAccessTokens.get(currentToken)
    }
  }
  if (record !== undefined && sameGuestPeer(record, peer) && revocationMatches(record, revocation)) {
    revokeGuestAccessToken(currentToken)
    rememberRevokedGuestAccessKey(revocation)
  }
}

function guestAccessToken(request: IncomingMessage): string | undefined {
  const query = request.url?.split('?')[1]
  if (query === undefined) return undefined
  const token = new URLSearchParams(query).get(GUEST_ACCESS_PARAM) ?? undefined
  const record = token === undefined ? undefined : guestAccessTokens.get(token)
  return record !== undefined && !record.expired ? token : undefined
}

function isGuestRequest(request: IncomingMessage): boolean {
  return request.url?.split('?')[0] === GUEST_ROUTE
}

/**
 * Floating-bar installation script; links and forms are handled uniformly by the guest runtime.
 * @returns the `<script>` injected at the end of every proxied HTML document.
 */
function overlayTag(): string {
  const source = overlayScript().replace(/<\/script/giu, '<\\/script')
  return `<script data-dsh-ref-overlay-inline="1">(function(){\n${source}\n})()</script>`
}

interface WebGuestHost {
  readonly webServer: { register(route: { kind: string; path: string; auth?: 'anonymous' | 'required' | 'deny'; handler: BrowserHttpHandler }, label?: string): () => void }
  effect(callback: () => (() => void) | void, label?: string): void
  on?(name: string, listener: (...args: never[]) => unknown): (() => void) | boolean
}

/**
 * Admit the opaque guest only when it carries a capability minted into the owning app document.
 *
 * DSH 0.2.3 evaluates its DNS-rebinding/fetch-metadata fence before every route, including
 * anonymous ones. `webserver/request` is the host-supported pre-dispatch hook. This listener is
 * deliberately narrow: it owns only the exact guest-proxy path and only after the random
 * app-document capability validates. Missing or invalid capabilities fall through to the
 * unchanged Host pipeline, so this does not weaken admission for any other route or request class.
 */
function registerGuestAdmission(host: WebGuestHost): () => void {
  if (typeof host.on !== 'function') return () => {}
  const offInject = host.on('webserver/index-inject', ((table: unknown[], peer: GuestInjectionPeer) => {
    table.push({ kind: 'global', name: GUEST_ACCESS_GLOBAL, value: issueGuestAccessToken(peer) })
  }) as never)
  const offRequest = host.on('webserver/request', (async (request: IncomingMessage, response: ServerResponse, next: () => Promise<void>) => {
    if (!isGuestRequest(request) || guestAccessToken(request) === undefined) return await next()
    await handleGuest(request, response, overlayTag(), '')
  }) as never)
  return () => {
    if (typeof offInject === 'function') offInject()
    if (typeof offRequest === 'function') offRequest()
  }
}

/** Bind the host's browser-session authentication to the renewal route on older hosts too. */
function authenticated(ctx: Context, handler: BrowserHttpHandler): BrowserHttpHandler {
  return authenticatedRoute(() => {
    const surface = ctx as unknown as { get(name: string): BrowserConnection | undefined }
    return surface.get('connection')
  }, handler)
}

/**
 * Renew a guest capability from the trusted same-origin app document.
 * Renewal is deliberately separate from guest admission: a browsed page can know its current
 * bearer capability, but only the authenticated owner document can keep it alive.
 */
async function handleGuestAccess(request: IncomingMessage, response: ServerResponse, peer?: BrowserHttpPeer): Promise<void> {
  if ((request.method ?? 'GET').toUpperCase() !== 'POST') {
    replyJson(response, 405, { error: 'method-not-allowed' })
    return
  }
  let body: Record<string, unknown>
  try {
    body = await readJsonBody<Record<string, unknown>>(request, 4096)
  } catch {
    replyJson(response, 400, { error: 'invalid-json' })
    return
  }
  const grant = renewGuestAccessToken(body.token, peer, body.revocation)
  if (grant === undefined) replyJson(response, 401, { error: 'unauthorized' })
  else replyJson(response, 200, grant)
}

/**
 * Drop a bearer capability with its stable document control key. The key stays in the trusted app
 * document instead of propagating into guest URLs, so a browsed page cannot use what it sees in
 * its own links to revoke or renew the capability. The alpha.3 Host fence also rejects cross-site calls.
 */
async function handleGuestAccessRevocation(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if ((request.method ?? 'GET').toUpperCase() !== 'POST') {
    replyJson(response, 405, { error: 'method-not-allowed' })
    return
  }
  try {
    const body = await readJsonBody<Record<string, unknown>>(request, 4096)
    revokeOwnedGuestAccessToken(body.token, undefined, body.revocation)
    replyJson(response, 200, { ok: true })
  } catch {
    replyJson(response, 400, { error: 'invalid-json' })
  }
}

/**
 * Chrome-side lookup of the upstream URL the proxy truly served for one document id. Only the
 * authenticated app document may ask: the answer keys credential autofill and capture decisions,
 * and a browsed page must never influence it.
 */
async function handleGuestDocument(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if ((request.method ?? 'GET').toUpperCase() !== 'GET') {
    replyJson(response, 405, { error: 'method-not-allowed' })
    return
  }
  const id = new URL(request.url ?? '/', 'http://localhost').searchParams.get('id') ?? ''
  const url = guestDocumentUrl(id)
  if (url === undefined) replyJson(response, 404, { error: 'unknown-document' })
  else replyJson(response, 200, { url })
}

/**
 * Registers guest proxy routes on the host (requires `webServer`; environments without it skip quietly).
 * @param ctx - plugin context.
 */
export function registerWebGuest(ctx: Context): void {
  const inject = (ctx as unknown as {
    inject?: (names: readonly string[], callback: (host: WebGuestHost) => void) => void
  }).inject
  if (typeof inject !== 'function') return
  inject(['webServer'], (host) => {
    host.effect(() => {
      const admission = registerGuestAdmission(host)
      const unregisterRevocation = host.webServer.register({
        kind: 'exact',
        path: GUEST_ACCESS_REVOKE_ROUTE,
        auth: 'anonymous',
        handler: (request, response) => handleGuestAccessRevocation(request, response),
      }, 'dsh-builtin-browser: web guest access revocation')
      const unregisterDocument = host.webServer.register({
        kind: 'exact',
        path: GUEST_DOCUMENT_ROUTE,
        auth: 'required',
        handler: authenticated(ctx, (request, response) => handleGuestDocument(request as IncomingMessage, response as ServerResponse)),
      }, 'dsh-builtin-browser: web guest document lookup')
      const unregisterAccess = host.webServer.register({
        kind: 'exact',
        path: GUEST_ACCESS_ROUTE,
        auth: 'required',
        handler: authenticated(ctx, (request, response, peer) => handleGuestAccess(request as IncomingMessage, response as ServerResponse, peer)),
      }, 'dsh-builtin-browser: web guest access renewal')
      const unregister = host.webServer.register({
        kind: 'exact',
        path: GUEST_ROUTE,
        auth: 'anonymous',
        handler: (request, response) => handleGuest(request as never, response as never, overlayTag(), ''),
      }, 'dsh-builtin-browser: web guest proxy (root row)')
      return () => { admission(); unregisterRevocation(); unregisterAccess(); unregisterDocument(); unregister() }
    }, 'dsh-builtin-browser: web guest proxy')
  })
}
