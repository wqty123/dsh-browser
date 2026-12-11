/**
 * Proxy discovery and bypass-list handling for the browser-outside web fetch lane.
 *
 * The lane prefers an operator override, then process proxy environment variables, then the
 * best-effort OS proxy configuration used by GUI-launched desktop applications. Inherited proxy
 * configuration is trusted once found: connection failures surface as fetch failures rather than
 * silently becoming direct egress.
 * @module dsh-browser/tool-browser/web-fetch-proxy
 */

import { execFile } from 'node:child_process'
import { isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface ProxySpec {
  readonly url: URL
  readonly addresses: readonly { address: string; family: number }[]
  readonly source: 'operator' | 'environment' | 'system'
}

export class ProxyResolutionError extends Error {
  readonly kind: 'invalid' | 'network'

  constructor(message: string, kind: 'invalid' | 'network') {
    super(message)
    this.name = 'ProxyResolutionError'
    this.kind = kind
  }
}

const MAX_DIAGNOSTICS = 20
const proxyDiagnostics: string[] = []

function noteDiagnostic(message: string): void {
  if (!proxyDiagnostics.includes(message)) proxyDiagnostics.push(message)
  if (proxyDiagnostics.length > MAX_DIAGNOSTICS) proxyDiagnostics.splice(0, proxyDiagnostics.length - MAX_DIAGNOSTICS)
}

/** Bounded, redacted proxy diagnostics surfaced by dsh_browser_doctor. */
export function webFetchProxyDiagnostics(): readonly string[] {
  return [...proxyDiagnostics]
}

function proxyOrigin(value: string, label: string): URL {
  let url: URL
  try { url = new URL(value) } catch { throw new ProxyResolutionError(`${label} cannot be parsed as a proxy origin`, 'invalid') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ProxyResolutionError(`${label} must use http/https, got ${url.protocol}`, 'invalid')
  if (url.username !== '' || url.password !== '') throw new ProxyResolutionError(`${label} must not embed credentials; use an unauthenticated proxy or local authenticated relay`, 'invalid')
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') throw new ProxyResolutionError(`${label} must be an origin such as http://proxy.example:8080`, 'invalid')
  return url
}

async function proxySpec(value: string, source: ProxySpec['source'], label: string): Promise<ProxySpec> {
  const url = proxyOrigin(value, label)
  let addresses
  const lookupHost = url.hostname.replace(/^\[|\]$/g, '')
  try { addresses = await lookup(lookupHost, { all: true, verbatim: true }) } catch (error) {
    throw new ProxyResolutionError(`DNS lookup failed for configured proxy ${lookupHost}: ${error instanceof Error ? error.message : String(error)}`, 'network')
  }
  if (addresses.length === 0) throw new ProxyResolutionError(`DNS returned no address for configured proxy ${url.hostname}`, 'network')
  return { url, addresses, source }
}

function ipv4Bytes(ip: string): number[] | undefined {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return undefined
  return parts
}

function ipv6Bytes(ip: string): number[] | undefined {
  const zoneless = ip.toLowerCase().split('%', 1)[0]
  const halves = zoneless.split('::')
  if (halves.length > 2) return undefined
  const parseGroup = (group: string): number[] | undefined => {
    if (/^[0-9a-f]{1,4}$/.test(group)) {
      const value = parseInt(group, 16)
      return [value >> 8, value & 255]
    }
    const ipv4 = ipv4Bytes(group)
    return ipv4
  }
  const parseHalf = (half: string): number[] | undefined => {
    if (half === '') return []
    const bytes: number[] = []
    for (const part of half.split(':')) {
      const parsed = parseGroup(part)
      if (parsed === undefined) return undefined
      bytes.push(...parsed)
    }
    return bytes
  }
  const left = parseHalf(halves[0])
  const right = parseHalf(halves[1] ?? '')
  if (left === undefined || right === undefined) return undefined
  if (halves.length === 1) return left.length === 16 ? left : undefined
  const missing = 16 - left.length - right.length
  if (missing < 2) return undefined
  return [...left, ...Array(missing).fill(0), ...right]
}

function ipBytes(ip: string): number[] | undefined {
  const bare = ip.replace(/^\[|\]$/g, '').toLowerCase()
  if (isIP(bare) === 4) return ipv4Bytes(bare)
  if (isIP(bare) === 6) return ipv6Bytes(bare)
  return undefined
}

function cidrContains(ip: string, cidr: string): boolean {
  const [rawNetwork, bitsText] = cidr.split('/')
  const networkParts = rawNetwork.split('.')
  const network = networkParts.length > 1 && networkParts.length < 4 && networkParts.every(part => /^\d+$/.test(part))
    ? [...networkParts, ...Array(4 - networkParts.length).fill('0')].join('.')
    : rawNetwork
  const bits = Number(bitsText)
  const ipValue = ipBytes(ip)
  const networkValue = ipBytes(network)
  if (ipValue === undefined || networkValue === undefined || ipValue.length !== networkValue.length || !Number.isInteger(bits)) return false
  if (bits < 0 || bits > ipValue.length * 8) return false
  for (let bit = 0; bit < bits; bit += 1) {
    const index = Math.floor(bit / 8)
    const mask = 1 << (7 - (bit % 8))
    if ((ipValue[index] & mask) !== (networkValue[index] & mask)) return false
  }
  return true
}

function splitBypassEntry(raw: string): { host: string; port?: number } {
  let entry = raw.trim().toLowerCase()
  entry = entry.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  if (entry.startsWith('[')) {
    const end = entry.indexOf(']')
    if (end >= 0) {
      const host = entry.slice(1, end)
      const rest = entry.slice(end + 1)
      const port = /^:\d+$/.test(rest) ? Number(rest.slice(1)) : undefined
      return { host, ...(port === undefined ? {} : { port }) }
    }
  }
  const colon = entry.lastIndexOf(':')
  if (colon > 0 && entry.indexOf(':') === colon && /^\d+$/.test(entry.slice(colon + 1))) {
    return { host: entry.slice(0, colon), port: Number(entry.slice(colon + 1)) }
  }
  return { host: entry }
}

/** Whether one NO_PROXY/bypass-list value exempts this target host and port. */
export function noProxyMatches(hostname: string, port: number | undefined, value: string | undefined): boolean {
  if (value === undefined || value.trim() === '') return false
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  for (const rawEntry of value.split(/[\s,;]+/)) {
    if (rawEntry.trim() === '') continue
    if (rawEntry.trim() === '*') return true
    const entry = splitBypassEntry(rawEntry)
    if (entry.host === '') continue
    if (entry.port !== undefined && entry.port !== port) continue
    const normalized = entry.host.replace(/\.$/, '')
    if (normalized.includes('/') && cidrContains(host, normalized)) return true
    if (normalized === '<local>' && (host === 'localhost' || (!host.includes('.') && isIP(host) === 0))) return true
    if (normalized.startsWith('*.') && (host === normalized.slice(2) || host.endsWith(`.${normalized.slice(2)}`))) return true
    if (host === normalized || host === normalized.replace(/^\./, '')) return true
    if (normalized.startsWith('.')) {
      if (host.endsWith(normalized)) return true
    } else if (isIP(normalized) === 0 && host.endsWith(`.${normalized}`)) return true
  }
  return false
}

function environmentProxy(target: URL, env: NodeJS.ProcessEnv): { value: string; noProxy?: string } | undefined {
  const upper = target.protocol === 'https:' ? env.HTTPS_PROXY : env.HTTP_PROXY
  const lower = target.protocol === 'https:' ? env.https_proxy : env.http_proxy
  const value = upper ?? lower
  if (value === undefined || value.trim() === '') return undefined
  return { value: value.trim(), noProxy: env.NO_PROXY ?? env.no_proxy }
}

async function commandOutput(command: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const result = await execFileAsync(command, [...args], { timeout: 900, windowsHide: true, maxBuffer: 64 * 1024 })
    return String(result.stdout)
  } catch { return undefined }
}

function unquoteGsettings(value: string | undefined): string {
  return (value ?? '').trim().replace(/^'|'$/g, '')
}

async function linuxSystemProxy(target: URL): Promise<{ value: string; noProxy?: string } | undefined> {
  if (process.env.XDG_CURRENT_DESKTOP === undefined && process.env.DESKTOP_SESSION === undefined) return undefined
  const mode = unquoteGsettings(await commandOutput('gsettings', ['get', 'org.gnome.system.proxy', 'mode']))
  if (mode !== 'manual') return undefined
  const readProxy = async (scheme: string): Promise<{ host: string; port: number }> => {
    const host = unquoteGsettings(await commandOutput('gsettings', ['get', `org.gnome.system.proxy.${scheme}`, 'host']))
    const port = Number(unquoteGsettings(await commandOutput('gsettings', ['get', `org.gnome.system.proxy.${scheme}`, 'port'])))
    return { host, port }
  }
  const usable = (proxy: { host: string; port: number }): boolean => proxy.host !== '' && Number.isInteger(proxy.port) && proxy.port > 0 && proxy.port <= 65535
  let proxy = await readProxy(target.protocol === 'https:' ? 'https' : 'http')
  if (!usable(proxy) && target.protocol === 'https:') proxy = await readProxy('http')
  if (!usable(proxy)) return undefined
  const { host, port } = proxy
  const ignoreText = await commandOutput('gsettings', ['get', 'org.gnome.system.proxy', 'ignore-hosts'])
  const ignore = ignoreText === undefined ? undefined : [...ignoreText.matchAll(/'([^']+)'/g)].map(match => match[1]).join(',')
  return { value: `http://${host}:${port}`, ...(ignore === undefined || ignore === '' ? {} : { noProxy: ignore }) }
}

function scutilProxy(output: string, target: URL): { value: string; noProxy?: string } | undefined {
  const scalar = (key: string): string | undefined => new RegExp(`^\\s*${key} : (.+)$`, 'm').exec(output)?.[1]?.trim()
  const https = target.protocol === 'https:'
  const enabled = scalar(https ? 'HTTPSEnable' : 'HTTPEnable') === '1'
  if (!enabled) return undefined
  const host = scalar(https ? 'HTTPSProxy' : 'HTTPProxy')
  const port = Number(scalar(https ? 'HTTPSPort' : 'HTTPPort'))
  if (host === undefined || host === '' || !Number.isInteger(port) || port <= 0 || port > 65535) return undefined
  const exceptions = [...output.matchAll(/^\s*\d+ : (.+)$/gm)].map(match => match[1].trim()).filter(item => item !== '')
  if (scalar('ExcludeSimpleHostnames') === '1' && !exceptions.includes('<local>')) exceptions.push('<local>')
  return { value: `http://${host}:${port}`, ...(exceptions.length === 0 ? {} : { noProxy: exceptions.join(',') }) }
}

async function macSystemProxy(target: URL): Promise<{ value: string; noProxy?: string } | undefined> {
  const output = await commandOutput('scutil', ['--proxy'])
  return output === undefined ? undefined : scutilProxy(output, target)
}

function parseWindowsProxyServer(value: string, target: URL): string | undefined {
  const rows = value.split(';').map(row => row.trim()).filter(row => row !== '')
  if (rows.length === 0) return undefined
  if (!rows.some(row => row.includes('='))) return rows[0]
  const wanted = target.protocol === 'https:' ? 'https' : 'http'
  for (const row of rows) {
    const [scheme, server] = row.split('=', 2)
    if (scheme.trim().toLowerCase() === wanted && server !== undefined && server.trim() !== '') return server.trim()
  }
  return undefined
}

async function windowsSystemProxy(target: URL): Promise<{ value: string; noProxy?: string } | undefined> {
  const output = await commandOutput('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'])
  if (output === undefined) return undefined
  const value = (key: string): string | undefined => new RegExp(`^\\s*${key}\\s+REG_[A-Z_]+\\s+(.+)$`, 'im').exec(output)?.[1]?.trim()
  if (Number(value('ProxyEnable') ?? '0') !== 1) return undefined
  const server = parseWindowsProxyServer(value('ProxyServer') ?? '', target)
  if (server === undefined) return undefined
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(server) ? server : `http://${server}`
  return { value: withScheme, ...(value('ProxyOverride') === undefined ? {} : { noProxy: value('ProxyOverride') }) }
}

