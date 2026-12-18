/**
 * Bounded in-memory LRU cache and Server-Timing helpers for public static guest subresources.
 *
 * Strictly skips any personalized, authenticated, cookie-bearing, private, no-store, no-cache, or
 * HTML response so cross-tab/cross-renewal reuse can never leak private state.
 * @module dsh-builtin-browser/host/guest-asset-cache
 */

export interface CachedGuestAsset {
  readonly status: number
  readonly headers: readonly (readonly [string, string])[]
  readonly body: Buffer
  readonly expiresAt: number
  readonly size: number
}

export interface GuestAssetCacheOptions {
  readonly maxBytes?: number
  readonly maxEntryBytes?: number
  readonly maxTtlMs?: number
  readonly fallbackTtlMs?: number
}

export interface GuestServerTimingMetrics {
  readonly upstreamMs?: number
  readonly sniffMs?: number
  readonly rewriteMs?: number
  readonly cache?: 'hit' | 'miss' | 'bypass'
}

const DEFAULT_MAX_BYTES = 48 * 1024 * 1024
const DEFAULT_MAX_ENTRY_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_TTL_MS = 10 * 60_000
const DEFAULT_FALLBACK_TTL_MS = 60_000

const STATIC_ASSET_EXT = /\.(?:js|mjs|cjs|css|woff2?|ttf|otf|eot|png|jpe?g|gif|webp|avif|svg|ico|wasm)(?:$|\?)/iu

/** Format a compact RFC Server-Timing header for guest proxy observability. */
export function formatServerTiming(metrics: GuestServerTimingMetrics): string {
  const parts: string[] = []
  if (metrics.cache !== undefined) parts.push(`cache;desc="${metrics.cache}"`)
  if (metrics.upstreamMs !== undefined) parts.push(`upstream;dur=${metrics.upstreamMs.toFixed(1)}`)
  if (metrics.sniffMs !== undefined) parts.push(`sniff;dur=${metrics.sniffMs.toFixed(1)}`)
  if (metrics.rewriteMs !== undefined) parts.push(`rewrite;dur=${metrics.rewriteMs.toFixed(1)}`)
  return parts.join(', ')
}

/** Parse a Cache-Control header into lowercased directives. */
function parseCacheControl(header: string | null): Map<string, string | true> {
  const directives = new Map<string, string | true>()
  if (header === null || header.trim() === '') return directives
  for (const rawPart of header.split(',')) {
    const part = rawPart.trim()
    if (part === '') continue
    const eq = part.indexOf('=')
    if (eq === -1) {
      directives.set(part.toLowerCase(), true)
    } else {
      const name = part.slice(0, eq).trim().toLowerCase()
      const value = part.slice(eq + 1).trim().replace(/^"|"$/gu, '')
      directives.set(name, value)
    }
  }
  return directives
}

/**
 * Determine whether an upstream subresource response is safe to store in the shared static cache,
 * returning its bounded TTL in milliseconds or `undefined` when it must not be cached.
 */
export function computeStaticAssetTtlMs(options: {
  readonly target: URL
  readonly status: number
  readonly requestHeaders: Headers
  readonly upstreamHeaders: Headers
  readonly contentType: string
  readonly hasSetCookie: boolean
  readonly maxTtlMs?: number
  readonly fallbackTtlMs?: number
}): number | undefined {
  if (options.status !== 200 || options.hasSetCookie) return undefined
  if (options.requestHeaders.has('cookie') || options.requestHeaders.has('authorization')) return undefined
  if (options.requestHeaders.has('range') || options.requestHeaders.has('if-range')) return undefined

  const reqCc = parseCacheControl(options.requestHeaders.get('cache-control'))
  if (reqCc.has('no-store') || reqCc.has('no-cache')) return undefined

  if (/^(?:text\/html|application\/xhtml\+xml)(?:;|$)/iu.test(options.contentType)) return undefined
  if (/\battachment\b/iu.test(options.upstreamHeaders.get('content-disposition') ?? '')) return undefined

  const vary = (options.upstreamHeaders.get('vary') ?? '').toLowerCase()
  if (vary.includes('*') || /\b(?:cookie|authorization)\b/u.test(vary)) return undefined

  const resCc = parseCacheControl(options.upstreamHeaders.get('cache-control'))
  if (resCc.has('private') || resCc.has('no-store') || resCc.has('no-cache') || resCc.has('must-revalidate')) {
    return undefined
  }

  const maxTtlMs = options.maxTtlMs ?? DEFAULT_MAX_TTL_MS
  const fallbackTtlMs = options.fallbackTtlMs ?? DEFAULT_FALLBACK_TTL_MS

  const maxAgeRaw = resCc.get('s-maxage') ?? resCc.get('max-age')
  if (typeof maxAgeRaw === 'string') {
    const seconds = Number.parseInt(maxAgeRaw, 10)
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined
    return Math.min(seconds * 1000, maxTtlMs)
  }

  const hasValidator = options.upstreamHeaders.has('etag') || options.upstreamHeaders.has('last-modified')
  const isStaticType = /^(?:text\/css|text\/javascript|application\/(?:javascript|x-javascript|ecmascript|wasm)|font\/|image\/)/iu.test(options.contentType)
  if (isStaticType && (hasValidator || STATIC_ASSET_EXT.test(options.target.pathname))) {
    return Math.min(fallbackTtlMs, maxTtlMs)
  }
  return undefined
}

