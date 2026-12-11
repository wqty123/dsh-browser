/**
 * Page-context authenticated JSON fetch lane.
 * @module dsh-browser/tool-browser/tools-fetch-json
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assertAllowed, agentOf, taskKey, ensureSession, type ToolScope, type ToolDefinition } from './state.ts'
import { installProbe, pageOperationValue, probe, probeLive, type ProbeRow } from './probe-client.ts'
import { workspaceFor } from './tools-web-fetch.ts'
import { codedError } from './errors.ts'
import type { JsonValue } from './download-handoff.ts'
import { redactBodyText, sensitiveBodyKey } from '../browser/body-redaction.ts'


function fetchJsonCode(kind: string): string {
  return `BROWSER_FETCH_JSON_${kind.replace(/[^a-z0-9]+/gi, '_').toUpperCase()}`
}

function failFetchJson(kind: string, message: string): never {
  throw codedError(`fetch_json: ${kind}: ${message}`, fetchJsonCode(kind), kind)
}

function evidenceUrl(value: unknown): string {
  try {
    const url = new URL(String(value))
    url.username = ''
    url.password = ''
    url.hash = ''
    for (const key of [...url.searchParams.keys()]) url.searchParams.set(key, '[redacted]')
    return url.toString()
  } catch { return String(value) }
}

/** Best-effort network evidence after an uncertain mutation failure. Server state stays explicitly indeterminate. */
async function uncertainMutationEvidence(browser: never, session: never, startedAt: number, requestUrl: string, finalUrl: string, verifyUrl?: string): Promise<string> {
  let explicitRead = ''
  if (verifyUrl !== undefined) {
    try {
      const text = await pageOperationValue(browser, session, { operation: 'fetch', url: verifyUrl, init: { timeoutMs: 5000, maxBytes: 100_000 } })
      const read = JSON.parse(text) as { status?: number; url?: string; body?: string; errorClass?: string; error?: string }
      explicitRead = read.errorClass === undefined
        ? ` Explicit verification read GET ${evidenceUrl(read.url ?? verifyUrl)} answered status ${String(read.status ?? 0)} with body snippet ${JSON.stringify(redactTextSecrets(String(read.body ?? '').slice(0, 500)))}; interpret it before retrying because server state is still not automatically proven.`
        : ` Explicit verification read GET ${evidenceUrl(verifyUrl)} failed (${String(read.errorClass)}: ${redactTextSecrets(String(read.error ?? ''))}); server state remains indeterminate.`
    } catch (error) {
      explicitRead = ` Explicit verification read GET ${evidenceUrl(verifyUrl)} could not run: ${error instanceof Error ? error.message : String(error)}; server state remains indeterminate.`
    }
  }
  try {
    const rows = await probe<ProbeRow[]>(browser, session, 'read', ['network', '', 300])
    const wanted = [finalUrl, requestUrl].filter(Boolean)
    const matches = rows.filter(row => typeof row.url === 'string' && wanted.some(url => {
      const rowUrl = String(row.url)
      return rowUrl === url || rowUrl.endsWith(url) || url.endsWith(rowUrl)
    }))
      .filter(row => typeof row.at !== 'number' || row.at >= startedAt - 1000)
    const latest = matches.at(-1)
    if (latest === undefined) return ' Mutation verification: no matching network row was captured; server state is indeterminate, so verify with an explicit read before retrying.' + explicitRead
    const status = typeof latest.status === 'number' ? ` status ${latest.status}` : ' no final status yet'
    return ` Mutation verification: network row #${String(latest.sequence ?? '?')} ${String(latest.method ?? '')} ${evidenceUrl(latest.url)} has${status}; server state is indeterminate even if the transport later completed, so verify with an explicit read before retrying.` + explicitRead
  } catch {
    return ' Mutation verification: network evidence could not be read; server state is indeterminate, so verify with an explicit read before retrying.' + explicitRead
  }
}



