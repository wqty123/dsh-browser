import { hostMessages } from '../../assets/browser-messages.mjs'
import { GUEST_ACCESS_PARAM, GUEST_DOWNLOAD_PARAM, GUEST_ROUTE, RELAXED_BROWSER_SANDBOX, WEB_BROWSER_SANDBOX } from '../../assets/browser-policy.mjs'
/**
 * Web guests execute in CSP-sandboxed opaque origins, including direct document loads.
 * Only this proxy prefix is available to guest network requests. App storage, APIs,
 * cookies and authenticated reference submission remain in the owning app frame.
 * @module dsh-builtin-browser/host/guest-route
 */
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import { once } from 'node:events'
import { promises as dns, type LookupAddress } from 'node:dns'
import { Agent, undiciFetch } from './undici-runtime.ts'
import { networkInterfaces } from 'node:os'
import { randomUUID } from 'node:crypto'
import { guestRuntimeScript } from './guest-runtime.ts'
import { blockRetryDelayMs, classifyBlock } from '../browser/anti-bot.ts'
import type { GuestCookieJar } from './guest-cookie-jar.ts'
import { localGuestCookies } from './guest-cookie-store.ts'
import { rewriteCss } from './guest-css.ts'
import { GuestStorage, localGuestStorage } from './guest-storage.ts'

/** Captured at load time so production uses undici's matching fetch while tests mocking globalThis.fetch still work. */
const defaultGlobalFetch = globalThis.fetch

/** Prefix every proxied document and subresource lives under. */

/**
 * Whether a proxied target is this machine (or this host) itself.
 *
 * The sidebar must never proxy DSH into itself: the guest would fetch the very server that is serving it,
 * and the connection came back as "guest proxy: cannot reach 127.0.0.1:3102: fetch failed" — a message that
 * reads like a network fault instead of "this is not allowed". Debugging DSH deliberately uses the
 * built-in browser instead (see the sidebar skill card).
 * @param url - the requested target.
 * @returns true for loopback, link-local and private hosts.
 */
function isSelfTarget(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/\.$/u, '')
  if (host.endsWith('.localhost') || host === '[::]' || host.startsWith('[::ffff:')
    || /^\[(?:f[cd]|fe[89ab])/u.test(host) || /^169\.254\./u.test(host)) return true
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1' || host === '0.0.0.0') return true
  if (/^(?:0|127)\./u.test(host)) return true
  if (/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./u.test(host)) return true
  if (/^10\./u.test(host) || /^192\.168\./u.test(host)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./u.test(host)) return true
  return false
}

export { GUEST_ROUTE }

function blockedTarget(url: URL, host: string): boolean {
  return !/^https?:$/u.test(url.protocol) || url.username !== '' || url.password !== ''
    || isSelfTarget(url) || url.hostname.toLowerCase().replace(/\.$/u, '') === host
}

async function lookupAll(hostname: string): Promise<LookupAddress[]> {
  return await dns.lookup(hostname.replace(/^\[|\]$/gu, ''), { all: true })
}

async function addressesFor(hostname: string): Promise<string[]> {
  return (await lookupAll(hostname)).map(record => record.address)
}

async function vettedAddress(url: URL, host: string, ownAddresses: readonly string[]): Promise<LookupAddress[] | undefined> {
  if (blockedTarget(url, host)) return undefined
  const records = await lookupAll(url.hostname)
  const hostUrl = host === '' ? undefined : new URL('http://' + host)
  const hostAddresses = hostUrl === undefined || isSelfTarget(hostUrl) ? [] : await addressesFor(host).catch(() => [])
  const unsafe = records.length === 0 || records.some(({ address }) => {
    const literal = new URL('http://' + (address.includes(':') ? '[' + address + ']' : address))
    return isSelfTarget(literal) || hostAddresses.includes(address) || ownAddresses.includes(address)
  })
  return unsafe ? undefined : records
}

async function blockedResolvedTarget(url: URL, host: string, ownAddresses: readonly string[]): Promise<boolean> {
  return await vettedAddress(url, host, ownAddresses) === undefined
}

interface VettedConnection {
  addresses: LookupAddress[]
  expiresAt: number
  dispatcher?: Agent
}

const VETTED_CONNECTION_TTL_MS = 30_000
const VETTED_CONNECTION_LIMIT = 64
const vettedConnections = new Map<string, VettedConnection>()
const pendingVettedConnections = new Map<string, Promise<VettedConnection>>()

const WARM_ROOT_SUCCESS_TTL_MS = 60_000
const WARM_ROOT_FAILURE_TTL_MS = 5_000
const warmRootAttempts = new WeakMap<GuestCookieJar, Map<string, number>>()

function warmRootRecently(jar: GuestCookieJar, origin: string): boolean {
  return (warmRootAttempts.get(jar)?.get(origin) ?? 0) > Date.now()
}

function rememberWarmRoot(jar: GuestCookieJar, origin: string, ttlMs: number): void {
  let attempts = warmRootAttempts.get(jar)
  if (attempts === undefined) {
    attempts = new Map()
    warmRootAttempts.set(jar, attempts)
  }
  attempts.set(origin, Date.now() + ttlMs)
}

function guestConnectionKey(url: URL, host: string, ownAddresses: readonly string[]): string {
  const hostname = url.hostname.toLowerCase().replace(/\.$/u, '')
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  return `${url.protocol}//${hostname}:${port}|${host}|${[...ownAddresses].sort().join(',')}`
}

function addressFingerprint(addresses: readonly LookupAddress[]): string {
  return addresses.map(record => `${record.address}:${record.family}`).sort().join(',')
}

function closeDispatcher(dispatcher: Agent): void {
  try { void dispatcher.close().catch(() => {}) } catch { /* A closed dispatcher must not fail a newer request. */ }
}

