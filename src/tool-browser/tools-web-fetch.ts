/**
 * Browser-outside public Web fetch lane.
 *
 * This tool deliberately does not use the page, carrier, cookies, or CDP. It exists because a
 * same-origin page fetch and a public HTTP read are different capabilities with different trust
 * boundaries: the former inherits site state, the latter must not.
 * @module dsh-browser/tool-browser/tools-web-fetch
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { createHash, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { lookup } from 'node:dns/promises'
import { Agent, ProxyAgent, undiciFetch } from '../host/undici-runtime.ts'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assertAllowed, agentOf, executionSnapshotFor, taskKey, type ToolScope, type ToolDefinition } from './state.ts'
import { codedError } from './errors.ts'
import { resolveWebFetchProxy, ProxyResolutionError, type ProxySpec } from '../host/web-fetch-proxy.ts'
import type { JsonValue } from './download-handoff.ts'
import { extractHtml } from './html-extract.ts'
import { extractPdfText } from './pdf-extract.ts'

const DEFAULT_MAX_BYTES = 1_000_000
const HARD_MAX_BYTES = 10_000_000
const DEFAULT_MAX_CHARS = 20_000
const REDIRECT_MAX = 5
const defaultGlobalFetch = globalThis.fetch

function fetchCode(kind: string): string {
  return `BROWSER_WEB_FETCH_${kind.replace(/[^a-z0-9]+/gi, '_').toUpperCase()}`
}

function fail(kind: string, message: string): never {
  throw codedError(`web_fetch:${kind}: ${message}`, fetchCode(kind), kind)
}

function redactedUrl(raw: string): string {
  try {
    const url = new URL(raw)
    url.username = ''
    url.password = ''
    url.hash = ''
    for (const key of [...url.searchParams.keys()]) url.searchParams.set(key, '[redacted]')
    return url.toString()
  } catch { return raw }
}

function mappedIpv4Hex(normalized: string): string | undefined {
  const match = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized)
    ?? /^(?:0+:){5}ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized)
  if (match === null) return undefined
  const high = parseInt(match[1], 16)
  const low = parseInt(match[2], 16)
  return `${(high >> 8) & 255}.${high & 255}.${(low >> 8) & 255}.${low & 255}`
}

function ipv6Groups(ip: string): number[] | undefined {
  const zoneless = ip.split('%', 1)[0]
  const halves = zoneless.split('::')
  if (halves.length > 2) return undefined
  const parseGroup = (group: string): number[] | undefined => {
    if (/^[0-9a-f]{1,4}$/.test(group)) return [parseInt(group, 16)]
    const dotted = group.split('.').map(Number)
    if (dotted.length === 4 && dotted.every(part => Number.isInteger(part) && part >= 0 && part <= 255)) {
      return [(dotted[0] << 8) | dotted[1], (dotted[2] << 8) | dotted[3]]
    }
    return undefined
  }
  const parseHalf = (half: string): number[] | undefined => {
    if (half === '') return []
    const groups: number[] = []
    for (const part of half.split(':')) {
      const parsed = parseGroup(part)
      if (parsed === undefined) return undefined
      groups.push(...parsed)
    }
    return groups
  }
  const left = parseHalf(halves[0])
  const right = parseHalf(halves[1] ?? '')
  if (left === undefined || right === undefined) return undefined
  if (halves.length === 1) return left.length === 8 ? left : undefined
  const missing = 8 - left.length - right.length
  if (missing < 1) return undefined
  return [...left, ...Array(missing).fill(0), ...right]
}

function nat64WellKnownIpv4(groups: number[] | undefined): string | undefined {
  if (groups === undefined) return undefined
  if (!groups.slice(0, 6).every((group, index) => group === [0x64, 0xff9b, 0, 0, 0, 0][index])) return undefined
  return `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`
}

function privateIp(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '')
  const mappedHex = mappedIpv4Hex(normalized)
  if (mappedHex !== undefined) return privateIp(mappedHex)
  const nat64 = nat64WellKnownIpv4(ipv6Groups(normalized))
  if (nat64 !== undefined) return privateIp(nat64)
  const mapped = normalized.startsWith('::ffff:') ? normalized.slice(7) : normalized
  if (/^10\./.test(mapped) || /^192\.168\./.test(mapped) || /^127\./.test(mapped) || /^169\.254\./.test(mapped) || /^0\./.test(mapped)) return true
  const parts = mapped.split('.').map(Number)
  if (parts.length === 4 && parts.every(part => Number.isInteger(part) && part >= 0 && part <= 255)) {
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true
    if (parts[0] >= 224) return true
    return false
  }
  return mapped === '::1'
    || mapped === '::'
    || mapped.startsWith('fc')
    || mapped.startsWith('fd')
    || /^fe[89ab][0-9a-f]:/.test(mapped)
    || /^ff[0-9a-f]{2}:/.test(mapped)
    || /^64:ff9b:/.test(mapped)
    || /^::ffff:0:/.test(mapped)
    || /^(?:0+:){4}ffff:0:/.test(mapped)
}

function metadataAddress(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '')
  if (normalized === '169.254.169.254') return true
  const groups = ipv6Groups(normalized)
  if (groups !== undefined) {
    if (groups.every((group, index) => group === [0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254][index])) return true
    const mapped = groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff
      ? `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`
      : nat64WellKnownIpv4(groups)
    if (mapped === '169.254.169.254') return true
  }
  return false
}

function assertNotMetadataAddress(host: string, addresses: readonly { address: string; family: number }[]): void {
  for (const answer of addresses) {
    if (metadataAddress(answer.address)) fail('metadata_blocked', `${host} is a cloud metadata address; web_fetch never reaches it`)
  }
}

function canonicalIp(ip: string): string {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '').split('%', 1)[0]
  const mapped = mappedIpv4Hex(normalized)
  if (mapped !== undefined) return canonicalIp(mapped)
  const nat64 = nat64WellKnownIpv4(ipv6Groups(normalized))
  if (nat64 !== undefined) return canonicalIp(nat64)
  const groups = ipv6Groups(normalized)
  if (groups !== undefined) return groups.map(group => group.toString(16)).join(':')
  return normalized
}

function assertNotDshControlAddress(url: URL, addresses: readonly { address: string; family: number }[]): void {
  const advertised = process.env.DSH_WEB_URL
  if (typeof advertised !== 'string' || advertised === '') return
  let dsh: URL
  try { dsh = new URL(advertised) } catch { return }
  const portOf = (value: URL): string => value.port === '' ? (value.protocol === 'https:' ? '443' : '80') : value.port
  if (portOf(url) !== portOf(dsh)) return
  const local = new Set<string>()
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) local.add(canonicalIp(entry.address))
  }
  for (const answer of addresses) {
    if (local.has(canonicalIp(answer.address))) fail('dsh_control_origin_blocked', 'web_fetch never reaches the DSH host control listener')
  }
}

function assertNotDshControlOrigin(url: URL): void {
  const advertised = process.env.DSH_WEB_URL
  if (typeof advertised !== 'string' || advertised === '') return
  let dsh: URL
  try { dsh = new URL(advertised) } catch { return }
  const portOf = (value: URL): string => value.port === '' ? (value.protocol === 'https:' ? '443' : '80') : value.port
  const loopback = (value: URL): boolean => {
    const host = value.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    return host === 'localhost' || host.endsWith('.localhost') || host.startsWith('127.') || host === '::1'
  }
  if (url.origin === dsh.origin || (portOf(url) === portOf(dsh) && loopback(url) && loopback(dsh))) {
    fail('dsh_control_origin_blocked', 'web_fetch never reaches the DSH host control origin')
  }
}

async function proxyForTarget(url: URL, explicit: string | undefined): Promise<ProxySpec | undefined> {
  try { return await resolveWebFetchProxy(url, explicit) } catch (error) {
    if (error instanceof ProxyResolutionError) {
      fail(error.kind === 'invalid' ? 'invalid_proxy' : 'network_failed', error.message)
    }
    throw error
  }
}

async function targetAddresses(url: URL, allowPrivate: boolean, proxy: ProxySpec | undefined): Promise<{ address: string; family: number }[]> {
  try { return await publicAddresses(url, allowPrivate) } catch (error) {
    const errorClass = (error as { errorClass?: unknown } | undefined)?.errorClass
    if (proxy !== undefined && errorClass === 'network_failed') return []
    throw error
  }
}

async function publicAddresses(url: URL, allowPrivate: boolean): Promise<{ address: string; family: number }[]> {
  const host = url.hostname.toLowerCase()
  if (!allowPrivate && (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local'))) fail('private_network', `${host} is a local/intranet host; enable webFetchAllowPrivateNetwork in plugin config for this lane`)
  if (isIP(host.replace(/^\[|\]$/g, '')) !== 0) {
    const direct = [{ address: host.replace(/^\[|\]$/g, ''), family: host.includes(':') ? 6 : 4 }]
    assertNotMetadataAddress(host, direct)
    if (!allowPrivate && privateIp(host)) fail('private_network', `${host} is a private/local address; enable webFetchAllowPrivateNetwork in plugin config for this lane`)
    return direct
  }
  let answers
  try { answers = await lookup(host, { all: true, verbatim: true }) } catch (error) { fail('network_failed', `DNS lookup failed for ${host}: ${error instanceof Error ? error.message : String(error)}`) }
  if (answers.length === 0) fail('network_failed', `DNS returned no address for ${host}`)
  assertNotMetadataAddress(host, answers)
  if (!allowPrivate) for (const answer of answers) {
    if (privateIp(answer.address)) fail('private_network', `${host} resolves to private/local address ${answer.address}; refusing browser-outside fetch`)
  }
  return answers
}

function pinnedLookup(addresses: readonly { address: string; family: number }[]) {
  return (_hostname: string, options: unknown, callback?: (...args: unknown[]) => void) => {
    const done = typeof options === 'function' ? options as (...args: unknown[]) => void : callback!
    const all = typeof options === 'object' && options !== null && (options as { all?: boolean }).all === true
    if (all) done(null, addresses.map(record => ({ ...record })))
    else done(null, addresses[0]?.address, addresses[0]?.family)
  }
}

const DISPATCHER_TTL_MS = 30_000
const MAX_PINNED_DISPATCHERS = 32
interface PooledDispatcher {
  readonly dispatcher: Agent | ProxyAgent
  expiresAt: number
}
const pinnedDispatchers = new Map<string, PooledDispatcher>()

function acquirePinnedDispatcher(addresses: readonly { address: string; family: number }[], proxy?: ProxySpec): Agent | ProxyAgent {
  const now = Date.now()
  for (const [key, entry] of pinnedDispatchers) {
    if (entry.expiresAt <= now) {
      pinnedDispatchers.delete(key)
      void entry.dispatcher.close().catch(() => {})
    }
  }
  const key = proxy === undefined
    ? `direct:${addresses.map(item => `${item.family}:${item.address}`).join(',')}`
    : `proxy:${proxy.url.href}:${proxy.addresses.map(item => `${item.family}:${item.address}`).join(',')}`
  const cached = pinnedDispatchers.get(key)
  if (cached !== undefined) {
    cached.expiresAt = now + DISPATCHER_TTL_MS
    pinnedDispatchers.delete(key)
    pinnedDispatchers.set(key, cached)
    return cached.dispatcher
  }
  if (pinnedDispatchers.size >= MAX_PINNED_DISPATCHERS) {
    const oldestKey = pinnedDispatchers.keys().next().value
    if (oldestKey !== undefined) {
      const oldest = pinnedDispatchers.get(oldestKey)
      pinnedDispatchers.delete(oldestKey)
      void oldest?.dispatcher.close().catch(() => {})
    }
  }
  const dispatcher = proxy === undefined
    ? new Agent({ connect: { lookup: pinnedLookup(addresses) } as never })
    : new ProxyAgent({
      uri: proxy.url.href,
      proxyTunnel: false,
      // Undici builds the proxy connection from proxyTls. Passing lookup there pins the configured
      // proxy host while the trusted proxy performs the final origin resolution by design.
      proxyTls: { lookup: pinnedLookup(proxy.addresses) } as never,
    })
  pinnedDispatchers.set(key, { dispatcher, expiresAt: now + DISPATCHER_TTL_MS })
  return dispatcher
}

/** Fetch through the DNS answers already vetted for this redirect hop, preventing rebinding between validation and connect. */
async function fetchPinned(url: URL, init: RequestInit, addresses: readonly { address: string; family: number }[], proxy?: ProxySpec): Promise<Response> {
  if (globalThis.fetch !== defaultGlobalFetch) return await globalThis.fetch(url, init)
  const dispatcher = acquirePinnedDispatcher(addresses, proxy)
  const headers = init.headers === undefined ? undefined : Array.from(new Headers(init.headers))
  return await undiciFetch(url, {
    ...init,
    ...headers === undefined ? {} : { headers },
    dispatcher,
  } as Parameters<typeof undiciFetch>[1]) as unknown as Response
}

function safeHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of headers) {
    const lower = key.toLowerCase()
    if (lower === 'set-cookie' || lower === 'authorization' || lower === 'proxy-authorization') out[key] = '[redacted]'
    else if (['content-type', 'content-length', 'etag', 'last-modified', 'cache-control', 'content-encoding', 'content-language', 'content-range'].includes(lower)) out[key] = value
  }
  return out
}

function extensionFor(contentType: string, format: string): string {
  if (contentType.includes('pdf')) return '.pdf'
  if (format === 'markdown') return '.md'
  if (format === 'clean_html') return '.html'
  if (contentType.includes('json')) return '.json'
  if (contentType.includes('html')) return '.html'
  if (contentType.startsWith('text/')) return '.txt'
  if (contentType.includes('png')) return '.png'
  if (contentType.includes('jpeg')) return '.jpg'
  if (contentType.includes('zip')) return '.zip'
  return '.bin'
}

function pathParts(path: string): Array<string | number> {
  const parts: Array<string | number> = []
  for (const match of path.matchAll(/([^.\[\]]+)|\[(\d+)\]/g)) parts.push(match[2] !== undefined ? Number(match[2]) : String(match[1]))
  return parts
}

const UNSAFE_PROJECTION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function projectJson(value: unknown, schema: Record<string, unknown>): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {}
  for (const [key, spec] of Object.entries(schema)) {
    if (UNSAFE_PROJECTION_KEYS.has(key)) fail('invalid_schema', `schema key ${key} is not allowed`)
    if (typeof spec !== 'string') fail('invalid_schema', `schema.${key} must be a dot/bracket JSON path string`)
    let current: unknown = value
    for (const part of pathParts(spec)) {
      if (typeof part === 'number') current = Array.isArray(current) ? current[part] : undefined
      else current = current !== null && typeof current === 'object' && Object.hasOwn(current, part) ? (current as Record<string, unknown>)[part] : undefined
    }
    out[key] = (current ?? null) as JsonValue
  }
  return out
}

