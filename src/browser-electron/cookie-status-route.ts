/**
 * Authenticated metadata-only cookie diagnostics for the web guest sidebar.
 * It never exposes cookie names or values.
 * @module dsh-browser/browser-electron/cookie-status-route
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { URL_PARSE_BASE } from '../../assets/browser-policy.mjs'
import { isDirectLoopback } from './authenticated-route.ts'
import type { GuestCookieJar } from './guest-cookie-jar.ts'
import { peekLocalGuestCookies } from './guest-cookie-store.ts'
import { writeJsonText } from './json-reply.ts'
import { sameOrigin } from './settings-route.ts'
import type { CarrierCookieInspection } from './cookie-inspection.ts'

function reply(response: ServerResponse, status: number, body: unknown): void {
  writeJsonText(response, status, JSON.stringify(body), {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store, private',
    'x-content-type-options': 'nosniff',
  })
}

export async function handleCookieStatusRequest(
  request: IncomingMessage,
  response: ServerResponse,
  cookies: () => GuestCookieJar = () => peekLocalGuestCookies(),
  inspectCarrier?: (origin: string) => Promise<CarrierCookieInspection>,
): Promise<void> {
  if ((request.method ?? 'GET') !== 'GET') {
    response.writeHead(405, { allow: 'GET' })
    response.end()
    return
  }
  if (!sameOrigin(request, false) || !isDirectLoopback(request)) {
    reply(response, 403, { ok: false, error: 'cross-origin request refused' })
    return
  }
  const url = new URL(request.url ?? '/', URL_PARSE_BASE)
  const input = String(url.searchParams.get('origin') ?? '').trim()
  let target: URL
  try {
    target = new URL(input)
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new TypeError('unsupported origin')
    target = new URL('/', target.origin)
  } catch {
    reply(response, 400, { ok: false, error: 'an http(s) origin is required' })
    return
  }
  let jar: GuestCookieJar
  try { jar = cookies() } catch {
    reply(response, 503, { ok: false, error: 'cookie storage unavailable' })
    return
  }
  const status = jar.inspect(target)
  let carrier: CarrierCookieInspection | undefined
  if (inspectCarrier !== undefined) {
    try { carrier = await inspectCarrier(target.origin) }
    catch { carrier = { state: 'carrier-unavailable', detail: 'the active browser carrier could not be inspected' } }
  }
  const comparison = carrier?.coverage === 'browser-context' && carrier.status?.state === 'cookie-none' && status.applicable > 0 ? 'carrier-mismatch' : undefined
  reply(response, 200, {
    ok: true,
    scope: 'sidebar-web-guest',
    origin: target.origin,
    status,
    ...(carrier === undefined ? {} : { carrier: { scope: 'active-browser-carrier', ...carrier } }),
    ...(comparison === undefined ? {} : { comparison }),
  })
}
