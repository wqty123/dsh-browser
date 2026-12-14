/**
 * Manual anonymous telemetry sink. This endpoint stores only the fixed aggregate schema after
 * strict unknown-key rejection; it is not a general event ingest API.
 */

const MAX_BODY_BYTES = 32 * 1024
const MAX_UPLOADS_PER_HOUR = 5
const MAX_GLOBAL_UPLOADS_PER_HOUR = 500
const GLOBAL_RATE_LIMIT_KEY = '__global__'
const WINDOW_MS = 60 * 60 * 1000
const REPORT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000
const SCHEMA = 'dsh-browser.telemetry-snapshot/v1'

interface D1RunResult {
  readonly meta?: { readonly changes?: number }
}

interface D1PreparedStatement {
  bind(...args: unknown[]): {
    run(): Promise<D1RunResult>
    first<T>(): Promise<T | undefined>
  }
}

interface D1DatabaseLike {
  prepare(sql: string): D1PreparedStatement
}

interface Env {
  TELEMETRY_DB: D1DatabaseLike
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function token(value: unknown, max = 80): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= max && /^[A-Za-z0-9_.:-]+$/u.test(value)
}

function errorToken(value: unknown): boolean {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,47}$/u.test(value)
}

function finite(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function keysOnly(value: object, allowed: readonly string[]): boolean {
  const set = new Set(allowed)
  return Object.keys(value).every(key => set.has(key))
}

function keysExactly(value: object, allowed: readonly string[]): boolean {
  const keys = Object.keys(value)
  return keys.length === allowed.length && keysOnly(value, allowed)
}

function validTool(value: unknown): boolean {
  return token(value, 100) && /^(?:dsh_browser_|write_artifact|load_tools|code)/u.test(String(value))
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  if (request.body === null) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      throw new Error('payload-too-large')
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

function validSnapshot(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  if (!keysExactly(row, ['schema', 'generatedAt', 'windowDays', 'recordingEnabled', 'pluginVersion', 'carrier', 'surface', 'environment', 'totalCalls', 'okCalls', 'errorCalls', 'rates', 'perTool', 'topErrorCodes', 'topErrorClasses', 'truncated'])) return false
  if (row.schema !== SCHEMA || typeof row.generatedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/u.test(row.generatedAt) || !finite(row.windowDays)
    || typeof row.recordingEnabled !== 'boolean' || !token(row.pluginVersion, 40)
    || !['builtin', 'system', 'mixed', 'unknown'].includes(String(row.carrier))
    || !['core', 'code', 'tools', 'mixed', 'unknown'].includes(String(row.surface))
    || !finite(row.totalCalls) || !finite(row.okCalls) || !finite(row.errorCalls)
    || typeof row.truncated !== 'boolean') return false
  if (typeof row.environment !== 'object' || row.environment === null || Array.isArray(row.environment)) return false
  const env = row.environment as Record<string, unknown>
  if (!keysOnly(env, ['osFamily', 'nodeMajor', 'electronMajor']) || !token(env.osFamily, 32) || !finite(env.nodeMajor)
    || (env.electronMajor !== undefined && !finite(env.electronMajor))) return false
  if (typeof row.rates !== 'object' || row.rates === null || Array.isArray(row.rates)) return false
  const rates = row.rates as Record<string, unknown>
  if (!keysExactly(rates, ['error', 'staleRef', 'repeatedFailure', 'takeover', 'artifactWritten'])
    || Object.values(rates).some(item => !finite(item) || Number(item) > 1)) return false
  if (typeof row.perTool !== 'object' || row.perTool === null || Array.isArray(row.perTool)) return false
  for (const [tool, aggregate] of Object.entries(row.perTool as Record<string, unknown>)) {
    if (!validTool(tool) || typeof aggregate !== 'object' || aggregate === null || Array.isArray(aggregate)) return false
    const stats = aggregate as Record<string, unknown>
    if (!keysExactly(stats, ['total', 'ok', 'error', 'staleRef', 'repeatedFailure', 'takeoverTriggered', 'artifactWritten', 'outputBytes', 'p50Ms', 'p95Ms'])) return false
    if (Object.values(stats).some(item => !finite(item))) return false
  }
  const validRankedRows = (rows: unknown, labelKey: 'code' | 'name'): boolean => {
    if (!Array.isArray(rows) || rows.length > 20) return false
    for (const item of rows) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) return false
      const record = item as Record<string, unknown>
      if (!keysExactly(record, [labelKey, 'count']) || !errorToken(record[labelKey]) || !finite(record.count)) return false
    }
    return true
  }
  if (!validRankedRows(row.topErrorCodes, 'code') || !validRankedRows(row.topErrorClasses, 'name')) return false
  return true
}

