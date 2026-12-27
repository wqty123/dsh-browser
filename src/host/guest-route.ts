import { hostMessages } from '../../assets/browser-messages.mjs'
import { GUEST_ACCESS_PARAM, GUEST_DOWNLOAD_PARAM, GUEST_ROUTE, RELAXED_BROWSER_SANDBOX, WEB_BROWSER_SANDBOX } from '../../assets/browser-policy.mjs'
/**
 * Web guests execute in CSP-sandboxed opaque origins, including direct document loads.
 * Only this proxy prefix is available to guest network requests. App storage, APIs,
 * cookies and authenticated reference submission remain in the owning app frame.
 * @module dsh-builtin-browser/host/guest-route
 */
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import { promises as dns, type LookupAddress } from 'node:dns'
import { Agent, undiciFetch } from './undici-runtime.ts'
import { networkInterfaces } from 'node:os'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { clearGuestAssetCache, defaultGuestAssetCache, formatServerTiming, GuestAssetCache, lookupGuestAsset, storeGuestAsset } from './guest-asset-cache.ts'
import { guestRuntimeScript } from './guest-runtime.ts'
import { blockRetryDelayMs, classifyBlock } from '../browser/anti-bot.ts'
import type { GuestCookieJar } from './guest-cookie-jar.ts'
import { localGuestCookies } from './guest-cookie-store.ts'
import { rewriteCss } from './guest-css.ts'
import { rewriteJavaScriptNavigation } from './guest-js.ts'
import { GuestStorage, localGuestStorage } from './guest-storage.ts'
import { plainNavigationDocument } from './plain-document.ts'
import { captureBody, pipeCapturedBody, type CapturedBody } from './guest-body.ts'
import { DocumentPolicyStripStream } from './guest-html-stream.ts'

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

export { GUEST_ROUTE, GuestAssetCache, clearGuestAssetCache }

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

const VETTED_CONNECTION_TTL_MS = 120_000
const VETTED_CONNECTION_LIMIT = 64
const vettedConnections = new Map<string, VettedConnection>()
const pendingVettedConnections = new Map<string, Promise<VettedConnection>>()

const WARM_ROOT_SUCCESS_TTL_MS = 60_000
const WARM_ROOT_FAILURE_TTL_MS = 5_000
const WARM_ROOT_ORIGIN_LIMIT = 256
const warmRootAttempts = new WeakMap<GuestCookieJar, Map<string, number>>()

function pruneWarmRoots(attempts: Map<string, number>, now: number): void {
  for (const [origin, expiresAt] of attempts) if (expiresAt <= now) attempts.delete(origin)
  while (attempts.size > WARM_ROOT_ORIGIN_LIMIT) {
    const oldest = attempts.keys().next().value
    if (oldest === undefined) return
    attempts.delete(oldest)
  }
}

function rememberWarmRoot(jar: GuestCookieJar, origin: string, ttlMs: number): void {
  let attempts = warmRootAttempts.get(jar)
  if (attempts === undefined) {
    attempts = new Map()
    warmRootAttempts.set(jar, attempts)
  }
  attempts.delete(origin)
  attempts.set(origin, Date.now() + ttlMs)
  pruneWarmRoots(attempts, Date.now())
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
      const closePrevious = (): void => {
        const previous = vettedConnections.get(key)
        if (previous?.dispatcher !== undefined) closeDispatcher(previous.dispatcher)
        vettedConnections.delete(key)
      }
      let addresses: LookupAddress[] | undefined
      try {
        addresses = await vettedAddress(url, host, ownAddresses)
      } catch (error) {
        closePrevious()
        throw error
      }
      if (addresses === undefined) {
        closePrevious()
        throw new UnsafeGuestTargetError('local and DSH host targets are not allowed')
      }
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
    allowH2: true,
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

/** CSS responses larger than this pass through without rewriting. HTML documents stream regardless of size. */
const MAX_REWRITE_BYTES = 4 * 1024 * 1024
/** Modern application bundles commonly exceed the CSS cap; keep JavaScript rewriting bounded but realistic. */
const MAX_SCRIPT_REWRITE_BYTES = 16 * 1024 * 1024
/**
 * Pass-through responses are read this far before headers so small or immediately failing upstream bodies
 * can still become a clean 502; beyond this bounded prefix they stream rather than being materialized.
 */
const MAX_PASSTHROUGH_PREFETCH_BYTES = 256 * 1024
const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024
/**
 * Bytes inspected before a navigation response streams: enough for the anti-bot classifier's own
 * 64 KB window, small enough that even a slow upstream delays byte one by a fraction of the old
 * full-document capture. Challenge pages are tiny, so one completing inside this window classifies.
 */
const BLOCK_SNIFF_BYTES = 16 * 1024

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

const TRANSIENT_UPSTREAM_ERROR_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
])