export function redactTextSecrets(value: string): string {
  return redactBodyText(value)
}

export function redactJsonSecrets(value: unknown): { value: unknown; redacted: boolean } {
  if (Array.isArray(value)) {
    let changed = false
    const items = value.map(item => {
      const out = redactJsonSecrets(item)
      changed ||= out.redacted
      return out.value
    })
    return { value: items, redacted: changed }
  }
  if (value !== null && typeof value === 'object') {
    let changed = false
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (sensitiveBodyKey(key)) {
        out[key] = '[redacted]'
        changed ||= item !== '[redacted]'
      } else {
        const nested = redactJsonSecrets(item)
        out[key] = nested.value
        changed ||= nested.redacted
      }
    }
    return { value: out, redacted: changed }
  }
  if (typeof value === 'string') {
    const redacted = redactBodyText(value)
    return { value: redacted, redacted: redacted !== value }
  }
  return { value, redacted: false }
}

const isReadMethod = (method: unknown): boolean => method === undefined || /^(GET|HEAD)$/i.test(String(method))

/** Define the page-context fetch_json tool. */
export function fetchJsonTools(scope: ToolScope): ToolDefinition[] {
  const { ctx, state, timeoutMs } = scope
  return [defineTool({
    name: 'dsh_browser_fetch_json',
    description: 'Fetch JSON through the current page, using that page origin and same-origin cookies. This is authenticated page-context access, not neutral internet access: CORS, CSP connect-src, mixed-content rules, service workers and redirects apply; prefer dsh_browser_web_fetch for public URLs that do not need the site login state. GET/HEAD are read-only. POST/PUT/PATCH/DELETE may change server state and require allowMutation=true; after timeout or uncertain failure verify server state before retrying. HTTP 4xx/5xx responses are returned as evidence instead of thrown when their bodies are valid JSON; HTML or other non-JSON error pages fail as non_json evidence. Failures use stable machine-readable BROWSER_FETCH_JSON_* error codes.',
    parameters: {
      url: { type: 'string', description: 'Absolute, or relative to the current page. Required unless endpoint is passed. Cross-origin requests may be blocked by CORS/CSP even when the URL is valid.' },
      endpoint: { type: 'json', description: 'API endpoint index printed as [#n] by dsh_browser_data_sources. Preferred because it avoids copying sensitive query strings into the model context.' },
      method: { type: 'string', enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'], description: 'HTTP method (default GET).' },
      headers: { type: 'object', additionalProperties: true, description: 'Request headers as string values; non-string values are rejected.' },
      body: { type: 'string', description: 'Request body (e.g. JSON.stringify(payload)).' },
      allowMutation: { type: 'boolean', description: 'Required true for POST/PUT/PATCH/DELETE, confirming the task/user authorized a server-state change.' },
      verifyUrl: { type: 'string', description: 'Optional safe GET URL used only after an uncertain mutation timeout/network failure to gather server-state evidence before the error is returned.' },
      redirect: { type: 'string', enum: ['follow', 'error'], description: 'Redirect handling (default follow). error fails with redirect_blocked instead of silently landing on a login/cross-origin page.' },
      timeoutMs: { type: 'number', description: 'Fetch timeout inside the page (default 15000).' },
      maxBytes: { type: 'number', description: 'Hard response body byte limit (default 1000000, max 10000000).' },
      maxChars: { type: 'number', description: 'Maximum body characters shown inline (default 50000).' },
      includeHeaders: { type: 'boolean', description: 'Include safe/redacted response headers in the structured receipt.' },
      expectJson: { type: 'boolean', description: 'Require the response body to parse as JSON (default true). Set false only to inspect a wrong-content-type error response as evidence.' },
      output: { type: 'string', enum: ['inline', 'artifact'], description: 'inline returns body text; artifact stores the bounded body inside the task workspace and returns its path/hash.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          status: { type: 'number', required: true },
          url: { type: 'string', required: true },
          finalUrl: { type: 'string', required: true },
          transport: { type: 'string', required: true, description: 'Execution transport; page_context means the page itself performed the fetch with its origin and cookies.' },
          contentType: { type: 'string', required: true },
          bytes: { type: 'number', required: true },
          chars: { type: 'number', required: true },
          truncated: { type: 'boolean', required: true },
          body: { type: 'string', required: true },
          bodyText: { type: 'string', required: true },
          json: { type: 'json' },
          errorClass: { type: 'string' },
          headers: { type: 'object', additionalProperties: true },
          artifactPath: { type: 'string' },
          artifactSha256: { type: 'string' },
          statusText: { type: 'string' },
          redirected: { type: 'boolean', description: 'True when the answer came from a different URL than requested (a redirect was followed).' },
          pageOrigin: { type: 'string', description: 'Origin of the page context the fetch ran in.' },
          requestId: { type: 'string', required: true },
          receipt: { type: 'object', additionalProperties: true, required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `${String(value.status)} ${String(value.url)} (${String(value.bytes)} bytes, ${String(value.contentType || 'no content-type')})${typeof value.artifactPath === 'string' ? `\nartifact: ${value.artifactPath} (read windows with dsh_browser_read_artifact)` : ''}\n${String(value.body)}${value.truncated === true ? `\n(body truncated at ${String(value.body.length)} of ${String(value.chars)} characters — raise maxChars or narrow the API)` : ''}` }],
    },
    timeoutMs,
    isConcurrencySafe: args => isReadMethod(args.method),
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_fetch_json', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      if ((args.url === undefined) === (args.endpoint === undefined)) failFetchJson('invalid_target', 'pass exactly one of url or endpoint')
      await installProbe(browser, session, exec.signal)
      let requestUrl = args.url
      if (args.endpoint !== undefined) {
        const sources = await probeLive<{ apis?: ProbeRow[] }>(browser, session, 'dataSources', [], exec.signal)
        const wanted = Number(String(args.endpoint).replace(/^#/, ''))
        const row = (sources.apis ?? []).find(candidate => Number(candidate.endpoint) === wanted)
        if (row === undefined) failFetchJson('invalid_endpoint', `endpoint ${String(args.endpoint)} is not in the latest data_sources; rerun dsh_browser_data_sources`)
        if (typeof row.url !== 'string' || row.url === '') failFetchJson('invalid_endpoint', `endpoint ${String(args.endpoint)} has no fetchable URL`)
        if (row.url.endsWith('…')) failFetchJson('invalid_endpoint', `endpoint ${String(args.endpoint)} URL is too long to replay safely; copy the full URL from page evidence instead`)
        requestUrl = row.url
      }
      if (typeof requestUrl !== 'string' || requestUrl === '') failFetchJson('invalid_url', 'url is empty')
      const method = String(args.method ?? 'GET').toUpperCase()
      if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) failFetchJson('invalid_method', `unsupported method ${JSON.stringify(method)}`)
      if (!isReadMethod(method) && args.allowMutation !== true) failFetchJson('mutation_requires_confirmation', 'POST/PUT/PATCH/DELETE can change server state; set allowMutation=true only when the user or task explicitly authorizes the operation')
      const headers: Record<string, string> = {}
      for (const [key, raw] of Object.entries(args.headers ?? {})) {
        if (typeof raw !== 'string') failFetchJson('invalid_headers', `header ${key} must be a string`)
        headers[key] = raw
      }
      const maxBytes = Math.max(1, Math.min(Number(args.maxBytes ?? 1_000_000), 10_000_000))
      if (args.redirect !== undefined && args.redirect !== 'follow' && args.redirect !== 'error') failFetchJson('invalid_redirect', `unsupported redirect mode ${JSON.stringify(args.redirect)}; redirect must be "follow" or "error"`)
      const init = {
        ...method !== 'GET' ? { method } : {},
        ...Object.keys(headers).length > 0 ? { headers } : {},
        ...args.body !== undefined ? { body: args.body } : {},
        ...args.redirect !== undefined ? { redirect: args.redirect as 'follow' | 'error' } : {},
        timeoutMs: Math.max(1000, Math.min(Number(args.timeoutMs ?? 15_000), timeoutMs)),
        maxBytes,
      }
      const startedAt = Date.now()
      const text = await pageOperationValue(browser, session, { operation: 'fetch', url: requestUrl, init }, exec.signal)
      const out = JSON.parse(text) as { ok: boolean; errorClass?: string; error?: string; status: number; statusText: string; url: string; type: string; bytes: number; chars: number; truncated: boolean; body: string; headers?: Record<string, string>; redirected?: boolean; pageOrigin?: string }
      if (out.errorClass !== undefined) {
        const uncertain = !isReadMethod(method) && /timeout|abort|network_failed|failed/iu.test(out.errorClass)
        const verification = uncertain ? await uncertainMutationEvidence(browser as never, session as never, startedAt, requestUrl, out.url ?? '', typeof args.verifyUrl === 'string' ? args.verifyUrl : undefined) : ''
        failFetchJson(out.errorClass, (out.error ?? out.statusText ?? evidenceUrl(args.url)) + verification)
      }
      let parsedJson = false
      let parsedValue: unknown
      let redactedSecrets = false
      if (!(method === 'HEAD' && out.body === '')) try {
        parsedValue = JSON.parse(out.body)
        parsedJson = true
        const redacted = redactJsonSecrets(parsedValue)
        parsedValue = redacted.value
        redactedSecrets = redacted.redacted
      } catch {
        if (args.expectJson !== false) failFetchJson('non_json', `${out.url || requestUrl} answered ${out.status} with ${out.type || 'no content type'}, not JSON: ${out.body.slice(0, 200)}`)
      }
      const safeBody = redactTextSecrets(parsedJson && redactedSecrets ? JSON.stringify(parsedValue, null, 2) : out.body)
      const limit = Math.max(200, Number(args.maxChars ?? 50_000))
      const truncated = safeBody.length > limit
      const body = truncated ? safeBody.slice(0, limit) : safeBody
      const requestId = `fj${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const receipt = {
        method,
        mutation: !isReadMethod(method),
        durationMs: Date.now() - startedAt,
        timestamp: new Date().toISOString(),
        json: parsedJson,
        redactedSecrets,
      }
      let artifactPath: string | undefined
      let artifactSha256: string | undefined
      if (args.output === 'artifact') {
        const workspace = await workspaceFor(ctx, exec)
        const directory = join(workspace, '.dsh-browser', 'fetch-json')
        await mkdir(directory, { recursive: true })
        const bytes = Buffer.from(safeBody, 'utf8')
        artifactSha256 = createHash('sha256').update(bytes).digest('hex')
        artifactPath = join(directory, `${requestId}.json`)
        await writeFile(artifactPath, bytes)
      }
      return {
        ok: out.ok,
        status: out.status,
        url: evidenceUrl(out.url || requestUrl),
        finalUrl: evidenceUrl(out.url || requestUrl),
        transport: 'page_context',
        contentType: out.type,
        bytes: out.bytes,
        chars: out.chars,
        truncated,
        body: args.output === 'artifact' ? '' : body,
        bodyText: args.output === 'artifact' ? '' : body,
        ...parsedJson ? { json: parsedValue as JsonValue } : {},
        ...out.ok !== true ? { errorClass: 'http_status' } : {},
        statusText: out.statusText ?? '',
        redirected: out.redirected === true,
        ...typeof out.pageOrigin === 'string' && out.pageOrigin !== '' ? { pageOrigin: out.pageOrigin } : {},
        ...args.includeHeaders === true && out.headers !== undefined ? { headers: out.headers } : {},
        ...artifactPath !== undefined ? { artifactPath, artifactSha256 } : {},
        requestId,
        receipt,
      }
    },
  })]
}