export async function workspaceFor(ctx: ToolScope['ctx'], exec: Parameters<ToolDefinition['execute']>[1]): Promise<string> {
  const agent = agentOf(exec) as { ctx?: { get?(key: string): unknown }; session?: { header?: { cwd?: string } } } | undefined
  const directory = (agent?.ctx?.get?.('workingDirectory') ?? ctx.get('workingDirectory')) as { ensure(agent: unknown, signal?: AbortSignal): Promise<string> } | undefined
  const workspace = directory && agent ? await directory.ensure(agent, exec.signal) : agent?.session?.header?.cwd ?? process.cwd()
  return workspace
}

async function writeFetchArtifact(workspace: string, result: { contentType: string; finalUrl: string; format: string; bodyBytes?: Uint8Array }): Promise<string> {
  const directory = join(workspace, '.dsh-browser', 'web-fetch')
  await mkdir(directory, { recursive: true })
  if (result.bodyBytes === undefined) fail('artifact_failed', 'the bounded response bytes were unavailable')
  const extension = pdfResponse(result.contentType, result.bodyBytes, new URL(result.finalUrl)) ? '.pdf' : extensionFor(result.contentType, result.format)
  const artifactPath = join(directory, randomUUID() + extension)
  await writeFile(artifactPath, result.bodyBytes)
  return artifactPath
}

type WebFetchHints = Record<string, JsonValue>

function pdfResponse(contentType: string, bytes: Uint8Array, url: URL): boolean {
  if (contentType.includes('application/pdf')) return true
  if (contentType !== 'application/octet-stream' || !url.pathname.toLowerCase().endsWith('.pdf')) return false
  return bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d
}