const SYSTEM_PROXY_TTL_MS = 30_000
let systemProxyCache: { expires: number; key: string; value?: { value: string; noProxy?: string } } | undefined

async function systemProxy(target: URL): Promise<{ value: string; noProxy?: string } | undefined> {
  if (process.env.DSH_BROWSER_DISABLE_SYSTEM_PROXY === '1') return undefined
  const key = target.protocol
  const now = Date.now()
  if (systemProxyCache !== undefined && systemProxyCache.key === key && systemProxyCache.expires > now) return systemProxyCache.value
  const value = process.platform === 'darwin'
    ? await macSystemProxy(target)
    : process.platform === 'win32'
      ? await windowsSystemProxy(target)
      : await linuxSystemProxy(target)
  systemProxyCache = { expires: now + SYSTEM_PROXY_TTL_MS, key, value }
  return value
}

/** Test hook: process proxy settings are process-global, while the OS probe cache is module-global. */
export function clearWebFetchProxyCacheForTests(): void {
  systemProxyCache = undefined
}

/**
 * Resolve the proxy for one target URL. An explicit operator value wins. Environment and OS
 * candidates honor their bypass lists; malformed inherited candidates are diagnosed and skipped,
 * while syntactically valid candidates fail closed if DNS or the proxy itself is unreachable.
 */
