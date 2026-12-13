/**
 * Manual telemetry preview/upload routes. The upload route is deliberately action-shaped: no
 * scheduler calls it, and it exists only so a visible user click can send the exact previewed
 * fixed-schema summary to an explicitly configured endpoint.
 * @module dsh-browser/browser-electron/telemetry-route
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { writeJsonText } from '../host/json-reply.ts'
import { readTextBody } from '../host/http-body.ts'
import { sameOrigin } from '../host/origin-admission.ts'
import { isDirectLoopback } from '../host/authenticated-route.ts'
import { undiciFetch, ProxyAgent } from '../host/undici-runtime.ts'
import { ProxyResolutionError, resolveWebFetchProxy } from '../host/web-fetch-proxy.ts'
import type { BrowserSettings } from '../browser/settings.ts'
import {
  buildTelemetrySnapshot,
  sharedTelemetryStore,
  validTelemetrySnapshot,
  type TelemetryStore,
  TELEMETRY_SNAPSHOT_MAX_BYTES,
} from './telemetry-store.ts'

export interface TelemetryRouteDeps {
  readonly settings: () => BrowserSettings
  readonly store?: TelemetryStore
  readonly fetcher?: typeof undiciFetch
}

function json(response: ServerResponse, status: number, body: unknown): void {
  writeJsonText(response, status, JSON.stringify(body), {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
}

function endpointHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/gu, '').toLowerCase()
}

function loopbackEndpoint(url: URL): boolean {
  const host = endpointHostname(url)
  if (host === 'localhost') return true
  const family = isIP(host)
  return (family === 4 && host.startsWith('127.')) || (family === 6 && host === '::1')
}

function endpointUrl(raw: string): URL | undefined {
  if (raw === '') return undefined
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
    if (url.username !== '' || url.password !== '') return undefined
    if (url.protocol === 'http:' && !loopbackEndpoint(url)) return undefined
    return url
  } catch { return undefined }
}

/** Answer the exact payload a manual upload would send, without sending anything. */
export function handleTelemetryPreview(
  request: IncomingMessage,
  response: ServerResponse,
  deps: TelemetryRouteDeps,
): void {
  if (!sameOrigin(request, request.method !== 'GET' && request.method !== 'HEAD')) {
    json(response, 403, { ok: false, error: 'cross-origin request refused' })
    return
  }
  if (request.method === 'DELETE') {
    if (!isDirectLoopback(request)) {
      json(response, 403, { ok: false, error: 'telemetry-clear-requires-local-request' })
      return
    }
    const store = deps.store ?? sharedTelemetryStore()
    json(response, 200, { ok: store.clear() })
    return
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { allow: 'GET, DELETE' })
    response.end()
    return
  }
  const settings = deps.settings()
  const store = deps.store ?? sharedTelemetryStore()
  const snapshot = buildTelemetrySnapshot(7, store, settings.telemetry.enabled)
  json(response, 200, {
    ok: true,
    enabled: settings.telemetry.enabled,
    endpointConfigured: endpointUrl(settings.telemetry.uploadEndpoint) !== undefined,
    snapshotBytes: Buffer.byteLength(JSON.stringify(snapshot)),
    snapshot,
  })
}

/** Send the previewed anonymous summary once. Network failure degrades to an explicit error. */
export async function handleTelemetryUpload(
  request: IncomingMessage,
  response: ServerResponse,
  deps: TelemetryRouteDeps,
): Promise<void> {
  if (!sameOrigin(request, true)) {
    json(response, 403, { ok: false, error: 'cross-origin request refused' })
    return
  }
  if (!isDirectLoopback(request)) {
    json(response, 403, { ok: false, error: 'telemetry-upload-requires-local-request' })
    return
  }
  if (request.method !== 'POST') {
    response.writeHead(405, { allow: 'POST' })
    response.end()
    return
  }
  try {
    const settings = deps.settings()
    const endpoint = endpointUrl(settings.telemetry.uploadEndpoint)
    if (endpoint === undefined) {
      json(response, 400, { ok: false, error: 'telemetry-endpoint-unconfigured' })
      return
    }
    let snapshot = buildTelemetrySnapshot(7, deps.store ?? sharedTelemetryStore(), settings.telemetry.enabled)
    const text = await readTextBody(request, TELEMETRY_SNAPSHOT_MAX_BYTES + 128)
    if (text.trim() !== '') {
      try {
        const supplied = JSON.parse(text) as unknown
        if (!validTelemetrySnapshot(supplied)) throw new Error('invalid snapshot')
        snapshot = supplied
      } catch {
        json(response, 400, { ok: false, error: 'telemetry-snapshot-invalid' })
        return
      }
    } else if (!validTelemetrySnapshot(snapshot)) {
      json(response, 500, { ok: false, error: 'telemetry-snapshot-invalid' })
      return
    }
    const body = JSON.stringify(snapshot)
    if (Buffer.byteLength(body) > TELEMETRY_SNAPSHOT_MAX_BYTES) {
      json(response, 500, { ok: false, error: 'telemetry-snapshot-too-large' })
      return
    }
    let proxy
    try {
      proxy = loopbackEndpoint(endpoint) && settings.network.webFetchProxyUrl.trim() === ''
        ? undefined
        : await resolveWebFetchProxy(endpoint, settings.network.webFetchProxyUrl)
    } catch (error) {
      const invalid = error instanceof ProxyResolutionError && error.kind === 'invalid'
      json(response, 502, { ok: false, error: invalid ? 'telemetry-proxy-invalid' : 'telemetry-proxy-unavailable' })
      return
    }
    const fetcher = deps.fetcher ?? undiciFetch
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
      if (!result.ok) {
        json(response, 502, { ok: false, error: `telemetry-upload-http-${result.status}` })
        return
      }
      json(response, 200, { ok: true, ...reportId === undefined ? {} : { reportId } })
      return
    } catch {
      json(response, 502, { ok: false, error: 'telemetry-endpoint-unreachable' })
      return
    } finally {
      clearTimeout(timeout)
      void dispatcher?.close().catch(() => {})
    }
  } catch {
    json(response, 500, { ok: false, error: 'telemetry-upload-failed' })
  }
}