function pdfArtifactFallback(hints: WebFetchHints | undefined): boolean {
  return hints?.scannedPdf === true || hints?.encrypted === true || hints?.parseFailed === true
}

function pdfHintNotes(value: { artifactPath?: unknown; hints?: unknown }): string {
  const hints = value.hints as WebFetchHints | undefined
  const target = typeof value.artifactPath === 'string' ? 'inspect the saved PDF artifact or open in browser' : 'open it in browser'
  if (hints?.scannedPdf === true) return `\n[hint] PDF appears to be scanned/image-only (no embedded text layer); ${target}.`
  if (hints?.encrypted === true) return `\n[hint] PDF is password-protected; ${target}.`
  if (hints?.parseFailed === true) return `\n[hint] PDF text extraction failed; ${target}.`
  return ''
}

interface FetchSpec {
  readonly url: string
  readonly format: 'auto' | 'text' | 'markdown' | 'clean_html' | 'json' | 'bytes'
  readonly headers?: Record<string, string>
  readonly timeoutMs: number
  readonly maxBytes: number
  readonly maxChars: number
  readonly followRedirects: boolean
  readonly output: 'inline' | 'artifact' | 'auto'
  readonly allowPrivateNetwork: boolean
  readonly range?: string
  readonly cache?: 'off' | 'reuse' | 'refresh'
  readonly cacheTtlMs?: number
  readonly cacheKey?: string
  readonly proxyUrl?: string
  readonly selector?: string
}

function validRange(value: string): string {
  if (!/^(?:\d+-\d*|-\d+)$/.test(value)) fail('invalid_range', `range must use start-end or -suffix byte syntax, got ${JSON.stringify(value)}`)
  if (!value.startsWith('-')) {
    const [start, end] = value.split('-')
    if (end !== '' && Number(end) < Number(start)) fail('invalid_range', `range end ${end} is before start ${start}`)
  }
  return `bytes=${value}`
}

type WebFetchCacheResult = Awaited<ReturnType<typeof runWebFetchUnchecked>>
const webFetchCache = new Map<string, { expires: number; created: number; result: WebFetchCacheResult }>()

function cacheHeadersKey(headers: Record<string, string> | undefined): string {
  return JSON.stringify(Object.entries(headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]).sort((a, b) => a[0].localeCompare(b[0])))
}

function cacheKeyFor(spec: FetchSpec): string {
  return [spec.cacheKey ?? 'global', spec.url, spec.format, spec.output, spec.selector ?? '', cacheHeadersKey(spec.headers), spec.range ?? '', String(spec.maxBytes), String(spec.maxChars), String(spec.followRedirects), String(spec.allowPrivateNetwork), String(spec.proxyUrl ?? '')].join('\0')
}

function cachedWebFetchResult(key: string): WebFetchCacheResult | undefined {
  const hit = webFetchCache.get(key)
  if (hit === undefined) return undefined
  if (hit.expires <= Date.now()) { webFetchCache.delete(key); return undefined }
  const result = hit.result
  return {
    ...result,
    ...result.bodyBytes !== undefined ? { bodyBytes: new Uint8Array(result.bodyBytes) } : {},
    durationMs: 0,
    cached: true,
    cacheAgeMs: Date.now() - hit.created,
  }
}

function storeWebFetchResult(key: string, result: WebFetchCacheResult, ttlMs: number): void {
  if (result.status < 200 || result.status >= 300 || result.bodyBytes === undefined) return
  webFetchCache.set(key, { expires: Date.now() + ttlMs, created: Date.now(), result: { ...result, bodyBytes: new Uint8Array(result.bodyBytes) } })
  let total = 0
  for (const entry of webFetchCache.values()) total += entry.result.bytes
  while ((webFetchCache.size > 32 || total > 20_000_000) && webFetchCache.size > 0) {
    const oldest = webFetchCache.keys().next()
    if (oldest.done) break
    const removed = webFetchCache.get(oldest.value)
    total -= removed?.result.bytes ?? 0
    webFetchCache.delete(oldest.value)
  }
}

