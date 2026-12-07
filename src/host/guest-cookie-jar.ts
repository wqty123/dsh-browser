import { getDomain } from 'tldts'
import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'

/** Guest cookies scoped by host/domain, path, expiry and Secure, separate from host cookies. */
export interface StoredCookie {
  readonly origin: string
  readonly domain?: string
  readonly hostOnly?: boolean
  readonly name: string
  readonly value: string
  readonly path: string
  readonly secure: boolean
  readonly httpOnly?: boolean
  readonly sameSite?: 'strict' | 'lax' | 'none'
  readonly expiresAt?: number
}

type ScopedCookie = StoredCookie & { readonly domain: string; readonly hostOnly: boolean }

function domainMatches(host: string, domain: string): boolean {
  return host === domain || (isIP(host.replace(/^\[|\]$/gu, '')) === 0 && host.endsWith('.' + domain))
}

function canonicalDomain(value: string): string | undefined {
  if (value === '' || value.endsWith('.') || /[\s/\\:?#@\[\]%]/u.test(value)) return undefined
  return domainToASCII(value).toLowerCase() || undefined
}

function trimCookieWhitespace(value: string): string {
  return value.replace(/^[ \t]+|[ \t]+$/gu, '')
}

function validCookiePair(name: string, value: string): boolean {
  return name.length + value.length > 0 && name.length + value.length <= 4096
    && !/[^\x20-\xff]|[\x7f;=]/u.test(name)
    && !/[^\x20-\xff]|[\x7f;]/u.test(value)
}

export function normalizeStoredCookie(input: unknown): ScopedCookie | undefined {
  if (input === null || typeof input !== 'object') return undefined
  const c = input as Record<string, unknown>
  if (typeof c.origin !== 'string' || typeof c.name !== 'string' || typeof c.value !== 'string'
    || typeof c.path !== 'string' || typeof c.secure !== 'boolean'
    || (c.httpOnly !== undefined && typeof c.httpOnly !== 'boolean')
    || (c.sameSite !== undefined && !['strict', 'lax', 'none'].includes(String(c.sameSite)))
    || (c.expiresAt !== undefined && (typeof c.expiresAt !== 'number' || !Number.isFinite(c.expiresAt)))
    || !c.path.startsWith('/') || /[\x00-\x1f\x7f]/u.test(c.path)) return undefined
  const name = trimCookieWhitespace(c.name), value = trimCookieWhitespace(c.value)
  if (!validCookiePair(name, value) || (name === '' && /^(?:__Secure-|__Host-|__Http-)/iu.test(value))) return undefined
  try {
    const url = new URL(c.origin)
    const legacy = c.domain === undefined && c.hostOnly === undefined
    if (!legacy && (typeof c.domain !== 'string' || typeof c.hostOnly !== 'boolean')) return undefined
    const domain = legacy || (c.hostOnly === true && c.domain === url.hostname) ? url.hostname : canonicalDomain(c.domain as string)
    if (domain === undefined || !domainMatches(url.hostname, domain)) return undefined
    const hostOnly = legacy || c.hostOnly === true || getDomain(domain, { allowPrivateDomains: true }) === null
    if (hostOnly && domain !== url.hostname) return undefined
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || url.pathname !== '/' || url.search || url.hash || (c.secure && url.protocol !== 'https:')
      || (/^__Secure-/iu.test(name) && !c.secure)
      || (/^__Host-/iu.test(name) && (!c.secure || c.path !== '/' || !hostOnly || c.hostOnly === false))
      || (/^__(?:Host-)?Http-/iu.test(name) && (!c.secure || !c.httpOnly))
      || (c.sameSite === 'none' && !c.secure)) return undefined
    return { origin: url.origin, domain, hostOnly, name, value, path: c.path, secure: c.secure,
      httpOnly: c.httpOnly !== false, sameSite: c.sameSite as StoredCookie['sameSite'],
      expiresAt: c.expiresAt as number | undefined }
  } catch { return undefined }
}

/** Browser cookie identity: domain, path and name; origin components are intentionally absent. */
export function storedCookieKey(cookie: StoredCookie): string {
  const normalized = normalizeStoredCookie(cookie)
  if (normalized === undefined) return `${cookie.domain ?? ''}\0${cookie.path}\0${cookie.name}`
  return `${normalized.domain}\0${normalized.path}\0${normalized.name}`
}

function defaultPath(pathname: string): string {
  const lastSlash = pathname.lastIndexOf('/')
  return lastSlash <= 0 ? '/' : pathname.slice(0, lastSlash)
}

function pathMatches(pathname: string, path: string): boolean {
  return pathname === path || (pathname.startsWith(path) && (path.endsWith('/') || pathname[path.length] === '/'))
}


export interface GuestCookieStatus {
  readonly state: 'cookie-present' | 'cookie-expired' | 'cookie-none'
  readonly applicable: number
  readonly matching: number
  readonly expired: number
  readonly session: number
  readonly persistent: number
  readonly secure: number
  readonly secureBlocked: number
  readonly pathBlocked: number
  readonly sameSiteStrict: number
  readonly sameSiteLax: number
  readonly nearestExpiry?: number
}

const MAX_EXPIRED_COOKIE_RECORDS = 200

export interface GuestCookieTransaction {
  readonly cookies?: readonly StoredCookie[]
  release(): void
}

export class GuestCookieJar {
  private readonly store = new Map<string, ScopedCookie>()
  private readonly changed?: (cookies: readonly StoredCookie[], changedKeys: readonly string[]) => readonly StoredCookie[] | void
  private readonly dirtyKeys = new Set<string>()
  private readonly beginTransaction?: () => GuestCookieTransaction
  private expiryTimer: ReturnType<typeof setTimeout> | undefined
  constructor(changed?: (cookies: readonly StoredCookie[], changedKeys: readonly string[]) => readonly StoredCookie[] | void, saved: readonly StoredCookie[] = [], beginTransaction?: () => GuestCookieTransaction) {
    this.changed = changed
    this.beginTransaction = beginTransaction
    for (const value of saved) {
      const cookie = normalizeStoredCookie(value)
      if (cookie !== undefined && (cookie.expiresAt === undefined || cookie.expiresAt > Date.now())) {
        this.store.set(String(this.store.size), cookie)
      }
    }
    this.scheduleExpirySweep()
  }

  /**
   * Expired records are kept here on purpose: dropping them at merge time would erase the
   * only in-memory evidence that they exist in the backing file, and no later sweep could
   * remove their values from it. The next sweep scrubs or evicts them and persists that.
   */
  private replaceCookies(cookies: readonly StoredCookie[]): void {
    this.store.clear()
    for (const value of cookies) {
      const cookie = normalizeStoredCookie(value)
      if (cookie !== undefined) {
        this.store.set(String(this.store.size), cookie)
      }
    }
  }

  /**
   * Scrub or evict expired records in place, mirroring what the read path already did lazily.
   * Returns true when memory changed, so the caller can persist the eviction instead of
   * leaving expired values in the backing file until restart.
   */
  private sweepExpired(now: number): boolean {
    let mutated = false
    let expiredRecords = 0
    for (const [key, value] of this.store) {
      const cookie = normalizeStoredCookie(value)
      if (cookie === undefined) {
        this.store.delete(key)
        continue
      }
      if (cookie.expiresAt === undefined || cookie.expiresAt > now) continue
      expiredRecords++
      if (expiredRecords > MAX_EXPIRED_COOKIE_RECORDS) {
        this.store.delete(key)
        mutated = true
      } else if (cookie.value !== '') {
        this.store.set(key, { ...cookie, value: '' })
        mutated = true
      }
    }
    return mutated
  }

  private scheduleExpirySweep(): void {
    if (this.expiryTimer !== undefined) clearTimeout(this.expiryTimer)
    this.expiryTimer = undefined
    let nearest: number | undefined
    for (const value of this.store.values()) {
      if (value.expiresAt !== undefined && value.expiresAt > Date.now() && (nearest === undefined || value.expiresAt < nearest)) nearest = value.expiresAt
    }
    if (nearest === undefined) return
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined
      if (this.sweepExpired(Date.now())) this.save()
      this.scheduleExpirySweep()
    }, Math.min(nearest - Date.now() + 500, 2_147_483_647))
    ;(this.expiryTimer as { unref?: () => void }).unref?.()
  }

  private save(): boolean {
    if (this.changed === undefined) return true
    const changedKeys = [...this.dirtyKeys]
    const merged = this.changed([...this.store.values()].filter(cookie => cookie.expiresAt === undefined || cookie.expiresAt > Date.now()), changedKeys)
    for (const key of changedKeys) this.dirtyKeys.delete(key)
    if (merged !== undefined) this.replaceCookies(merged)
    this.scheduleExpirySweep()
    return merged !== undefined
  }

  setCookies(target: URL, values: readonly string[], script = false): void {
    if (values.length === 0) return
    let transaction: GuestCookieTransaction | undefined
    try {
      transaction = this.beginTransaction?.()
    } catch {
      return
    }
    if (transaction?.cookies !== undefined) this.replaceCookies(transaction.cookies)
    let persisted = true
    try {
      persisted = this.setCookiesPrepared(target, values, script)
    } finally {
      if (!persisted && transaction !== undefined) this.replaceCookies(transaction.cookies ?? [])
      transaction?.release()
    }
  }

  private setCookiesPrepared(target: URL, values: readonly string[], script = false): boolean {
    const now = Date.now()
    for (const raw of values) {
      if (/[\x00-\x08\x0a-\x1f\x7f]/u.test(raw)) continue
      const [pair = '', ...attributes] = raw.split(';').map(trimCookieWhitespace)
      const index = pair.indexOf('=')
      const name = index === -1 ? '' : trimCookieWhitespace(pair.slice(0, index))
      const value = trimCookieWhitespace(index === -1 ? pair : pair.slice(index + 1))
      if (!validCookiePair(name, value)) continue
      let path = defaultPath(target.pathname), secure = false, httpOnly = false, domain: string | undefined
      let sameSite: StoredCookie['sameSite'], explicitRoot = false
      let expires: number | undefined, maxAge: number | undefined
      let validAttributes = true
      for (const attribute of attributes) {
        const equals = attribute.indexOf('=')
        const key = trimCookieWhitespace(equals === -1 ? attribute : attribute.slice(0, equals)).toLowerCase()
        const content = equals === -1 ? '' : trimCookieWhitespace(attribute.slice(equals + 1))
        if (/[\x00-\x1f\x7f]/u.test(key + content)) { validAttributes = false; break }
        if (key === 'domain' && content !== '') domain = content.replace(/^\./u, '').toLowerCase()
        else if (key === 'path') { path = content.startsWith('/') ? content : defaultPath(target.pathname); explicitRoot = content === '/' }
        else if (key === 'secure') secure = true
        else if (key === 'httponly') httpOnly = true
        else if (key === 'samesite') sameSite = ['strict', 'lax', 'none'].includes(content.toLowerCase()) ? content.toLowerCase() as StoredCookie['sameSite'] : undefined
        else if (key === 'max-age' && /^-?\d+$/u.test(content)) maxAge = Math.min(Number(content), 400 * 86400)
        else if (key === 'expires' && Number.isFinite(Date.parse(content))) expires = Date.parse(content)
      }
      const scopedDomain = domain === undefined ? target.hostname : canonicalDomain(domain)
      if (!validAttributes || scopedDomain === undefined || !domainMatches(target.hostname, scopedDomain)) continue
      const hostOnly = domain === undefined || getDomain(scopedDomain, { allowPrivateDomains: true }) === null
      if (hostOnly && scopedDomain !== target.hostname) continue
      if (script && httpOnly) continue
      if (secure && target.protocol !== 'https:') continue
      if (/^__Secure-/iu.test(name) && !secure) continue
      if (/^__Host-/iu.test(name) && (!secure || domain !== undefined || !explicitRoot)) continue
      if (/^__(?:Host-)?Http-/iu.test(name) && (!secure || !httpOnly)) continue
      const cookie = normalizeStoredCookie({ origin: target.origin, domain: scopedDomain, hostOnly, name, value, path, secure, httpOnly, sameSite,
        expiresAt: maxAge === undefined ? expires : maxAge <= 0 ? 0 : now + maxAge * 1000 })
      if (cookie === undefined) continue
      const matching = [...this.store].filter(([, entry]) => entry.domain === cookie.domain && entry.path === path && entry.name === name)
      if (script && matching.some(([, entry]) => entry.httpOnly && (entry.expiresAt === undefined || entry.expiresAt > now))) continue
      if (target.protocol !== 'https:' && [...this.store.values()].some(entry => entry.secure && entry.name === name
        && (entry.expiresAt === undefined || entry.expiresAt > now)
        && (domainMatches(cookie.domain, entry.domain) || domainMatches(entry.domain, cookie.domain))
        && pathMatches(path, entry.path))) continue
      const previous = matching[0]
      const previousExpired = previous !== undefined && previous[1].expiresAt !== undefined && previous[1].expiresAt <= now
      const key = previous !== undefined && !previousExpired ? previous[0] : cookie.domain + '\0' + path + '\0' + name
      if (previous !== undefined && previousExpired) this.store.delete(previous[0])
      for (const [other] of matching) if (other !== key) this.store.delete(other)
      this.dirtyKeys.add(storedCookieKey(cookie))
      if (cookie.expiresAt !== undefined && cookie.expiresAt <= now) this.store.delete(key)
      else this.store.set(key, cookie)
    }
    return this.save()
  }


  /** Count persisted login-state cookies without exposing names or values. */
  inspect(target: URL): GuestCookieStatus {
    const now = Date.now()
    let applicable = 0, matching = 0, expired = 0, session = 0, persistent = 0, secure = 0, secureBlocked = 0, pathBlocked = 0, sameSiteStrict = 0, sameSiteLax = 0, nearestExpiry: number | undefined
    for (const value of this.store.values()) {
      const cookie = normalizeStoredCookie(value)
      if (cookie === undefined) continue
      const inScope = cookie.hostOnly ? cookie.domain === target.hostname : domainMatches(target.hostname, cookie.domain)
      if (!inScope) continue
      if (cookie.expiresAt !== undefined && cookie.expiresAt <= now) { expired++; continue }
      applicable++
      if (cookie.expiresAt === undefined) session++
      else {
        persistent++
        if (nearestExpiry === undefined || cookie.expiresAt < nearestExpiry) nearestExpiry = cookie.expiresAt
      }
      if (cookie.secure) secure++
      const secureMiss = cookie.secure && target.protocol !== 'https:'
      const pathMiss = !pathMatches(target.pathname, cookie.path)
      if (secureMiss) secureBlocked++
      if (pathMiss) pathBlocked++
      if (secureMiss || pathMiss) continue
      if (cookie.sameSite === 'strict') sameSiteStrict++
      else if (cookie.sameSite === 'lax') sameSiteLax++
      matching++
    }
    const state = applicable > 0 ? 'cookie-present' : expired > 0 ? 'cookie-expired' : 'cookie-none'
    return { state, applicable, matching, expired, session, persistent, secure, secureBlocked, pathBlocked, sameSiteStrict, sameSiteLax, ...(nearestExpiry === undefined ? {} : { nearestExpiry }) }
  }

  getDocumentCookie(target: URL): string { return this.getCookieHeader(target, true) ?? '' }

  setDocumentCookie(target: URL, value: string): void { this.setCookies(target, [value], true) }

  getCookieHeader(target: URL, script = false, context?: { readonly site: URL; readonly topLevel: boolean; readonly method: string }): string | undefined {
    const now = Date.now()
    if (this.sweepExpired(now)) this.save()
    const matched: StoredCookie[] = []
    for (const [, value] of this.store) {
      const cookie = normalizeStoredCookie(value)
      if (cookie === undefined) continue
      if (cookie.expiresAt !== undefined && cookie.expiresAt <= now) continue
      if ((cookie.hostOnly ? cookie.domain !== target.hostname : !domainMatches(target.hostname, cookie.domain))
        || (cookie.secure && target.protocol !== 'https:')
        || (script && cookie.httpOnly)
        || !pathMatches(target.pathname, cookie.path)) continue
      if (!script && context !== undefined) {
        const site = (url: URL): string => url.protocol + '//' + (getDomain(url.hostname, { allowPrivateDomains: true }) ?? url.hostname)
        const crossSite = site(context.site) !== site(target)
        if (crossSite && cookie.sameSite !== 'none'
          && (cookie.sameSite === 'strict' || !context.topLevel || !['GET', 'HEAD', 'OPTIONS', 'TRACE'].includes(context.method))) continue
      }
      matched.push(cookie)
    }
    matched.sort((a, b) => b.path.length - a.path.length)
    return matched.length === 0 ? undefined : matched.map(cookie => cookie.name === '' ? cookie.value : cookie.name + '=' + cookie.value).join('; ')
  }
}
