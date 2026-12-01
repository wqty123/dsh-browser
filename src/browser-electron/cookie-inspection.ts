import { isIP } from 'node:net'
import type { GuestCookieStatus } from './guest-cookie-jar.ts'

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
  let applicable = 0, matching = 0, expired = 0, session = 0, persistent = 0, secure = 0, nearestExpiry: number | undefined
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
    if ((isSecure && target.protocol !== 'https:') || !pathMatches(target.pathname, path)) continue
    matching++
  }
  const state = applicable > 0 ? 'cookie-present' : expired > 0 ? 'cookie-expired' : 'cookie-none'
  return { state, applicable, matching, expired, session, persistent, secure, ...(nearestExpiry === undefined ? {} : { nearestExpiry }) }
}

export function classifyCarrierCookies(status: GuestCookieStatus): CarrierCookieInspection {
  if (status.state === 'cookie-present' && status.matching === 0) return { state: 'cookie-not-applicable', status }
  return { state: status.state, status }
}