function transientUpstreamError(error: unknown): boolean {
  const code = upstreamErrorCode(error)
  return code !== undefined && TRANSIENT_UPSTREAM_ERROR_CODES.has(code)
}

/** JavaScript responses whose direct location navigation can stay inside the proxy. */
const JAVASCRIPT_TYPE = /(?:javascript|ecmascript)/iu
const GENERIC_SCRIPT_TYPE = /^(?:application\/octet-stream|binary\/octet-stream|application\/x-unknown-content-type|text\/plain)(?:;|$)/iu
const JAVASCRIPT_FILE = /\.(?:mjs|cjs|js)$/iu

/**
 * CDN edge servers sometimes label JavaScript as octet-stream or text/plain. Because guest
 * responses carry nosniff, correcting only explicit script-file subresources preserves the MIME
 * hardening while keeping those scripts executable and rewriteable.
 */
function scriptCompatibleType(type: string, target: URL, subRequest: boolean): string {
  if (!subRequest || JAVASCRIPT_TYPE.test(type) || !GENERIC_SCRIPT_TYPE.test(type) || !JAVASCRIPT_FILE.test(target.pathname)) return type
  const charset = /(?:^|;)\s*charset\s*=\s*("?)([^";]+)\1/iu.exec(type)?.[2]
  return 'text/javascript' + (charset === undefined ? '' : '; charset=' + charset)
}

function pauseBeforeUpstreamRetry(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 250))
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
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'

/** Keep inherently wide academic constructs scrollable inside narrow sidebars without changing desktop layout. */
const NARROW_OVERFLOW_GUARD = '<style data-dsh-narrow-overflow-guard="1">@media (max-width: 520px){'
  + 'html,body{max-width:100%!important;overflow-x:hidden}'
  + 'table,pre,.katex-display,mjx-container{display:block;max-width:100%!important;overflow-x:auto;-webkit-overflow-scrolling:touch}'
  + 'img,video,svg,canvas{max-width:100%;height:auto}'
  + '}</style>'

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

import { guestPath, guestTarget } from './guest-paths.ts'
import { DocumentRewriteStream, proxyReference, rewriteDocument } from './guest-html-rewrite.ts'

export { guestPath, guestTarget, rewriteDocument }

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
/**
 * Server-anchored document identity. Every genuine navigation load of a proxied document is
 * minted an id here, keyed to the upstream URL the proxy actually served — never to anything
 * the page reports about itself. The browser chrome verifies a guest's document id against
 * this registry before any credential decision, so a hostile page cannot impersonate another
 * origin by rewriting its own URL (pushState) or forging navigation reports: it can only ever
 * present ids that resolve to what was truly served into its frame.
 */
const guestDocuments = new Map<string, { readonly url: string; readonly at: number }>()
const GUEST_DOCUMENT_TTL_MS = 30 * 60_000
const MAX_GUEST_DOCUMENTS = 1000

function registerGuestDocument(url: string): string {
  const now = Date.now()
  for (const [id, entry] of guestDocuments) {
    if (now - entry.at > GUEST_DOCUMENT_TTL_MS) guestDocuments.delete(id)
  }
  if (guestDocuments.size >= MAX_GUEST_DOCUMENTS) {
    const oldest = guestDocuments.keys().next().value
    if (oldest !== undefined) guestDocuments.delete(oldest)
  }
  const id = randomUUID()
  guestDocuments.set(id, { url, at: now })
  return id
}

/** The upstream URL the proxy served for one minted document id, or undefined when unknown/expired. */
export function guestDocumentUrl(id: string): string | undefined {
  const entry = guestDocuments.get(id)
  if (entry === undefined) return undefined
  if (Date.now() - entry.at > GUEST_DOCUMENT_TTL_MS) {
    guestDocuments.delete(id)
    return undefined
  }
  return entry.url
}

