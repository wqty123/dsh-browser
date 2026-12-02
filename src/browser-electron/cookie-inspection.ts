import { isIP } from 'node:net'
import type { GuestCookieStatus } from '../host/guest-cookie-jar.ts'

export interface CarrierCookieInspection {
  readonly coverage?: 'browser-context' | 'page-url'
  readonly state: GuestCookieStatus['state'] | 'cookie-not-applicable' | 'carrier-session-required' | 'carrier-unavailable'
  readonly detail?: string
  readonly status?: GuestCookieStatus
}

interface CookieMetadata {
  readonly domain?: unknown
  readonly path?: unknown
  readonly secure?: unknown
  readonly expires?: unknown
  readonly expirationDate?: unknown
  readonly sameSite?: unknown
}

function domainMatches(host: string, domain: string): boolean {
  return host === domain || (isIP(host.replace(/^\[|\]$/gu, '')) === 0 && host.endsWith('.' + domain))
}

function pathMatches(pathname: string, path: string): boolean {
  return pathname === path || (pathname.startsWith(path) && (path.endsWith('/') || pathname[path.length] === '/'))
}

function expiresAt(cookie: CookieMetadata): number | undefined {
  const value = typeof cookie.expirationDate === 'number' ? cookie.expirationDate
    : typeof cookie.expires === 'number' ? cookie.expires
      : undefined
  if (value === undefined || value <= 0 || !Number.isFinite(value)) return undefined
  return value > 10_000_000_000 ? value : value * 1000
}

/** Count cookie metadata only; callers must never expose names or values. */
export function inspectCookieMetadata(cookies: readonly unknown[], target: URL): GuestCookieStatus {
  const now = Date.now()
  let applicable = 0, matching = 0, expired = 0, session = 0, persistent = 0, secure = 0, secureBlocked = 0, pathBlocked = 0, sameSiteStrict = 0, sameSiteLax = 0, nearestExpiry: number | undefined
  for (const entry of cookies) {
    if (entry === null || typeof entry !== 'object') continue
    const cookie = entry as CookieMetadata
    if (typeof cookie.domain !== 'string' || cookie.domain === '') continue
    const hostOnly = !cookie.domain.startsWith('.')
    const domain = cookie.domain.replace(/^\./u, '').toLowerCase()
    const host = target.hostname.toLowerCase()
    const inScope = hostOnly ? host === domain : domainMatches(host, domain)
    if (!inScope) continue
    const expiry = expiresAt(cookie)
    if (expiry !== undefined && expiry <= now) { expired++; continue }
    applicable++
    if (expiry === undefined) session++
    else {
      persistent++
      if (nearestExpiry === undefined || expiry < nearestExpiry) nearestExpiry = expiry
    }
    const isSecure = cookie.secure === true
    if (isSecure) secure++
    const path = typeof cookie.path === 'string' && cookie.path.startsWith('/') ? cookie.path : '/'
    const secureMiss = isSecure && target.protocol !== 'https:'
    const pathMiss = !pathMatches(target.pathname, path)
    if (secureMiss) secureBlocked++
    if (pathMiss) pathBlocked++
    if (secureMiss || pathMiss) continue
    const sameSite = typeof cookie.sameSite === 'string' ? cookie.sameSite.toLowerCase() : ''
    if (sameSite === 'strict') sameSiteStrict++
    else if (sameSite === 'lax') sameSiteLax++
    matching++
  }
  const state = applicable > 0 ? 'cookie-present' : expired > 0 ? 'cookie-expired' : 'cookie-none'
  return { state, applicable, matching, expired, session, persistent, secure, secureBlocked, pathBlocked, sameSiteStrict, sameSiteLax, ...(nearestExpiry === undefined ? {} : { nearestExpiry }) }
}

export function classifyCarrierCookies(status: GuestCookieStatus): CarrierCookieInspection {
  if (status.state === 'cookie-present' && status.matching === 0) return { state: 'cookie-not-applicable', status }
  return { state: status.state, status }
}

export type CookieSigninAssessmentState =
  | 'cookies-sendable'
  | 'cookies-not-sendable'
  | 'cookies-expired'
  | 'no-local-cookies'
  | 'guest-missing-carrier-has-cookies'
  | 'carrier-mismatch'
  | 'diagnosis-unavailable'

export interface CookieSigninAssessment {
  readonly state: CookieSigninAssessmentState
  readonly confidence: 'metadata-only' | 'not-provable'
  readonly limitation: 'server-session-validity-not-provable' | 'carrier-scope-limited' | 'carrier-unavailable'
  readonly detail?: 'secure-blocked' | 'path-blocked' | 'secure-and-path-blocked' | 'samesite-dependent'
}

/** Truthful sign-in assessment from cookie metadata; it never claims server-side session validity. */
export function assessCookieSignIn(guest: GuestCookieStatus, carrier?: CarrierCookieInspection): CookieSigninAssessment {
  if (carrier?.coverage === 'browser-context' && carrier.status?.state === 'cookie-none' && guest.applicable > 0) {
    return { state: 'carrier-mismatch', confidence: 'metadata-only', limitation: 'server-session-validity-not-provable' }
  }
  if (guest.matching > 0) {
    return {
      state: 'cookies-sendable', confidence: 'metadata-only', limitation: 'server-session-validity-not-provable',
      ...(guest.sameSiteStrict > 0 || guest.sameSiteLax > 0 ? { detail: 'samesite-dependent' as const } : {}),
    }
  }
  if (guest.applicable > 0) {
    const detail = guest.secureBlocked > 0 && guest.pathBlocked > 0 ? 'secure-and-path-blocked'
      : guest.secureBlocked > 0 ? 'secure-blocked'
        : guest.pathBlocked > 0 ? 'path-blocked'
          : undefined
    return { state: 'cookies-not-sendable', confidence: 'metadata-only', limitation: 'server-session-validity-not-provable', ...(detail === undefined ? {} : { detail }) }
  }
  if (guest.expired > 0) return { state: 'cookies-expired', confidence: 'metadata-only', limitation: 'server-session-validity-not-provable' }
  if (carrier?.status !== undefined && carrier.status.matching > 0) {
    return { state: 'guest-missing-carrier-has-cookies', confidence: 'metadata-only', limitation: 'server-session-validity-not-provable' }
  }
  if (carrier?.state === 'carrier-unavailable' || carrier?.state === 'carrier-session-required') {
    return { state: 'diagnosis-unavailable', confidence: 'not-provable', limitation: 'carrier-unavailable' }
  }
  return { state: 'no-local-cookies', confidence: 'not-provable', limitation: carrier?.coverage === 'page-url' ? 'carrier-scope-limited' : 'server-session-validity-not-provable' }
}