function evictVettedConnections(): void {
  while (vettedConnections.size > VETTED_CONNECTION_LIMIT) {
    const oldest = vettedConnections.keys().next().value
    if (oldest === undefined) return
    const entry = vettedConnections.get(oldest)
    vettedConnections.delete(oldest)
    if (entry?.dispatcher !== undefined) closeDispatcher(entry.dispatcher)
  }
}

async function vettedConnection(url: URL, host: string, ownAddresses: readonly string[]): Promise<VettedConnection> {
  const key = guestConnectionKey(url, host, ownAddresses)
  const existing = vettedConnections.get(key)
  if (existing !== undefined && existing.expiresAt > Date.now()) {
    vettedConnections.delete(key)
    vettedConnections.set(key, existing)
    return existing
  }
  let pending = pendingVettedConnections.get(key)
  if (pending === undefined) {
    pending = (async () => {
      const addresses = await vettedAddress(url, host, ownAddresses)
      if (addresses === undefined) throw new UnsafeGuestTargetError('local and DSH host targets are not allowed')
      const previous = vettedConnections.get(key)
      const sameAddresses = previous !== undefined && addressFingerprint(previous.addresses) === addressFingerprint(addresses)
      if (previous !== undefined && !sameAddresses && previous.dispatcher !== undefined) closeDispatcher(previous.dispatcher)
      const entry: VettedConnection = {
        addresses,
        expiresAt: Date.now() + VETTED_CONNECTION_TTL_MS,
        ...sameAddresses && previous?.dispatcher !== undefined ? { dispatcher: previous.dispatcher } : {},
      }
      vettedConnections.delete(key)
      vettedConnections.set(key, entry)
      evictVettedConnections()
      return entry
    })().finally(() => pendingVettedConnections.delete(key))
    pendingVettedConnections.set(key, pending)
  }
  return await pending
}

function pinnedDispatcher(entry: VettedConnection): Agent {
  if (entry.dispatcher !== undefined) return entry.dispatcher
  const addresses = entry.addresses
  entry.dispatcher = new Agent({
    connect: {
      lookup: (_hostname: string, options: unknown, callback?: (...args: unknown[]) => void) => {
        const done = typeof options === 'function' ? options as (...args: unknown[]) => void : callback!
        const all = typeof options === 'object' && options !== null && (options as { all?: boolean }).all === true
        if (all) done(null, addresses.map(record => ({ ...record })))
        else done(null, addresses[0]?.address, addresses[0]?.family)
      },
    } as never,
  })
  return entry.dispatcher
}

/**
 * Whether the guest proxy would both admit and be able to resolve this target.
 * Passing no host/address list uses every local interface, which is the strict preflight a caller
 * can perform before it knows which socket will serve the iframe.
 */
export async function guestTargetAllowed(target: URL, host = '', ownAddresses?: readonly string[]): Promise<boolean> {
  try {
    const own = ownAddresses ?? Object.values(networkInterfaces()).flatMap(list => (list ?? []).map(entry => entry.address))
    return await vettedAddress(target, host, own) !== undefined
  } catch {
    return false
  }
}

/**
 * Connect to the address set that was vetted, so a second DNS answer (rebinding) never picks the
 * peer. Connections stay pooled for a short DNS-verified lifetime; without that, every sidebar
 * subresource pays a fresh DNS/TCP/TLS setup through a one-shot Agent.
 *
 * Uses `undici`'s own `fetch` alongside its `Agent` so the dispatcher protocol stays paired across
 * Node major versions (e.g. Node 24 vs Node 26+). When a test replaces `globalThis.fetch`, defer
 * to that mock without injecting an external `undici` dispatcher into it.
 */
async function fetchVetted(url: URL, init: RequestInit, host: string, ownAddresses: readonly string[]): Promise<Response> {
  const connection = await vettedConnection(url, host, ownAddresses)
  if (globalThis.fetch !== defaultGlobalFetch) {
    return await globalThis.fetch(url, init)
  }
  const headers = init.headers === undefined ? undefined : Array.from(new Headers(init.headers))
  return await undiciFetch(url, {
    ...init,
    ...(headers === undefined ? {} : { headers }),
    dispatcher: pinnedDispatcher(connection),
  } as Parameters<typeof undiciFetch>[1]) as unknown as Response
}

class UnsafeGuestTargetError extends Error {}

/** HTML responses larger than this pass through without rewriting. */
const MAX_REWRITE_BYTES = 4 * 1024 * 1024
const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024

interface CapturedBody {
  chunks: Uint8Array[]
  oversized: boolean
  reader?: ReadableStreamDefaultReader<Uint8Array>
}

/** Read at most the rewrite cap plus one chunk, keeping the live reader so oversized bodies can still stream through. */
async function captureBody(response: Response, maxBytes: number): Promise<CapturedBody> {
  const reader = response.body?.getReader()
  if (reader === undefined) return { chunks: [], oversized: false }
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return { chunks, oversized: false }
    size += value.byteLength
    chunks.push(value)
    if (size > maxBytes) return { chunks, oversized: true, reader }
  }
}

async function writeResponseChunk(response: ServerResponse, chunk: Uint8Array): Promise<void> {
  if (chunk.byteLength !== 0 && !response.write(chunk)) await once(response, 'drain')
}

async function pipeCapturedBody(captured: CapturedBody, response: ServerResponse): Promise<void> {
  for (const chunk of captured.chunks) await writeResponseChunk(response, chunk)
  captured.chunks.length = 0
  while (captured.reader !== undefined) {
    const { done, value } = await captured.reader.read()
    if (done) break
    await writeResponseChunk(response, value)
  }
  response.end()
}

const UPSTREAM_ERROR_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL',
])

function upstreamErrorCode(error: unknown): string | undefined {
  const cause = error !== null && typeof error === 'object' && 'cause' in error ? error.cause : undefined
  for (const value of [error, cause]) {
    if (value !== null && typeof value === 'object' && 'code' in value
      && typeof value.code === 'string' && UPSTREAM_ERROR_CODES.has(value.code)) return value.code
  }
  return undefined
}