export interface GuestAssetCacheLookup {
  readonly eligible: boolean
  readonly cacheStatus: 'miss' | 'bypass'
  readonly jsKey: string
  readonly cssKey: string
  readonly rawKey: string
  readonly hit: CachedGuestAsset | undefined
}

export function lookupGuestAsset(
  cache: GuestAssetCache | undefined,
  options: {
    readonly target: URL
    readonly subRequest: boolean
    readonly method: string
    readonly downloadName: string | undefined
    readonly mobileLayout: boolean
    readonly accessToken: string
    readonly extraQuery: string
    readonly requestHeaders: Headers
  },
): GuestAssetCacheLookup {
  const layoutTag = options.mobileLayout ? 'm' : 'd'
  const jsKey = `js|${options.target.href}|${layoutTag}`
  const cssKey = `css|${options.target.href}|${layoutTag}|${options.accessToken}|${options.extraQuery}`
  const rawKey = `raw|${options.target.href}|${layoutTag}`
  const reqCcLower = (options.requestHeaders.get('cache-control') ?? '').toLowerCase()
  const eligible = cache !== undefined && options.subRequest && options.method === 'GET' && options.downloadName === undefined
    && !options.requestHeaders.has('cookie') && !options.requestHeaders.has('authorization')
    && !options.requestHeaders.has('range') && !options.requestHeaders.has('if-range')
    && !reqCcLower.includes('no-store') && !reqCcLower.includes('no-cache')
  const hit = eligible ? (cache.get(jsKey) ?? cache.get(cssKey) ?? cache.get(rawKey)) : undefined
  return { eligible, cacheStatus: eligible ? 'miss' : 'bypass', jsKey, cssKey, rawKey, hit }
}

export function storeGuestAsset(
  cache: GuestAssetCache | undefined,
  eligible: boolean,
  cacheKey: string,
  options: {
    readonly target: URL
    readonly status: number
    readonly requestHeaders: Headers
    readonly upstreamHeaders: Headers
    readonly responseHeaders: Headers
    readonly contentType: string
    readonly hasSetCookie: boolean
    readonly body: Buffer
  },
): void {
  if (!eligible || cache === undefined) return
  const ttlMs = computeStaticAssetTtlMs({
    target: options.target,
    status: options.status,
    requestHeaders: options.requestHeaders,
    upstreamHeaders: options.upstreamHeaders,
    contentType: options.contentType,
    hasSetCookie: options.hasSetCookie,
    maxTtlMs: cache.maxTtlMs,
    fallbackTtlMs: cache.fallbackTtlMs,
  })
  if (ttlMs === undefined) return
  const snapshotHeaders: [string, string][] = []
  for (const [k, v] of options.responseHeaders) {
    if (k.toLowerCase() !== 'server-timing') snapshotHeaders.push([k, v])
  }
  cache.set(cacheKey, { status: options.status, headers: snapshotHeaders, body: options.body, ttlMs })
}

export class GuestAssetCache {
  private readonly entries = new Map<string, CachedGuestAsset>()
  private readonly maxBytes: number
  private readonly maxEntryBytes: number
  readonly maxTtlMs: number
  readonly fallbackTtlMs: number
  private totalBytes = 0

  constructor(options: GuestAssetCacheOptions = {}) {
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    this.maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES
    this.maxTtlMs = options.maxTtlMs ?? DEFAULT_MAX_TTL_MS
    this.fallbackTtlMs = options.fallbackTtlMs ?? DEFAULT_FALLBACK_TTL_MS
  }

  get(key: string, now = Date.now()): CachedGuestAsset | undefined {
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    if (entry.expiresAt <= now) {
      this.entries.delete(key)
      this.totalBytes -= entry.size
      return undefined
    }
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry
  }

  set(key: string, value: {
    readonly status: number
    readonly headers: readonly (readonly [string, string])[]
    readonly body: Buffer
    readonly ttlMs: number
  }, now = Date.now()): boolean {
    const size = value.body.byteLength
    if (size === 0 || size > this.maxEntryBytes || value.ttlMs <= 0) return false
    const existing = this.entries.get(key)
    if (existing !== undefined) {
      this.entries.delete(key)
      this.totalBytes -= existing.size
    }
    const entry: CachedGuestAsset = {
      status: value.status,
      headers: value.headers,
      body: value.body,
      expiresAt: now + Math.min(value.ttlMs, this.maxTtlMs),
      size,
    }
    this.entries.set(key, entry)
    this.totalBytes += size
    while (this.totalBytes > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.entries.get(oldestKey)
      this.entries.delete(oldestKey)
      if (oldest !== undefined) this.totalBytes -= oldest.size
    }
    return true
  }

  clear(): void {
    this.entries.clear()
    this.totalBytes = 0
  }

  get bytes(): number {
    return this.totalBytes
  }

  get size(): number {
    return this.entries.size
  }
}

export const defaultGuestAssetCache = new GuestAssetCache()

export function clearGuestAssetCache(): void {
  defaultGuestAssetCache.clear()
}