export async function handleGuest(
  request: IncomingMessage,
  response: ServerResponse,
  overlayScript: string,
  sessionId: string,
  cookies?: GuestCookieJar,
  storage?: GuestStorage,
  assetCache?: GuestAssetCache,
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
  const mobileLayout = query.get('mobile') === '1'
  const extraQuery = mobileLayout ? '&mobile=1' : ''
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
    if (response.headersSent || response.writableEnded || response.destroyed) {
      if (!response.destroyed) response.destroy()
      return
    }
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
  headers.set('user-agent', mobileLayout ? MOBILE_UA : DESKTOP_UA)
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
  // Static media elements cannot carry the runtime's explicit page-referer header, and the
  // proxy response intentionally suppresses browser referrers. Some CDN edges nevertheless reject
  // cors/empty subresource fetches with no Referer at all. The target's own origin is a same-origin
  // subresource fallback referer: it does not disclose which page embedded the resource.
  if (subRequest && (method === 'GET' || method === 'HEAD') && typeof pageReferer !== 'string' && !headers.has('referer') && target.protocol === 'https:') headers.set('referer', target.origin + '/')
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
  const activeCache = assetCache ?? (globalThis.fetch === defaultGlobalFetch ? defaultGuestAssetCache : undefined)
  const assetLookup = lookupGuestAsset(activeCache, { target, subRequest, method, downloadName, mobileLayout, accessToken, extraQuery, requestHeaders: headers })
  if (assetLookup.hit !== undefined) {
    writeHead(assetLookup.hit.status, { ...Object.fromEntries(assetLookup.hit.headers), 'server-timing': formatServerTiming({ cache: 'hit' }) })
    response.end(assetLookup.hit.body)
    return
  }
  let upstreamMs: number | undefined, sniffMs: number | undefined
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
  // Deep-link visits used to fetch the site root ahead of every first navigation, adding a full RTT to
  // sites that never challenge anyone. The anti-bot retry below still warms the root reactively when a
  // challenge page actually arrives, so a cooperative site costs exactly one upstream request.
  let upstream: Response
  let upstreamReceived = false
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
    const upstreamStart = performance.now()
    const load = (): Promise<Response> => fetchTarget(target, { method, headers, body: body as BodyInit | undefined, redirect: 'manual' })
    try {
      upstream = await load()
    } catch (error) {
      // A CDN edge that resets an idle pooled connection otherwise turns one CSS or script into
      // an unstyled/unbuilt page even though the same GET usually succeeds immediately afterwards.
      // Idempotent subresources get exactly one bounded retry; navigations keep their explicit
      // retry page, and non-idempotent methods are never replayed.
      if (!subRequest || (method !== 'GET' && method !== 'HEAD') || !transientUpstreamError(error)) throw error
      await pauseBeforeUpstreamRetry()
      upstream = await load()
    }
    upstreamMs = performance.now() - upstreamStart
    upstreamReceived = true
    cookieJar.setCookies(target, upstream.headers.getSetCookie?.() ?? [])
    // Anti-bot interception recognition plus one retry (the classifier is shared with in-page detection in
    // `browser/anti-bot.ts`): sites (Baidu `/s?wd=…`) return “security verification” when there is no trace
    // of a prior site visit. The jar may already carry cookies from a previous challenge page, so inspect
    // the **content**, not merely whether cookies exist.
    // Only retry once, at a slowed pace, for “retryable” classes (access denied / 429 / empty 403) and
    // human-verification classes: pause, fetch the site root to replenish cookies, then retry with the root
    // as Referer. If it still fails, hand the original page upward (in-page detection recommends takeover
    // or another route); network/IP blocks are not retried.
    if (safeNavigation && target.pathname !== '/' && /^text\/html/iu.test(upstream.headers.get('content-type') ?? '')) {
      const sniffStart = performance.now()
      upstreamCapture = await captureBody(upstream, BLOCK_SNIFF_BYTES, response)
      sniffMs = performance.now() - sniffStart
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
    failUpstream(error instanceof UnsafeGuestTargetError ? 'target' : upstreamReceived ? 'response' : 'request', error)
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
      out.set('location', guestPath(next.href, accessToken, extraQuery) + (session === '' ? '' : '&s=' + encodeURIComponent(session))
        + (downloadName === undefined ? '' : `&${GUEST_DOWNLOAD_PARAM}=${encodeURIComponent(downloadName)}`))
    }
    if (downloadName !== undefined && !(upstream.status >= 300 && upstream.status < 400)) {
      const upstreamName = downloadName === '' ? contentDispositionFileName(upstream.headers.get('content-disposition')) : undefined
      out.set('content-disposition', attachmentDisposition(upstreamName ?? downloadName, target))
    }
    const type = scriptCompatibleType(upstream.headers.get('content-type') ?? 'application/octet-stream', target, subRequest)
    const attachment = downloadName !== undefined || /\battachment\b/iu.test(upstream.headers.get('content-disposition') ?? '')
    const hasSetCookie = (upstream.headers.getSetCookie?.() ?? []).length > 0
    const cacheMeta = { target, status: upstream.status, requestHeaders: headers, upstreamHeaders: upstream.headers, responseHeaders: out, contentType: type, hasSetCookie }
    if (method === 'HEAD' || upstream.body === null) {
      out.set('server-timing', formatServerTiming({ cache: assetLookup.cacheStatus, upstreamMs, sniffMs }))
      writeHead(upstream.status, Object.fromEntries(out)); response.end(); return
    }
    if (attachment && !(upstream.status >= 300 && upstream.status < 400)) {
      upstreamCapture ??= await captureBody(upstream, MAX_PASSTHROUGH_PREFETCH_BYTES, response)
      out.set('server-timing', formatServerTiming({ cache: 'bypass', upstreamMs, sniffMs }))
      writeHead(upstream.status, Object.fromEntries(out)); await pipeCapturedBody(upstreamCapture, response); return
    }
    if (/^text\/css(?:;|$)/iu.test(type) && !(upstream.status >= 300 && upstream.status < 400)) {
      const cssCapture = await captureBody(upstream, MAX_REWRITE_BYTES, response)
      if (cssCapture.oversized) {
        out.set('server-timing', formatServerTiming({ cache: assetLookup.cacheStatus, upstreamMs }))
        writeHead(upstream.status, Object.fromEntries(out)); await pipeCapturedBody(cssCapture, response); return
      }
      const bytes = Buffer.concat(cssCapture.chunks)
      const decoded = decodeCssBytes(bytes, type)
      if (decoded === undefined) {
        out.set('server-timing', formatServerTiming({ cache: assetLookup.cacheStatus, upstreamMs }))
        writeHead(upstream.status, Object.fromEntries(out)); response.end(bytes); return
      }
      const rewriteStart = performance.now()
      const cssBuffer = Buffer.from(rewriteCss(decoded, value => proxyReference(value, target, accessToken, extraQuery)), 'utf8')
      const rewriteMs = performance.now() - rewriteStart
      out.delete('etag'); out.delete('content-md5'); out.set('content-type', 'text/css; charset=utf-8')
      storeGuestAsset(activeCache, assetLookup.eligible, assetLookup.cssKey, { ...cacheMeta, body: cssBuffer })
      out.set('server-timing', formatServerTiming({ cache: assetLookup.cacheStatus, upstreamMs, rewriteMs }))
      writeHead(upstream.status, Object.fromEntries(out)); response.end(cssBuffer); return
    }
    if (subRequest && JAVASCRIPT_TYPE.test(type) && !(upstream.status >= 300 && upstream.status < 400)) {
      const scriptCapture = await captureBody(upstream, MAX_SCRIPT_REWRITE_BYTES, response)
      if (scriptCapture.oversized) {
        out.set('server-timing', formatServerTiming({ cache: assetLookup.cacheStatus, upstreamMs }))
        writeHead(upstream.status, Object.fromEntries(out)); await pipeCapturedBody(scriptCapture, response); return
      }
      const bytes = Buffer.concat(scriptCapture.chunks)
      const rewriteStart = performance.now()
      const scriptBuffer = Buffer.from(rewriteJavaScriptNavigation(bytes.toString('latin1')), 'latin1')
      const rewriteMs = performance.now() - rewriteStart
      out.delete('etag'); out.delete('content-md5'); out.set('content-type', type)
      storeGuestAsset(activeCache, assetLookup.eligible, assetLookup.jsKey, { ...cacheMeta, body: scriptBuffer })
      out.set('server-timing', formatServerTiming({ cache: assetLookup.cacheStatus, upstreamMs, rewriteMs }))
      writeHead(upstream.status, Object.fromEntries(out)); response.end(scriptBuffer); return
    }
    const htmlDocument = /^(text\/html|application\/xhtml\+xml)(?:;|$)/iu.test(type)
    const xmlDocument = /^application\/xhtml\+xml(?:;|$)/iu.test(type)
    const redirect = upstream.status >= 300 && upstream.status < 400
    const rewriteCandidate = !subRequest && htmlDocument && !redirect && REWRITABLE.test(type)
    const navigationDocument = (destination === 'iframe' || destination === 'document') && request.headers['sec-fetch-mode'] === 'navigate'
    // A form can POST to a JSON/text endpoint. Without the guest runtime that document can never
    // report its document identity, so every later read fails with 'source iframe document is not
    // ready'. Keep non-HTML navigation bodies readable in a small shell so normal navigation
    // and form submission use the same runtime/document/identity path as HTML pages.
    const plainNavigation = !subRequest && !htmlDocument && !redirect && navigationDocument && REWRITABLE.test(type)
    if (!rewriteCandidate && !plainNavigation) {
      upstreamCapture ??= await captureBody(upstream, MAX_PASSTHROUGH_PREFETCH_BYTES, response)
      out.set('server-timing', formatServerTiming({ cache: assetLookup.cacheStatus, upstreamMs, sniffMs }))
      if (!htmlDocument && !redirect && !upstreamCapture.oversized && assetLookup.eligible) {
        const rawBuffer = Buffer.concat(upstreamCapture.chunks)
        storeGuestAsset(activeCache, assetLookup.eligible, assetLookup.rawKey, { ...cacheMeta, body: rawBuffer })
        writeHead(upstream.status, Object.fromEntries(out)); response.end(rawBuffer); return
      }
      writeHead(upstream.status, Object.fromEntries(out))
      await pipeCapturedBody(upstreamCapture, response, htmlDocument ? new DocumentPolicyStripStream(xmlDocument) : undefined); return
    }
    // Fetch metadata is browser-controlled: scripts must not fetch another site's storage capability.
    const context = query.get('storage-context') ?? randomUUID()
    const validContext = /^[\w:-]{16,128}$/u.test(context)
    const storageConfig = (destination === 'iframe' || destination === 'document') && request.headers['sec-fetch-mode'] === 'navigate'
      && validContext
      ? { token: (storage ?? localGuestStorage()).issue(target.origin, context), context, cookies: cookieJar.getDocumentCookie(target), accessToken } : undefined
    const script = (content: string, attribute = ''): string => xmlDocument
      ? `<script${attribute}><![CDATA[${content.replaceAll(']]>', ']]]]><![CDATA[>')}]]></script>`
      : `<script${attribute}>${content}</script>`
    const unwrapScript = (tag: string): string => tag.replace(/^<script\b[^>]*>/iu, '').replace(/<\/script>\s*$/iu, '')
    const documentId = navigationDocument ? registerGuestDocument(target.href) : ''
    const runtime = script(guestRuntimeScript(target.href, storageConfig, upstream.headers.get('referrer-policy') ?? '', accessToken, documentId), ' data-dsh-guest-runtime="1"')
    const overlay = xmlDocument ? script(unwrapScript(overlayScript)) : overlayScript
    const relay = xmlDocument ? script(unwrapScript(relayTag(session))) : relayTag(session)
    const tail = '\n' + overlay + '\n' + relay
    out.delete('etag')
    out.delete('content-md5')
    out.set('content-type', plainNavigation ? 'text/html; charset=utf-8' : type)
    out.delete('last-modified')
    if (plainNavigation) out.delete('content-length')
    out.set('cache-control', 'no-store')
    out.set('server-timing', formatServerTiming({ cache: 'bypass', upstreamMs, sniffMs }))
    writeHead(upstream.status, Object.fromEntries(out))
    // Documents of any size stream through the rewriter: sniffed bytes go first, the live reader
    // follows, and byte one leaves as soon as the (small) classification window is in.
    if (plainNavigation) {
      upstreamCapture ??= await captureBody(upstream, MAX_REWRITE_BYTES, response)
      if (upstreamCapture.oversized) {
        out.set('server-timing', formatServerTiming({ cache: assetLookup.cacheStatus, upstreamMs, sniffMs }))
        writeHead(upstream.status, Object.fromEntries(out))
        await pipeCapturedBody(upstreamCapture, response)
        return
      }
      const wrapped = plainNavigationDocument(Buffer.concat(upstreamCapture.chunks), type, target.pathname === '' ? target.href : target.pathname)
      upstreamCapture = { chunks: [Buffer.from(wrapped, 'utf8')], oversized: false }
    }
    upstreamCapture ??= { chunks: [], oversized: true, reader: upstream.body.getReader() }
    const documentExtraQuery = validContext ? extraQuery + '&storage-context=' + encodeURIComponent(context) : extraQuery
    const transform = new DocumentRewriteStream({ base: target, accessToken, extraQuery: documentExtraQuery, xml: xmlDocument, headInsert: runtime + '\n' + NARROW_OVERFLOW_GUARD, bodyTail: tail })
    await pipeCapturedBody(upstreamCapture, response, transform)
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