async function ipRateLimitKey(ip: string, windowStart: number): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`dsh-browser-telemetry-ip/v1\0${windowStart}\0${ip}`))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

async function uploadWindowCount(db: D1DatabaseLike, key: string, windowStart: number): Promise<number> {
  const row = await db.prepare('SELECT count FROM upload_windows WHERE ip_hash = ? AND window_start = ?')
    .bind(key, windowStart)
    .first<{ count?: number }>()
  return Number(row?.count ?? 0)
}

async function consumeUploadWindow(db: D1DatabaseLike, key: string, windowStart: number, maxUploads: number): Promise<boolean> {
  const updated = await db.prepare('INSERT INTO upload_windows (ip_hash, window_start, count) VALUES (?, ?, 1) ON CONFLICT(ip_hash, window_start) DO UPDATE SET count = count + 1 WHERE count < ?')
    .bind(key, windowStart, maxUploads)
    .run()
  return (updated.meta?.changes ?? 0) > 0
}

async function allowUpload(db: D1DatabaseLike, ip: string): Promise<'ok' | 'ip-rate-limited' | 'global-rate-limited'> {
  const windowStart = Math.floor(Date.now() / WINDOW_MS) * WINDOW_MS
  const key = await ipRateLimitKey(ip, windowStart)
  if ((await uploadWindowCount(db, GLOBAL_RATE_LIMIT_KEY, windowStart)) >= MAX_GLOBAL_UPLOADS_PER_HOUR) return 'global-rate-limited'
  if ((await uploadWindowCount(db, key, windowStart)) >= MAX_UPLOADS_PER_HOUR) return 'ip-rate-limited'
  if (!(await consumeUploadWindow(db, GLOBAL_RATE_LIMIT_KEY, windowStart, MAX_GLOBAL_UPLOADS_PER_HOUR))) return 'global-rate-limited'
  if (!(await consumeUploadWindow(db, key, windowStart, MAX_UPLOADS_PER_HOUR))) return 'ip-rate-limited'
  await db.prepare('DELETE FROM upload_windows WHERE window_start < ?').bind(windowStart - 2 * WINDOW_MS).run()
  return 'ok'
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname !== '/v1/report') return json({ ok: false, error: 'not-found' }, 404)
    if (request.method !== 'POST') return json({ ok: false, error: 'method-not-allowed' }, 405)
    const contentType = request.headers.get('content-type') ?? ''
    if (!contentType.toLowerCase().startsWith('application/json')) return json({ ok: false, error: 'content-type-required' }, 415)
    const length = Number(request.headers.get('content-length') ?? 0)
    if (length > MAX_BODY_BYTES) return json({ ok: false, error: 'payload-too-large' }, 413)
    let text: string
    try { text = await readBoundedText(request, MAX_BODY_BYTES) } catch { return json({ ok: false, error: 'payload-too-large' }, 413) }
    let body: unknown
    try { body = JSON.parse(text) } catch { return json({ ok: false, error: 'invalid-json' }, 400) }
    if (!validSnapshot(body)) return json({ ok: false, error: 'invalid-schema' }, 400)
    const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
    const rateLimit = await allowUpload(env.TELEMETRY_DB, ip)
    if (rateLimit === 'ip-rate-limited') return json({ ok: false, error: 'rate-limited' }, 429)
    if (rateLimit === 'global-rate-limited') return json({ ok: false, error: 'global-rate-limited' }, 503)
    const reportId = crypto.randomUUID()
    const snapshot = body as Record<string, unknown>
    await env.TELEMETRY_DB.prepare('INSERT INTO telemetry_reports (id, received_at, plugin_version, os_family, carrier, surface, window_days, total_calls, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(
        reportId,
        new Date().toISOString(),
        String(snapshot.pluginVersion),
        String((snapshot.environment as Record<string, unknown>).osFamily),
        String(snapshot.carrier),
        String(snapshot.surface),
        Number(snapshot.windowDays),
        Number(snapshot.totalCalls),
        JSON.stringify(snapshot),
      )
      .run()
    await env.TELEMETRY_DB.prepare('DELETE FROM telemetry_reports WHERE received_at < ?')
      .bind(new Date(Date.now() - REPORT_RETENTION_MS).toISOString())
      .run()
    return json({ ok: true, reportId })
  },
}
