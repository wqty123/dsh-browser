/**
 * Shared fixed-schema snapshot POST. Both the manual upload route and the opt-in automatic
 * error upload send through this one path, so endpoint validation, proxy resolution, size and
 * timeout limits can never drift apart.
 * @module dsh-browser/browser-electron/telemetry-upload
 */
import { isIP } from 'node:net'
import { undiciFetch, ProxyAgent } from '../host/undici-runtime.ts'
import { ProxyResolutionError, resolveWebFetchProxy } from '../host/web-fetch-proxy.ts'
import type { BrowserSettings } from '../browser/settings.ts'
import type { TelemetrySnapshot } from './telemetry-store.ts'
import { TELEMETRY_SNAPSHOT_MAX_BYTES } from './telemetry-store.ts'

function endpointHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/gu, '').toLowerCase()
}

function loopbackEndpoint(url: URL): boolean {
  const host = endpointHostname(url)
  if (host === 'localhost') return true
  const family = isIP(host)
  return (family === 4 && host.startsWith('127.')) || (family === 6 && host === '::1')
}

/** Parse and validate a configured upload endpoint; http is loopback-only, credentials are refused. */
export function telemetryEndpointUrl(raw: string): URL | undefined {
  if (raw === '') return undefined
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
    if (url.username !== '' || url.password !== '') return undefined
    if (url.protocol === 'http:' && !loopbackEndpoint(url)) return undefined
    return url
  } catch { return undefined }
}

export interface TelemetryPostResult {
  readonly ok: boolean
  readonly reportId?: string
  readonly error?: string
}

/** POST one validated fixed-schema snapshot. Never throws: failures degrade to an error token. */
export async function postTelemetrySnapshot(
  settings: BrowserSettings,
  snapshot: TelemetrySnapshot,
  fetcher: typeof undiciFetch = undiciFetch,
): Promise<TelemetryPostResult> {
  const endpoint = telemetryEndpointUrl(settings.telemetry.uploadEndpoint)
  if (endpoint === undefined) return { ok: false, error: 'telemetry-endpoint-unconfigured' }
  const body = JSON.stringify(snapshot)
  if (Buffer.byteLength(body) > TELEMETRY_SNAPSHOT_MAX_BYTES) return { ok: false, error: 'telemetry-snapshot-too-large' }
  let proxy
  try {
    proxy = loopbackEndpoint(endpoint) && settings.network.webFetchProxyUrl.trim() === ''
      ? undefined
      : await resolveWebFetchProxy(endpoint, settings.network.webFetchProxyUrl)
  } catch (error) {
    const invalid = error instanceof ProxyResolutionError && error.kind === 'invalid'
    return { ok: false, error: invalid ? 'telemetry-proxy-invalid' : 'telemetry-proxy-unavailable' }
  }
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 10_000)
  const dispatcher = proxy === undefined ? undefined : new ProxyAgent(proxy.url.toString())
  try {
    const result = await fetcher(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      redirect: 'manual',
      signal: controller.signal,
      ...dispatcher === undefined ? {} : { dispatcher },
    } as Parameters<typeof undiciFetch>[1])
    let reportId: string | undefined
    try {
      const payload = await result.json() as { reportId?: unknown }
      if (typeof payload.reportId === 'string' && /^[A-Za-z0-9_-]{1,100}$/u.test(payload.reportId)) reportId = payload.reportId
    } catch (error) {
      if (controller.signal.aborted) throw error
      /* A report id is diagnostic only; malformed success bodies do not invalidate the upload. */
    }
    if (!result.ok) return { ok: false, error: `telemetry-upload-http-${result.status}` }
    return { ok: true, ...reportId === undefined ? {} : { reportId } }
  } catch {
    return { ok: false, error: 'telemetry-endpoint-unreachable' }
  } finally {
    clearTimeout(timeout)
    void dispatcher?.close().catch(() => {})
  }
}