async function runWebFetchUnchecked(spec: FetchSpec, signal?: AbortSignal): Promise<{
  status: number
  finalUrl: string
  redirected: boolean
  redirectChain: string[]
  contentType: string
  bytes: number
  truncated: boolean
  format: string
  text?: string
  json?: unknown
  headers: Record<string, string>
  sha256: string
  durationMs: number
  range?: string
  rangeIgnored?: boolean
  contentRange?: string
  cached?: boolean
  cacheAgeMs?: number
  proxyMode?: string
  hints?: WebFetchHints
  bodyBytes?: Uint8Array
}> {
  const started = Date.now()
  const rangeHeader = spec.range === undefined ? undefined : validRange(spec.range)
  let current: URL
  try { current = new URL(spec.url) } catch { fail('invalid_url', `cannot parse ${JSON.stringify(spec.url)}`) }
  if (current.protocol !== 'https:' && current.protocol !== 'http:') fail('blocked_scheme', `only http/https URLs are allowed, got ${current.protocol}`)
  assertNotDshControlOrigin(current)
  const redirectChain: string[] = []
  let crossedOrigin = false
  const credentialHeader = (key: string): boolean => /^(authorization|proxy-authorization|cookie)$/i.test(key) || /token|secret|api[-_]?key/i.test(key)
  let response!: Response
  let previousPublic: boolean | undefined
  let activeProxy: ProxySpec | undefined
  for (let redirects = 0; ; redirects += 1) {
    const proxy = await proxyForTarget(current, spec.proxyUrl)
    activeProxy = proxy
    const pinnedAddresses = await targetAddresses(current, spec.allowPrivateNetwork, proxy)
    assertNotDshControlAddress(current, pinnedAddresses)
    const currentPublic = pinnedAddresses.length === 0 || pinnedAddresses.some(answer => !privateIp(answer.address))
    if (previousPublic === true && pinnedAddresses.some(answer => privateIp(answer.address))) fail('private_redirect_blocked', `${current.hostname} resolves to a private/local address after a redirect from a public origin`)
    previousPublic = currentPublic
    const timeout = AbortSignal.timeout(spec.timeoutMs)
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    const headers = Object.fromEntries(Object.entries(spec.headers ?? {}).filter(([key]) => !crossedOrigin || !credentialHeader(key)))
    try {
      response = await fetchPinned(current, {
        method: 'GET',
        redirect: 'manual',
        headers: { accept: '*/*', ...headers, ...rangeHeader !== undefined ? { range: rangeHeader } : {} },
        signal: combined,
      }, pinnedAddresses, proxy)
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') fail('timeout', `no response within ${spec.timeoutMs}ms from ${redactedUrl(current.toString())}`)
      fail('network_failed', `${redactedUrl(current.toString())}: ${error instanceof Error ? error.message : String(error)}`)
    }
    const redirected = [301, 302, 303, 307, 308].includes(response.status)
    if (!redirected) break
    if (!spec.followRedirects) break
    await response.body?.cancel().catch(() => undefined)
    if (redirects >= REDIRECT_MAX) fail('redirect_blocked', `more than ${REDIRECT_MAX} redirects`)
    const location = response.headers.get('location')
    if (location === null || location === '') fail('redirect_blocked', `${response.status} redirect without a Location header`)
    redirectChain.push(redactedUrl(current.toString()))
    let next: URL
    try { next = new URL(location, current) } catch { fail('redirect_blocked', `invalid redirect Location ${JSON.stringify(location)}`) }
    if (next.protocol !== 'https:' && next.protocol !== 'http:') fail('blocked_scheme', `redirect target scheme ${next.protocol} is not allowed`)
    assertNotDshControlOrigin(next)
    if (next.origin !== current.origin) crossedOrigin = true
    current = next
  }

  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
  const maxBytes = Math.min(spec.maxBytes, HARD_MAX_BYTES)
  const declared = Number(response.headers.get('content-length') ?? 0)
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined)
    fail('too_large', `content-length ${declared} exceeds maxBytes ${maxBytes}`)
  }
  const chunks: Uint8Array[] = []
  let total = 0
  const bodyStream = response.body
  if (bodyStream !== null) {
    const reader = bodyStream.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        fail('too_large', `body exceeds maxBytes ${maxBytes}`)
      }
      chunks.push(value)
    }
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const charset = /charset=([^;]+)/i.exec(response.headers.get('content-type') ?? '')?.[1]?.trim() || 'utf-8'
  let decoded = ''
  try { decoded = new TextDecoder(charset).decode(bytes) } catch { decoded = new TextDecoder('utf-8').decode(bytes) }

  let format = spec.format
  const isPdf = pdfResponse(contentType, bytes, current)
  if (format === 'auto') {
    if (contentType.includes('json')) format = 'json'
    else if (contentType.includes('html')) format = 'markdown'
    else if (isPdf) format = 'markdown'
    else if (/^[\s[{]/.test(decoded.slice(0, 100))) format = 'json'
    else if (contentType.startsWith('text/') || contentType.includes('xml') || contentType.includes('csv')) format = 'text'
    else format = 'bytes'
  }
  if (isPdf && format === 'clean_html' && spec.output !== 'artifact') fail('unsupported_format', 'clean_html is only available for HTML responses; use auto, markdown, text, bytes, or output=artifact for a PDF')
  let text: string | undefined
  let json: unknown
  let hints: WebFetchHints | undefined
  if (format === 'json') {
    try { json = JSON.parse(decoded) } catch { fail('non_json', `${redactedUrl(response.url || current.toString())} answered ${response.status} with ${contentType || 'no content type'}, not JSON: ${decoded.slice(0, 160)}`) }
    text = JSON.stringify(json, null, 2)
  } else if ((format === 'markdown' || format === 'text') && isPdf && spec.output !== 'artifact') {
    const extraction = await extractPdfText(bytes, { maxChars: spec.maxChars, ...signal !== undefined ? { signal } : {} })
    text = extraction.text
    hints = {
      pageCount: extraction.pageCount,
      extractedPages: extraction.extractedPages,
      ...extraction.title !== undefined ? { title: extraction.title } : {},
      ...extraction.scannedPdf ? { scannedPdf: true } : {},
      ...extraction.encrypted ? { encrypted: true } : {},
      ...extraction.parseFailed ? { parseFailed: true } : {},
    }
  } else if (format === 'markdown' || format === 'clean_html') {
    if (contentType.includes('html')) {
      const extraction = extractHtml(decoded, {
        baseUrl: current.toString(),
        ...spec.selector !== undefined ? { selector: spec.selector } : {},
      })
      text = format === 'markdown' ? extraction.markdown : extraction.cleanHtml
      hints = {
        ...extraction.title !== undefined ? { title: extraction.title } : {},
        ...extraction.spaShell ? { spaShell: true } : {},
        ...extraction.hasComplexTable ? { hasComplexTable: true } : {},
        ...extraction.selectorMatched !== undefined ? { selectorMatched: extraction.selectorMatched } : {},
      }
    } else if (!isPdf) text = decoded
  } else if (format === 'text') {
    if (!isPdf) text = decoded
  }
  const responseContentRange = response.headers.get('content-range')
  const truncated = text !== undefined && text.length > spec.maxChars
  if (truncated && text !== undefined) text = text.slice(0, spec.maxChars)
  return {
    status: response.status,
    finalUrl: redactedUrl(response.url || current.toString()),
    redirected: redirectChain.length > 0,
    redirectChain,
    contentType,
    bytes: total,
    truncated,
    format,
    ...text !== undefined ? { text } : {},
    ...json !== undefined ? { json } : {},
    ...hints !== undefined && Object.keys(hints).length > 0 ? { hints } : {},
    headers: safeHeaders(response.headers),
    sha256,
    durationMs: Date.now() - started,
    ...activeProxy !== undefined ? { proxyMode: activeProxy.source === 'operator' ? 'operator-static-pinned' : activeProxy.source === 'environment' ? 'environment-pinned' : 'system-pinned' } : {},
    ...rangeHeader !== undefined ? { range: rangeHeader, rangeIgnored: response.status === 200 } : {},
    ...responseContentRange !== null ? { contentRange: responseContentRange } : {},
    bodyBytes: bytes,
  }
}

/** Run one bounded public fetch, optionally through the explicit per-task short-lived result cache. */
export async function runWebFetch(spec: FetchSpec, signal?: AbortSignal): Promise<WebFetchCacheResult> {
  const cacheMode = spec.cache ?? 'off'
  const key = cacheKeyFor(spec)
  const ttlMs = Math.max(1_000, Math.min(Number(spec.cacheTtlMs ?? 30_000), 300_000))
  if (cacheMode === 'reuse') {
    const hit = cachedWebFetchResult(key)
    if (hit !== undefined) return hit
  }
  const result = await runWebFetchUnchecked(spec, signal)
  if (cacheMode !== 'off') {
    if (result.status >= 200 && result.status < 300) storeWebFetchResult(key, result, ttlMs)
    else webFetchCache.delete(key)
  }
  return result
}

/** Define browser-outside Web fetch tools. */
export function webFetchTools(scope: ToolScope): ToolDefinition[] {
  const { ctx, state, timeoutMs } = scope
  const networkControls = (exec: Parameters<ToolDefinition['execute']>[1]) => {
    const preferences = scope.execution === undefined
      ? { webFetchAllowPrivateNetwork: true, webFetchProxyUrl: '' }
      : executionSnapshotFor(exec, scope.execution).preferences.network
    return {
      allowPrivateNetwork: scope.config.webFetchAllowPrivateNetwork === true || preferences.webFetchAllowPrivateNetwork === true,
      proxyUrl: typeof scope.config.webFetchProxyUrl === 'string' && scope.config.webFetchProxyUrl !== '' ? scope.config.webFetchProxyUrl : preferences.webFetchProxyUrl,
    }
  }
  return [defineTool({
    name: 'dsh_browser_web_fetch',
    description: 'GET a public URL without opening the browser or sending browser cookies (static pages, public APIs, docs). Prefer this over generic host fetch when you need workspace artifacts with hashes, JSON projection, byte ranges/cache, or controlled egress/proxy. Use dsh_browser_fetch_json instead when the request needs the page login state. GET only: it cannot submit or mutate. Use output=artifact for large payloads. Honors webFetchAllowPrivateNetwork, an operator webFetchProxyUrl, or the inherited system proxy. Failures return BROWSER_WEB_FETCH_* codes; range/cache/schema details live on the parameters.',
    parameters: {
      url: { type: 'string', required: true, description: 'Absolute http/https URL. Query values are redacted in receipts.' },
      format: { type: 'string', enum: ['auto', 'markdown', 'clean_html', 'text', 'json', 'bytes'], description: 'Output format (default auto: json APIs, markdown for HTML and embedded PDF text, text for text, bytes otherwise).' },
      headers: { type: 'object', additionalProperties: true, description: 'Optional public request headers as string values. Do not pass secrets unless the task explicitly requires them; receipts redact sensitive response headers.' },
      selector: { type: 'string', description: 'Optional lightweight CSS selector for HTML extraction (tag, #id, .class, [attr], descendant); ignored for non-HTML.' },
      timeoutMs: { type: 'number', description: 'Fetch timeout (default 15000, capped by tool timeout).' },
      maxBytes: { type: 'number', description: 'Hard body limit (default 1000000, max 10000000).' },
      maxChars: { type: 'number', description: 'Maximum inline characters (default 20000); use output=artifact for large content.' },
      followRedirects: { type: 'boolean', description: 'Follow up to 5 redirects (default true).' },
      output: { type: 'string', enum: ['inline', 'artifact', 'auto'], description: 'inline returns text; artifact writes raw source bytes inside the task workspace and returns a path; auto chooses artifact for binary/oversize content.' },
      schema: { type: 'object', additionalProperties: true, description: 'Optional deterministic JSON projection: each output key maps to a dot/bracket path such as data.items[0].name. JSON responses only; missing values become null.' },
      range: { type: 'string', description: 'Optional byte range such as 0-1023 or -1024. Sent as an HTTP Range header; a 200 response means the server ignored it.' },
      cache: { type: 'string', enum: ['off', 'reuse', 'refresh'], description: 'off disables plugin result caching (default); reuse returns a fresh cached response for the same request in this task; refresh bypasses and replaces it.' },
      cacheTtlMs: { type: 'number', description: 'Cache freshness window when cache is enabled (default 30000, max 300000).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'number', required: true },
          finalUrl: { type: 'string', required: true },
          redirected: { type: 'boolean', required: true },
          redirectChain: { type: 'array', items: { type: 'string' }, required: true },
          contentType: { type: 'string', required: true },
          bytes: { type: 'number', required: true },
          truncated: { type: 'boolean', required: true },
          format: { type: 'string', required: true },
          text: { type: 'string' },
          artifactPath: { type: 'string' },
          extracted: { type: 'object', additionalProperties: true },
          headers: { type: 'object', additionalProperties: true, required: true },
          sha256: { type: 'string', required: true },
          durationMs: { type: 'number', required: true },
          range: { type: 'string' },
          rangeIgnored: { type: 'boolean' },
          contentRange: { type: 'string' },
          cached: { type: 'boolean' },
          cacheAgeMs: { type: 'number' },
          proxyMode: { type: 'string' },
          hints: { type: 'object', additionalProperties: true },
        },
      },
      render: (_args, value) => {
        const evidence = `${value.cached === true ? ', cache hit' : ''}${typeof value.range === 'string' ? `, range ${String(value.range)}${value.rangeIgnored === true ? ' ignored' : ''}` : ''}`
        const head = `${String(value.status)} ${String(value.finalUrl)} (${String(value.bytes)} bytes, ${String(value.format)}${evidence}, sha256 ${String(value.sha256).slice(0, 12)})`
        const hints = value.hints as { spaShell?: boolean; selectorMatched?: boolean } | undefined
        const note = `${hints?.spaShell === true ? '\n[hint] JS-rendered SPA shell detected; retry with dsh_browser_open.' : ''}${hints?.selectorMatched === false ? '\n[hint] selector matched no HTML elements.' : ''}${pdfHintNotes(value)}`
        if (typeof value.artifactPath === 'string') return [{ type: 'text', text: `${head}${note}\nartifact: ${value.artifactPath}` }]
        if (value.extracted !== undefined) return [{ type: 'text', text: `${head}${note}\n${JSON.stringify(value.extracted)}` }]
        if (typeof value.text === 'string') return [{ type: 'text', text: `${head}${note}\n${value.text}${value.truncated === true ? '\n(truncated; use output=artifact or raise maxChars)' : ''}` }]
        return [{ type: 'text', text: head + note }]
      },
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_web_fetch', taskKey(exec))
      const headers: Record<string, string> = {}
      for (const [key, value] of Object.entries(args.headers ?? {})) {
        if (typeof value !== 'string') fail('invalid_headers', `header ${key} must be a string`)
        headers[key] = value
      }
      const result = await runWebFetch({
        url: String(args.url),
        format: (args.format ?? 'auto') as FetchSpec['format'],
        ...Object.keys(headers).length > 0 ? { headers } : {},
        timeoutMs: Math.min(Number(args.timeoutMs ?? 15_000), timeoutMs),
        maxBytes: Math.max(1, Math.min(Number(args.maxBytes ?? DEFAULT_MAX_BYTES), HARD_MAX_BYTES)),
        maxChars: Math.max(200, Number(args.maxChars ?? DEFAULT_MAX_CHARS)),
        followRedirects: args.followRedirects !== false,
        output: (args.output ?? 'auto') as FetchSpec['output'],
        allowPrivateNetwork: networkControls(exec).allowPrivateNetwork,
        ...typeof args.range === 'string' ? { range: args.range } : {},
        ...typeof args.selector === 'string' ? { selector: args.selector } : {},
        cache: (args.cache ?? 'off') as 'off' | 'reuse' | 'refresh',
        cacheTtlMs: Number(args.cacheTtlMs ?? 30_000),
        cacheKey: taskKey(exec),
        ...networkControls(exec).proxyUrl !== '' ? { proxyUrl: networkControls(exec).proxyUrl } : {},
      }, exec.signal)
      let extracted: Record<string, JsonValue> | undefined
      if (args.schema !== undefined) {
        if (result.json === undefined) fail('non_json', 'schema extraction requires a JSON response; use format=json or omit schema')
        extracted = projectJson(result.json, args.schema as Record<string, unknown>)
      }
      const wantsArtifact = args.output === 'artifact' || (args.output !== 'inline' && (result.format === 'bytes' || pdfArtifactFallback(result.hints)))
      if (!wantsArtifact) {
        const { bodyBytes: _bodyBytes, json: _json, ...inline } = result as typeof result & { json?: unknown }
        return { ...inline, ...extracted !== undefined ? { extracted } : {} }
      }
      const workspace = await workspaceFor(ctx, exec)
      const artifactPath = await writeFetchArtifact(workspace, result)
      const { text: _text, json: _json, bodyBytes: _bodyBytes, ...rest } = result as typeof result & { json?: unknown }
      return { ...rest, artifactPath, ...extracted !== undefined ? { extracted } : {} }
    },
  }), defineTool({
    name: 'dsh_browser_web_fetch_batch',
    description: 'Fetch up to 25 independent public URLs in parallel without browser cookies. Use after the URL list is known for pagination, detail pages or public APIs; one failed URL does not cancel the others. GET only, same private-network and artifact rules as dsh_browser_web_fetch. Raw artifacts are evidence inputs, not finished deliverables.',
    parameters: {
      urls: { type: 'array', items: { type: 'string' }, required: true, description: 'Absolute http/https URLs (1-25). Each is fetched independently; per-URL errors are returned in-place.' },
      format: { type: 'string', enum: ['auto', 'markdown', 'clean_html', 'text', 'json', 'bytes'], description: 'Output format applied to every URL (default auto: JSON, HTML, text, and embedded PDF text are readable).' },
      timeoutMs: { type: 'number', description: 'Per-URL fetch timeout (default 15000, capped by tool timeout).' },
      selector: { type: 'string', description: 'Optional lightweight CSS selector applied to every HTML response; ignored for non-HTML.' },
      maxBytes: { type: 'number', description: 'Per-URL hard body limit (default 1000000, max 10000000).' },
      maxChars: { type: 'number', description: 'Maximum inline characters per URL (default 4000); use output=artifact for large content.' },
      followRedirects: { type: 'boolean', description: 'Follow up to 5 redirects per URL (default true).' },
      output: { type: 'string', enum: ['inline', 'artifact', 'auto'], description: 'inline returns text; artifact writes raw source bytes inside the task workspace; auto chooses artifact for binary content.' },
      schema: { type: 'object', additionalProperties: true, description: 'Optional deterministic JSON projection applied to every JSON response; missing values become null.' },
      range: { type: 'string', description: 'Optional byte range applied to every URL, such as 0-1023 or -1024.' },
      cache: { type: 'string', enum: ['off', 'reuse', 'refresh'], description: 'Per-task result caching applied independently to every URL (default off).' },
      cacheTtlMs: { type: 'number', description: 'Cache freshness window when cache is enabled (default 30000, max 300000).' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          count: { type: 'number', required: true }, okCount: { type: 'number', required: true },
          results: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, value) => {
        const rows = value.results as Array<Record<string, unknown>>
        const lines = rows.map(row => {
          if (row.ok !== true) return `error ${String(row.url)}: ${String(row.error)}`
          const hints = row.hints as { spaShell?: boolean; selectorMatched?: boolean } | undefined
          const note = `${hints?.spaShell === true ? '\n[hint] JS-rendered SPA shell detected; retry with dsh_browser_open.' : ''}${hints?.selectorMatched === false ? '\n[hint] selector matched no HTML elements.' : ''}${pdfHintNotes(row)}`
          return `ok ${String(row.status)} ${String(row.finalUrl)} (${String(row.bytes)} bytes${typeof row.artifactPath === 'string' ? `, artifact: ${row.artifactPath}` : ''})${note}${typeof row.text === 'string' ? `\n${row.text}${row.truncated === true ? '\n(truncated; use output=artifact or raise maxChars)' : ''}` : ''}${row.extracted !== undefined ? `\n${JSON.stringify(row.extracted)}` : ''}`
        })
        return [{ type: 'text', text: `${String(value.okCount)}/${String(value.count)} fetched\n${lines.join('\n')}` }]
      },
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_web_fetch_batch', taskKey(exec))
      const urls = Array.isArray(args.urls) ? args.urls.map(String).filter(url => url !== '') : []
      if (urls.length === 0) fail('invalid_urls', 'urls must contain 1-25 absolute http/https URLs')
      if (urls.length > 25) fail('invalid_urls', `at most 25 URLs per batch, got ${urls.length}`)
      const results: Array<Record<string, unknown>> = Array.from({ length: urls.length }, () => ({}))
      let cursor = 0
      const workspace = await workspaceFor(ctx, exec)
      const worker = async (): Promise<void> => {
        for (;;) {
          const index = cursor++
          if (index >= urls.length) return
          const url = urls[index]
          try {
            const result = await runWebFetch({
              url, format: (args.format ?? 'auto') as FetchSpec['format'],
              timeoutMs: Math.min(Number(args.timeoutMs ?? 15_000), timeoutMs),
              maxBytes: Math.max(1, Math.min(Number(args.maxBytes ?? DEFAULT_MAX_BYTES), HARD_MAX_BYTES)),
              maxChars: Math.max(200, Number(args.maxChars ?? 4000)),
              followRedirects: args.followRedirects !== false,
              output: (args.output ?? 'auto') as FetchSpec['output'],
              allowPrivateNetwork: networkControls(exec).allowPrivateNetwork,
              ...typeof args.range === 'string' ? { range: args.range } : {},
              ...typeof args.selector === 'string' ? { selector: args.selector } : {},
              cache: (args.cache ?? 'off') as 'off' | 'reuse' | 'refresh',
              cacheTtlMs: Number(args.cacheTtlMs ?? 30_000),
              cacheKey: taskKey(exec),
              ...networkControls(exec).proxyUrl !== '' ? { proxyUrl: networkControls(exec).proxyUrl } : {},
            }, exec.signal)
            let extracted: Record<string, JsonValue> | undefined
            if (args.schema !== undefined) {
              if (result.json === undefined) fail('non_json', 'schema extraction requires JSON responses')
              extracted = projectJson(result.json, args.schema as Record<string, unknown>)
            }
            const wantsArtifact = args.output === 'artifact' || (args.output !== 'inline' && (result.format === 'bytes' || pdfArtifactFallback(result.hints)))
            const artifactPath = wantsArtifact ? await writeFetchArtifact(workspace, result) : undefined
            const { json: _json, bodyBytes: _bodyBytes, ...rest } = result as typeof result & { json?: unknown }
            results[index] = { ...rest, ...artifactPath !== undefined ? { artifactPath } : {}, ...extracted !== undefined ? { extracted } : {}, ok: true }
          } catch (error) {
            results[index] = {
              url: redactedUrl(url), ok: false,
              error: error instanceof Error ? error.message : String(error),
              ...typeof (error as { errorClass?: unknown } | null)?.errorClass === 'string' ? { errorClass: (error as { errorClass: string }).errorClass } : {},
              ...typeof (error as { code?: unknown } | null)?.code === 'string' ? { errorCode: (error as { code: string }).code } : {},
            }
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, urls.length) }, () => worker()))
      const okCount = results.filter(row => row.ok === true).length
      return { count: urls.length, okCount, results: results as never }
    },
  })]
}