/** Decode CSS bytes honoring BOM, Content-Type charset, and @charset; unknown encodings pass through untouched. */
function decodeCssBytes(bytes: Buffer, contentType: string): string | undefined {
  let label: string | undefined
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) label = 'utf-8'
  else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) label = 'utf-16le'
  else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) label = 'utf-16be'
  else {
    const headerMatch = /;\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;]+))/iu.exec(contentType)
    label = headerMatch?.[1] ?? headerMatch?.[2] ?? headerMatch?.[3]
    if (label === undefined) {
      const head = bytes.subarray(0, 1024).toString('latin1')
      label = /^@charset\s+"([^"]+)";/u.exec(head)?.[1] ?? 'utf-8'
    }
  }
  try { return new TextDecoder(label).decode(bytes).replace(/^@charset\s+"[^"]+";\s*/iu, '') }
  catch { return undefined }
}

/** Document content types eligible for rewriting. */
const REWRITABLE = /^(text\/|application\/(json|javascript|xhtml\+xml|xml|rss\+xml|atom\+xml))/iu

/** A desktop Chrome identity; several sites refuse a request without one. */
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** Compression this proxy can decode before rewriting or forwarding; byte ranges must stay identity-encoded. */
function upstreamAcceptEncoding(target: URL, ranged = false): string {
  if (ranged) return 'identity'
  return target.protocol === 'https:' ? 'br, gzip, deflate' : 'gzip, deflate'
}

/** Only site request metadata may leave the app; never forward DSH cookies or internal headers. */
const SAFE_REQUEST_HEADERS = new Set([
  'accept', 'accept-language', 'content-type', 'content-language', 'x-requested-with',
  'x-csrf-token', 'x-xsrf-token', 'range', 'if-range',
  'if-none-match', 'if-modified-since', 'cache-control',
])

function guestReferer(page: URL, target: URL, policy: string): string | undefined {
  const sameOrigin = page.origin === target.origin
  const downgrade = page.protocol === 'https:' && target.protocol === 'http:'
  const origin = page.origin + '/'
  switch (policy) {
    case 'no-referrer': return undefined
    case 'unsafe-url': return page.href
    case 'origin': return origin
    case 'same-origin': return sameOrigin ? page.href : undefined
    case 'strict-origin': return downgrade ? undefined : origin
    case 'origin-when-cross-origin': return sameOrigin ? page.href : origin
    case 'no-referrer-when-downgrade': return downgrade ? undefined : page.href
    default: return downgrade ? undefined : sameOrigin ? page.href : origin
  }
}

function siteHeader(name: string): boolean {
  return /^[!#$%&'*+.^_`|~\da-z-]+$/u.test(name)
    && !/^(?:cookie2?|authorization|host|origin|referer|connection|content-length|accept-encoding|user-agent|proxy-.*|sec-.*|x-dsh-.*|x-forwarded-.*|x-real-ip)$/u.test(name)
}

/** Response headers that would break a same-origin document. */
const DROP_RESPONSE_HEADERS = new Set([
  'content-security-policy', 'content-security-policy-report-only', 'x-frame-options',
  'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive',
  'alt-svc', 'alternate-protocol', 'upgrade', 'http2-settings', 'trailer', 'te',
  'strict-transport-security', 'cross-origin-opener-policy', 'cross-origin-embedder-policy',
  'cross-origin-resource-policy', 'permissions-policy', 'set-cookie', 'refresh',
])

/**
 * Encode a target URL for the proxy prefix.
 * @param target - absolute http(s) URL.
 * @param accessToken - opaque-guest capability to preserve in the rewritten reference.
 * @returns the path the iframe navigates to.
 */
export function guestPath(target: string, accessToken = ''): string {
  // The host's route registry only registers EXACT paths, so the target rides in a query parameter
  // instead of the path. Every rewritten reference keeps the same shape, including the opaque-guest capability.
  return `${GUEST_ROUTE}?u=${encodeURIComponent(target)}` + (accessToken === '' ? '' : `&${GUEST_ACCESS_PARAM}=${encodeURIComponent(accessToken)}`)
}

/**
 * Decode a request path back to a target URL.
 * @param rawUrl - the incoming request URL (path + query).
 * @returns the absolute target, or undefined when the request is not a canonical proxied URL.
 */
export function guestTarget(rawUrl: string): URL | undefined {
  const index = rawUrl.indexOf('?')
  if (index === -1) return undefined
  const path = rawUrl.slice(0, index)
  if (path !== GUEST_ROUTE) return undefined
  let decoded: string
  try {
    decoded = new URLSearchParams(rawUrl.slice(index + 1)).get('u') ?? ''
  } catch {
    return undefined
  }
  if (decoded === '') return undefined
  try {
    const url = new URL(decoded)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return url
  } catch {
    return undefined
  }
}

function decodeAttribute(value: string): string {
  const named: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' }
  return value.replace(/&(?:#(x[\da-f]+|\d+);?|(amp|quot|apos|lt|gt);)/giu, (match, numeric?: string, name?: string) => {
    if (numeric === undefined) return named[name?.toLowerCase() ?? ''] ?? match
    const point = /^x/iu.test(numeric) ? Number.parseInt(numeric.slice(1), 16) : Number(numeric)
    return point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff) ? '\ufffd' : String.fromCodePoint(point)
  })
}

function escapeAttribute(value: string, quote: string): string {
  return value.replace(/[&<>"'`=\s]/gu, char => {
    if (char === '&') return '&amp;'
    if (char === '<') return '&lt;'
    if (char === '>') return '&gt;'
    return quote === '' || char === quote ? `&#${char.codePointAt(0)};` : char
  })
}

function proxyReference(raw: string, base: URL, accessToken = ''): string | undefined {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.startsWith('#')) return undefined
  try {
    const absolute = new URL(trimmed, base)
    if (absolute.protocol !== 'http:' && absolute.protocol !== 'https:') return undefined
    return guestPath(absolute.href, accessToken)
  } catch {
    return undefined
  }
}