export async function resolveWebFetchProxy(target: URL, explicit: string | undefined): Promise<ProxySpec | undefined> {
  const port = target.port === '' ? (target.protocol === 'https:' ? 443 : 80) : Number(target.port)
  if (explicit !== undefined && explicit !== '') return await proxySpec(explicit, 'operator', 'webFetchProxyUrl')
  const environment = environmentProxy(target, process.env)
  if (environment !== undefined) {
    if (noProxyMatches(target.hostname, port, environment.noProxy)) return undefined
    try { return await proxySpec(environment.value, 'environment', target.protocol === 'https:' ? 'HTTPS_PROXY' : 'HTTP_PROXY') } catch (error) {
      if (error instanceof ProxyResolutionError && error.kind === 'invalid') {
        noteDiagnostic(`${target.protocol} inherited proxy ignored: ${error.message}`)
        return undefined
      }
      throw error
    }
  }
  const system = await systemProxy(target)
  if (system !== undefined) {
    if (noProxyMatches(target.hostname, port, system.noProxy)) return undefined
    try { return await proxySpec(system.value, 'system', 'system proxy') } catch (error) {
      if (error instanceof ProxyResolutionError && error.kind === 'invalid') {
        noteDiagnostic(`${target.protocol} system proxy ignored: ${error.message}`)
        return undefined
      }
      throw error
    }
  }
  return undefined
}