function downloadReference(rewritten: string | undefined, downloadName: string | undefined): string | undefined {
  if (rewritten === undefined || downloadName === undefined) return rewritten
  const url = new URL(rewritten, 'https://guest.invalid')
  url.searchParams.set(GUEST_DOWNLOAD_PARAM, downloadName)
  return url.pathname + url.search + url.hash
}

function tagDownloadName(tag: string): string | undefined {
  if (!/^<a\b/iu.test(tag)) return undefined
  for (const attribute of tag.matchAll(/\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu)) {
    if (attribute[1]?.toLowerCase() === 'download') return decodeAttribute(attribute[2] ?? attribute[3] ?? attribute[4] ?? '')
  }
  return undefined
}

function stripDocumentPolicies(html: string): string {
  return html.replace(
    /<!--[\s\S]*?-->|<(script|style|textarea|title)\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1\s*>|<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/giu,
    tag => {
      if (!/^<meta\s/iu.test(tag)) return tag
      for (const attribute of tag.matchAll(/\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu)) {
        if (attribute[1]?.toLowerCase() !== 'http-equiv') continue
        const policy = decodeAttribute(attribute[2] ?? attribute[3] ?? attribute[4] ?? '').trim().toLowerCase()
        return policy === 'content-security-policy' || policy === 'content-security-policy-report-only' ? '' : tag
      }
      return tag
    },
  )
}

/**
 * Rewrite one document so its own links and assets stay inside the proxy.
 * @param html - the fetched document.
 * @param base - the original document URL used for relative references.
 * @param accessToken - opaque-guest capability to preserve in every rewritten reference.
 * @returns the rewritten document.
 */
export function rewriteDocument(html: string, base: URL, accessToken = ''): string {
  const proxied = (raw: string): string | undefined => proxyReference(raw, base, accessToken)
  const attributes = (tag: string): string => {
    const isLink = /^<link\b/iu.test(tag)
    const downloadName = tagDownloadName(tag)
    return tag.replace(
      /(\s+)([^\s"'<>/=]+)(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))/gu,
      (match, space: string, name: string, equals: string, doubleQuoted?: string, singleQuoted?: string, bare?: string) => {
        const value = decodeAttribute(doubleQuoted ?? singleQuoted ?? bare ?? '')
        const attribute = name.toLowerCase()
        if (isLink && attribute === 'integrity') return ''
        if (attribute === 'crossorigin' && value.trim().toLowerCase() === 'use-credentials') {
          const quote = singleQuoted === undefined ? '"' : "'"
          return space + name + equals + quote + 'anonymous' + quote
        }
        let next: string | undefined
        if (['href', 'src', 'poster', 'data-src', 'action'].includes(attribute)) {
          next = proxied(value)
          if (attribute === 'href') next = downloadReference(next, downloadName)
        }
        else if (attribute === 'srcset') {
          next = value.split(',').map(part => {
            const [url, descriptor] = part.trim().split(/\s+/u)
            const rewritten = url === undefined ? undefined : proxied(url)
            if (rewritten === undefined) return part.trim()
            return descriptor === undefined ? rewritten : `${rewritten} ${descriptor}`
          }).join(', ')
        } else if (attribute === 'style') next = rewriteCss(value, proxied)
        if (next === undefined) return match
        const quote = singleQuoted === undefined ? '"' : "'"
        return space + name + equals + quote + escapeAttribute(next, quote) + quote
      },
    )
  }
  return stripDocumentPolicies(html).replace(
    /<!--[\s\S]*?-->|(<(script|style|textarea|title|xmp|iframe|noembed|noframes)\b(?:[^>"']|"[^"]*"|'[^']*')*>)([\s\S]*?)(<\/\2\s*>|$)|<[a-z][a-z\d:-]*\b(?:[^>"']|"[^"]*"|'[^']*')*>/giu,
    (markup, open: string | undefined, kind: string | undefined, content: string, close: string) => {
      if (markup.startsWith('<!--')) return markup
      if (open === undefined) return attributes(markup)
      return attributes(open) + (kind?.toLowerCase() === 'style' ? rewriteCss(content, proxied) : content) + close
    },
  )
}

/** Relay reference data to the owning app frame, never authenticated API requests. */
export function relayTag(_sessionId: string): string {
  return `<script data-dsh-ref-guest-relay="1">
  window.addEventListener('message', function (event) {
    if (event.source !== window || !event.data || event.data.type !== 'dsh-browser-ref:intent') return;
    if (parent !== window) parent.postMessage(event.data, '*');
  });
  </script>`
}

function guestPolicy(authority: string, framed: boolean): string {
  const sources = ['http:', 'https:'].map(protocol => new URL(protocol + '//' + authority).origin + GUEST_ROUTE).join(' ')
  return "sandbox " + (framed ? RELAXED_BROWSER_SANDBOX : WEB_BROWSER_SANDBOX) + "; default-src " + sources
    + "; script-src " + sources + " 'unsafe-inline' 'unsafe-eval'; style-src " + sources
    + " 'unsafe-inline'; img-src " + sources + " data: blob:; font-src " + sources + " data:; connect-src " + sources
    + "; frame-src " + sources + "; form-action " + sources
    + "; object-src 'none'; worker-src 'none'; base-uri 'none'"
}

function splitHeaderParameters(header: string): string[] {
  const parts: string[] = []
  let current = ''
  let quoted = false
  let escaped = false
  for (const char of header) {
    if (escaped) {
      current += char
      escaped = false
    } else if (char === '\\' && quoted) {
      current += char
      escaped = true
    } else if (char === '"') {
      current += char
      quoted = !quoted
    } else if (char === ';' && !quoted) {
      parts.push(current)
      current = ''
    } else current += char
  }
  parts.push(current)
  return parts
}

function headerParameterValue(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) return trimmed
  return trimmed.slice(1, -1).replace(/\\(.)/gu, '$1')
}

function contentDispositionFileName(header: string | null): string | undefined {
  if (header === null) return undefined
  const parameters = new Map<string, string>()
  for (const part of splitHeaderParameters(header).slice(1)) {
    const equals = part.indexOf('=')
    if (equals < 0) continue
    parameters.set(part.slice(0, equals).trim().toLowerCase(), headerParameterValue(part.slice(equals + 1)))
  }
  const extended = parameters.get('filename*')
  if (extended !== undefined) {
    const match = /^([^']*)'[^']*'([\s\S]*)$/u.exec(extended)
    if (match !== null && /^utf-8$/iu.test(match[1])) {
      try {
        const decoded = decodeURIComponent(match[2])
        if (decoded !== '') return decoded
      } catch { /* Invalid RFC 5987 encoding falls back to filename. */ }
    }
  }
  const name = parameters.get('filename')
  return name === undefined || name === '' ? undefined : name
}

function attachmentDisposition(rawName: string, target: URL): string {
  let name = rawName.trim()
  if (name === '') {
    const leaf = target.pathname.split('/').filter(part => part !== '').pop() ?? 'download'
    try { name = decodeURIComponent(leaf) } catch { name = leaf }
  }
  name = name.replace(/[\\/\u0000-\u001f\u007f"]/gu, '_').slice(0, 200).trim() || 'download'
  const fallback = name.replace(/[^\x20-\x7e]/gu, '_').replace(/["\\]/gu, '_')
  let encoded = 'download'
  try {
    encoded = encodeURIComponent(name).replace(/[!'()*]/gu, char => '%' + char.charCodeAt(0).toString(16).toUpperCase())
  } catch { /* Lone surrogates fall back to the neutral ASCII name. */ }
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

/** Forward a document or sub-request, keeping upstream cookies off the DSH origin. */
export async function handleGuest(
  request: IncomingMessage,
  response: ServerResponse,
  overlayScript: string,
  sessionId: string,
  cookies?: GuestCookieJar,
  storage?: GuestStorage,
): Promise<void> {
  const method = request.method ?? 'GET'
  const authority = request.headers.host ?? ''
  if (!/^(?:\[[\da-f:]+\]|[a-z\d.-]+)(?::\d+)?$/iu.test(authority)) {
    response.writeHead(400)
    response.end('guest proxy: invalid host')
    return
  }
  const policy = guestPolicy(authority, request.headers['sec-fetch-dest'] === 'iframe')
  const writeHead = (status: number, headers: OutgoingHttpHeaders = {}): void => {
    response.writeHead(status, { ...headers, 'content-security-policy': policy })
  }
  response.setHeader('referrer-policy', 'no-referrer')
  response.setHeader('x-content-type-options', 'nosniff')
  response.setHeader('access-control-allow-origin', 'null')
  if (method === 'OPTIONS') {
    const requested = String(request.headers['access-control-request-headers'] ?? '').toLowerCase().split(',').map(name => name.trim())
    writeHead(204, {
      'access-control-allow-methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
      'access-control-allow-headers': [...new Set([...SAFE_REQUEST_HEADERS, 'x-dsh-guest-sub', 'x-dsh-guest-headers', 'x-dsh-guest-referer', 'x-dsh-guest-referrer-policy', ...requested.filter(siteHeader)])].join(', '),
    })
    response.end()
    return
  }
  const query = new URLSearchParams((request.url ?? '').split('?')[1] ?? '')
  const session = query.get('s') ?? sessionId
  const accessToken = query.get(GUEST_ACCESS_PARAM) ?? ''
  const downloadName = query.has(GUEST_DOWNLOAD_PARAM) ? query.get(GUEST_DOWNLOAD_PARAM) ?? '' : undefined
  const target = guestTarget(request.url ?? '')
  if (target === undefined) {
    writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
    response.end('guest proxy: a canonical http(s) URL is required')
    return
  }
  let host = ''
  try { host = new URL('http://' + (request.headers.host ?? '')).hostname.toLowerCase().replace(/\.$/u, '') } catch {}
  const blocked = (url: URL): boolean => blockedTarget(url, host)
  const blockedResolved = (url: URL): Promise<boolean> =>
    blockedResolvedTarget(url, host, request.socket.localAddress === undefined ? [] : [request.socket.localAddress])
  const fetchTarget = (url: URL, options: RequestInit): Promise<Response> =>
    fetchVetted(url, options, host, request.socket.localAddress === undefined ? [] : [request.socket.localAddress])
  if (blocked(target)) {
    writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
    response.end('guest proxy: local and DSH host targets are not allowed')
    return
  }
  const storageToken = query.get('storage-token')
  if (storageToken !== null) {
    response.setHeader('cache-control', 'no-store')
    response.setHeader('content-type', 'application/json')
    if (method !== 'POST') { writeHead(405); response.end(); return }
    let size = 0
    const chunks: Buffer[] = []
    try {
      for await (const chunk of request) {
        const bytes = Buffer.from(chunk)
        size += bytes.length
        if (size > 32 * 1024 * 1024) throw Object.assign(new Error(), { name: 'QuotaExceededError' })
        chunks.push(bytes)
      }
      const input: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const store = storage ?? localGuestStorage()
      let value: unknown
      if (input && typeof input === 'object' && 'area' in input && input.area === 'cookies') {
        store.authorize(storageToken, target.origin)
        const operation = input as Record<string, unknown>
        const jar = cookies ?? localGuestCookies()
        if (operation.op === 'get') value = jar.getDocumentCookie(target)
        else if (operation.op === 'set' && typeof operation.value === 'string') {
          jar.setDocumentCookie(target, operation.value); value = jar.getDocumentCookie(target)
        } else throw new TypeError('Invalid cookie operation')
      } else value = store.execute(storageToken, target.origin, input)
      writeHead(200); response.end(JSON.stringify({ ok: true, value }))
    } catch (error) {
      const name = error instanceof Error && ['SecurityError', 'TypeError', 'QuotaExceededError', 'UnknownError'].includes(error.name)
        ? error.name : 'UnknownError'
      writeHead(name === 'SecurityError' ? 403 : 400)
      response.end(JSON.stringify({ ok: false, name }))
    }
    return
  }
  const destination = request.headers['sec-fetch-dest']
  const subRequest = request.headers['x-dsh-guest-sub'] === '1'
    || (typeof destination === 'string' && destination !== 'document' && destination !== 'iframe')
  const failUpstream = (kind: 'request' | 'response' | 'target', error: unknown): void => {
    const message = kind === 'target' ? 'guest proxy: target is not allowed' : `guest proxy: upstream ${kind} failed`
    writeHead(kind === 'target' ? 403 : 502, {
      'content-type': subRequest ? 'text/plain; charset=utf-8' : 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    })
    if (subRequest) { response.end(message); return }
    const code = upstreamErrorCode(error)
    response.end('<!doctype html><html><head><meta charset="utf-8"><title>' + hostMessages.bilingual.unavailableTitle + '</title>'
      + '<script data-dsh-guest-runtime="1">' + guestRuntimeScript(target.href) + '</script>'
      + '<style>body{font:16px/1.6 system-ui,sans-serif;margin:48px auto;padding:0 24px;max-width:640px;color:#334155}h1{font-size:24px}code{overflow-wrap:anywhere}button{font:inherit;padding:6px 20px;cursor:pointer}</style>'
      + '</head><body><h1>' + hostMessages.bilingual.unavailableTitle + '</h1><p>' + hostMessages.bilingual.unavailableDetail + '</p>'
      + '<p><code>' + message + (code === undefined ? '' : ' (' + code + ')') + '</code></p>'
      + '<button type="button" onclick="location.reload()">' + hostMessages.bilingual.retry + '</button></body></html>')
  }
  const headers = new Headers()
  const siteHeaders = new Set(request.headers['x-dsh-guest-sub'] === '1'
    ? String(request.headers['x-dsh-guest-headers'] ?? '').toLowerCase().split(',').filter(siteHeader) : [])
  for (const [name, value] of Object.entries(request.headers)) {
    if ((!SAFE_REQUEST_HEADERS.has(name.toLowerCase()) && !siteHeaders.has(name.toLowerCase())) || value === undefined) continue
    headers.set(name, Array.isArray(value) ? value.join(', ') : value)
  }
  if (!subRequest) {
    headers.delete('if-none-match')
    headers.delete('if-modified-since')
  }
  headers.set('accept-encoding', upstreamAcceptEncoding(target, headers.has('range') || headers.has('if-range')))
  headers.set('user-agent', DESKTOP_UA)
  if (!headers.has('accept-language')) headers.set('accept-language', 'zh-CN,zh;q=0.9,en;q=0.8')
  // An in-page navigation's Referer is our own proxy address (the previous page inside the iframe),
  // which is meaningless to the site; restore it to the previous page's real address so the site treats
  // the request as same-site navigation. Baidu returns “security verification” for a direct server-side
  // fetch of `/s?wd=…`; only the correct Referer plus homepage cookies produces the results page.
  const referer = request.headers.referer
  if (typeof referer === 'string') {
    try {
      const previous = guestTarget(new URL(referer).pathname + new URL(referer).search)
      if (previous !== undefined && !blocked(previous)) {
        headers.set('referer', previous.href)
      }
    } catch {}
  }
  const pageReferer = request.headers['x-dsh-guest-referer']
  if (subRequest && !headers.has('referer') && typeof pageReferer === 'string') {
    try {
      const page = new URL(pageReferer)
      page.hash = ''
      page.username = ''
      page.password = ''
      const policy = request.headers['x-dsh-guest-referrer-policy']
      const value = blocked(page) ? undefined : guestReferer(page, target, typeof policy === 'string' ? policy : '')
      if (value !== undefined) headers.set('referer', value)
    } catch {}
  }
  let cookieJar: GuestCookieJar
  try { cookieJar = cookies ?? localGuestCookies() } catch {
    writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
    response.end('guest proxy: cookie storage unavailable')
    return
  }
  const refreshCookies = (url = target): void => {
    const previous = headers.get('referer')
    const cookie = cookieJar.getCookieHeader(url, false, previous ? { site: new URL(previous), topLevel: !subRequest, method } : undefined)
    if (cookie) headers.set('cookie', cookie)
    else headers.delete('cookie')
  }
  refreshCookies()
  // Headers that imitate same-site navigation.
  //
  // The proxy sends a “server-side fetch”: it has no Origin and no `sec-fetch-*`, so a site can tell
  // immediately that a user did not click inside the site. Baidu returns “security verification” for
  // such requests, and the verification page's content must be fetched again through its API
  // (cross-origin, therefore unavailable), leaving the sidebar blank — the user sees “search click does
  // nothing”. These headers all point at the target site itself, making the forwarded request
  // indistinguishable from a user click within that site.
  headers.set('sec-fetch-site', 'same-origin')
  headers.set('sec-fetch-mode', subRequest ? 'cors' : 'navigate')
  headers.set('sec-fetch-dest', subRequest ? 'empty' : 'document')
  if (!subRequest || method !== 'GET') headers.set('origin', target.origin)
  if (!subRequest) {
    headers.set('sec-fetch-user', '?1')
    headers.set('upgrade-insecure-requests', '1')
  }
  const safeNavigation = !subRequest && (method === 'GET' || method === 'HEAD')
  const warmRoot = async (): Promise<void> => {
    const root = new URL('/', target.origin)
    refreshCookies(root)
    try {
      const warm = await fetchTarget(root, { method: 'GET', headers, redirect: 'manual' })
      cookieJar.setCookies(root, warm.headers.getSetCookie?.() ?? [])
      await warm.body?.cancel()
      headers.set('referer', root.href)
      rememberWarmRoot(cookieJar, target.origin, WARM_ROOT_SUCCESS_TTL_MS)
    } catch (error) {
      rememberWarmRoot(cookieJar, target.origin, WARM_ROOT_FAILURE_TTL_MS)
      throw error
    } finally { refreshCookies() }
  }
  // Deep-link warm-up: when directly fetching a page such as `https://host/s?…`, the site sees a first
  // hit without its cookies, and Baidu returns “security verification”. Fetch the site root first, keep
  // server-set cookies in our jar, and point Referer at that root; the navigation then becomes normal
  // same-site navigation. Do this once only when the jar has no cookie for the site and the target is
  // not the root path, then suppress duplicate warm-ups briefly so a cookie-less site cannot add an RTT
  // to every navigation.
  if (safeNavigation && !headers.has('cookie') && target.pathname !== '/' && !headers.has('referer') && !warmRootRecently(cookieJar, target.origin)) {
    try { await warmRoot() } catch { /* If warm-up fails, send the original request unchanged. */ }
  }
  let upstream: Response
  let upstreamCapture: CapturedBody | undefined
  try {
    let body: Buffer | undefined
    if (method !== 'GET' && method !== 'HEAD') {
      const chunks: Buffer[] = []
      let size = 0
      const tooLarge = (): void => {
        request.pause()
        writeHead(413, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' })
        response.end('guest proxy: request body exceeds 10 MiB')
      }
      if (Number(request.headers['content-length']) > MAX_REQUEST_BODY_BYTES) {
        tooLarge()
        return
      }
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += buffer.length
        if (size > MAX_REQUEST_BODY_BYTES) {
          tooLarge()
          return
        }
        chunks.push(buffer)
      }
      body = Buffer.concat(chunks)
    }
    upstream = await fetchTarget(target, { method, headers, body: body as BodyInit | undefined, redirect: 'manual' })
    cookieJar.setCookies(target, upstream.headers.getSetCookie?.() ?? [])
    // Anti-bot interception recognition plus one retry (the classifier is shared with in-page detection in
    // `browser/anti-bot.ts`): sites (Baidu `/s?wd=…`) return “security verification” when there is no trace
    // of a prior site visit. The jar may already carry cookies from a previous challenge page, so inspect
    // the **content**, not merely whether cookies exist.
    // Only retry once, at a slowed pace, for “retryable” classes (access denied / 429 / empty 403) and
    // human-verification classes: pause, fetch the site root to replenish cookies, then retry with the root
    // as Referer. If it still fails, hand the original page upward (in-page detection recommends takeover
    // or another route); network/IP blocks are not retried.
    if (safeNavigation && target.pathname !== '/' && /^text\/html/iu.test(upstream.headers.get('content-type') ?? '')
      && Number(upstream.headers.get('content-length') ?? '0') <= MAX_REWRITE_BYTES) {
      upstreamCapture = await captureBody(upstream, MAX_REWRITE_BYTES)
      if (!upstreamCapture.oversized) {
        const probe = Buffer.concat(upstreamCapture.chunks).toString('utf8')
        const verdict = classifyBlock({ status: upstream.status, text: probe.slice(0, 64 * 1024) })
        if (verdict.blocked && verdict.recovery !== 'environment') {
          try {
            await new Promise(resolve => setTimeout(resolve, blockRetryDelayMs()))
            await warmRoot()
            upstream = await fetchTarget(target, { method, headers, redirect: 'manual' })
            upstreamCapture = undefined
          } catch { /* If retrying fails, use the first response. */ }
        }
      }
    }
  } catch (error) {
    failUpstream(error instanceof UnsafeGuestTargetError ? 'target' : 'request', error)
    return
  }
  try {
    cookieJar.setCookies(target, upstream.headers.getSetCookie?.() ?? [])
    const out = new Headers()
    for (const [name, value] of upstream.headers) {
      if (!DROP_RESPONSE_HEADERS.has(name.toLowerCase()) && !name.toLowerCase().startsWith('access-control-')) out.set(name, value)
    }
    const location = upstream.headers.get('location')
    if (location !== null && upstream.status >= 300 && upstream.status < 400) {
      let next: URL | undefined
      try {
        const candidate = new URL(location, target)
        if (!await blockedResolved(candidate)) next = candidate
      } catch {}
      if (next === undefined) {
        await upstream.body?.cancel()
        writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('guest proxy: redirect target is not allowed')
        return
      }
      out.set('location', guestPath(next.href, accessToken) + (session === '' ? '' : '&s=' + encodeURIComponent(session))
        + (downloadName === undefined ? '' : `&${GUEST_DOWNLOAD_PARAM}=${encodeURIComponent(downloadName)}`))
    }
    if (downloadName !== undefined && !(upstream.status >= 300 && upstream.status < 400)) {
      const upstreamName = downloadName === '' ? contentDispositionFileName(upstream.headers.get('content-disposition')) : undefined
      out.set('content-disposition', attachmentDisposition(upstreamName ?? downloadName, target))
    }
    const type = upstream.headers.get('content-type') ?? 'application/octet-stream'
    const length = Number(upstream.headers.get('content-length') ?? '0')
    if (method === 'HEAD' || upstream.body === null) {
      writeHead(upstream.status, Object.fromEntries(out))
      response.end()
      return
    }
    if (downloadName !== undefined && !(upstream.status >= 300 && upstream.status < 400)) {
      if (upstreamCapture === undefined) {
        const bytes = Buffer.from(await upstream.arrayBuffer())
        writeHead(upstream.status, Object.fromEntries(out))
        response.end(bytes)
      } else {
        writeHead(upstream.status, Object.fromEntries(out))
        await pipeCapturedBody(upstreamCapture, response)
      }
      return
    }
    if (/^text\/css(?:;|$)/iu.test(type) && !(upstream.status >= 300 && upstream.status < 400)) {
      const bytes = Buffer.from(await upstream.arrayBuffer())
      const decoded = decodeCssBytes(bytes, type)
      if (decoded === undefined) {
        writeHead(upstream.status, Object.fromEntries(out))
        response.end(bytes)
        return
      }
      const css = rewriteCss(decoded, value => proxyReference(value, target, accessToken))
      out.delete('etag')
      out.delete('content-md5')
      out.set('content-type', 'text/css; charset=utf-8')
      writeHead(upstream.status, Object.fromEntries(out))
      response.end(css)
      return
    }
    const htmlDocument = /^(text\/html|application\/xhtml\+xml)(?:;|$)/iu.test(type)
    if (!subRequest && htmlDocument && length <= MAX_REWRITE_BYTES && !(upstream.status >= 300 && upstream.status < 400)
      && upstreamCapture === undefined) upstreamCapture = await captureBody(upstream, MAX_REWRITE_BYTES)
    if (subRequest || !REWRITABLE.test(type) || !htmlDocument || upstreamCapture?.oversized === true
      || length > MAX_REWRITE_BYTES || (upstream.status >= 300 && upstream.status < 400)) {
      if (upstreamCapture === undefined) {
        const body = Buffer.from(await upstream.arrayBuffer())
        writeHead(upstream.status, Object.fromEntries(out))
        response.end(htmlDocument ? Buffer.from(stripDocumentPolicies(body.toString('latin1')), 'latin1') : body)
      } else {
        writeHead(upstream.status, Object.fromEntries(out))
        if (!htmlDocument || upstreamCapture.oversized) await pipeCapturedBody(upstreamCapture, response)
        else response.end(Buffer.from(stripDocumentPolicies(Buffer.concat(upstreamCapture.chunks).toString('latin1')), 'latin1'))
      }
      return
    }
    const raw = upstreamCapture === undefined ? await upstream.text() : Buffer.concat(upstreamCapture.chunks).toString('utf8')
    // Fetch metadata is browser-controlled: scripts must not fetch another site's storage capability.
    const context = query.get('storage-context') ?? randomUUID()
    const storageConfig = (destination === 'iframe' || destination === 'document') && request.headers['sec-fetch-mode'] === 'navigate'
      && /^[\w:-]{16,128}$/u.test(context)
      ? { token: (storage ?? localGuestStorage()).issue(target.origin, context), context, cookies: cookieJar.getDocumentCookie(target), accessToken } : undefined
    const runtime = '<script data-dsh-guest-runtime="1">' + guestRuntimeScript(target.href, storageConfig, upstream.headers.get('referrer-policy') ?? '', accessToken) + '</script>'
    let body = rewriteDocument(raw, target, accessToken)
    if (/<head\b[^>]*>/iu.test(body)) body = body.replace(/<head\b[^>]*>/iu, match => match + runtime)
    else if (/<html\b[^>]*>/iu.test(body)) body = body.replace(/<html\b[^>]*>/iu, match => match + '<head>' + runtime + '</head>')
    else body = runtime + body
    const tail = '\n' + overlayScript + '\n' + relayTag(session)
    body = /<\/body\s*>/iu.test(body) ? body.replace(/<\/body\s*>/iu, match => tail + match) : body + tail
    out.delete('etag')
    out.delete('content-md5')
    out.set('content-type', type)
    out.delete('last-modified')
    out.set('cache-control', 'no-store')
    writeHead(upstream.status, Object.fromEntries(out))
    response.end(body)
  } catch (error) {
    failUpstream('response', error)
  }
}

function realGuestUrl(raw: string): URL {
  const parsed = new URL(raw, 'http://guest.invalid')
  const inner = parsed.pathname === GUEST_ROUTE ? guestTarget(parsed.pathname + parsed.search) : undefined
  if (inner !== undefined) return inner
  if (parsed.origin === 'http://guest.invalid') throw new UnsafeGuestTargetError('a guest resource URL must be absolute')
  return parsed
}

/**
 * Fetch one resource a guest page loaded, on the server and under the proxy's own target rules.
 * The Web sidebar's guest is an iframe with no browser session, so this is the only way a frozen
 * quote can get an image's bytes. It sends what the proxy sent when the page loaded the image:
 * guest documents are no-referrer, so no referer and the cookie jar's unscoped cookies, and it
 * keeps the cookies each redirect hop sets.
 */
export async function fetchGuestResource(raw: string, options: {
  readonly dshHost?: string
  readonly maxBytes: number
  readonly signal?: AbortSignal
  readonly cookies?: GuestCookieJar
}): Promise<Buffer> {
  const own = Object.values(networkInterfaces()).flatMap(list => (list ?? []).map(entry => entry.address))
  let host = ''
  try { host = options.dshHost === undefined ? '' : new URL('http://' + options.dshHost).hostname.toLowerCase().replace(/[.]$/u, '') } catch {}
  let url = realGuestUrl(raw)
  let jar: GuestCookieJar | undefined
  try { jar = options.cookies ?? localGuestCookies() } catch { jar = undefined }
  for (let hop = 0; hop <= 5; hop++) {
    const headers = new Headers({
      'user-agent': DESKTOP_UA, accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8', 'accept-encoding': upstreamAcceptEncoding(url),
    })
    const cookie = jar?.getCookieHeader(url)
    if (cookie !== undefined && cookie !== '') headers.set('cookie', cookie)
    const response = await fetchVetted(url, { headers, redirect: 'manual', ...options.signal === undefined ? {} : { signal: options.signal } }, host, own)
    jar?.setCookies(url, response.headers.getSetCookie?.() ?? [])
    const location = response.headers.get('location')
    if (response.status >= 300 && response.status < 400 && location !== null) {
      await response.body?.cancel()
      url = new URL(location, url)
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('guest resource answered ' + response.status)
    }
    const chunks: Uint8Array[] = []
    let size = 0
    const reader = response.body?.getReader()
    while (reader !== undefined) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > options.maxBytes) {
        await reader.cancel()
        throw new Error('guest resource exceeds ' + options.maxBytes + ' bytes')
      }
      chunks.push(value)
    }
    return Buffer.concat(chunks)
  }
  throw new Error('guest resource redirected too many times')
}
