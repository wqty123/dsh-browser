/**
 * Page-context authenticated JSON fetch lane.
 * @module dsh-browser/tool-browser/tools-fetch-json
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { assertAllowed, agentOf, taskKey, ensureSession, type ToolScope, type ToolDefinition } from './state.ts'
import { pageOperationValue } from './probe-client.ts'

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

const isReadMethod = (method: unknown): boolean => method === undefined || /^(GET|HEAD)$/i.test(String(method))

/** Define the page-context fetch_json tool. */
export function fetchJsonTools(scope: ToolScope): ToolDefinition[] {
  const { ctx, state, timeoutMs } = scope
  return [defineTool({
    name: 'dsh_browser_fetch_json',
    description: 'Fetch JSON through the current page, using that page origin and same-origin cookies. This is authenticated page-context access, not neutral internet access: CORS, CSP connect-src, mixed-content rules, service workers and redirects apply; prefer dsh_browser_web_fetch for public URLs that do not need the site login state. GET/HEAD are read-only. POST/PUT/PATCH/DELETE may change server state and require allowMutation=true; after timeout or uncertain failure verify server state before retrying. HTTP 4xx/5xx responses are returned as evidence instead of thrown when they are valid HTTP responses.',
    parameters: {
      url: { type: 'string', required: true, description: 'Absolute, or relative to the current page. Cross-origin requests may be blocked by CORS/CSP even when the URL is valid.' },
      method: { type: 'string', enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'], description: 'HTTP method (default GET).' },
      headers: { type: 'object', additionalProperties: true, description: 'Request headers as string values; non-string values are rejected.' },
      body: { type: 'string', description: 'Request body (e.g. JSON.stringify(payload)).' },
      allowMutation: { type: 'boolean', description: 'Required true for POST/PUT/PATCH/DELETE, confirming the task/user authorized a server-state change.' },
      timeoutMs: { type: 'number', description: 'Fetch timeout inside the page (default 15000).' },
      maxBytes: { type: 'number', description: 'Hard response body byte limit (default 1000000, max 10000000).' },
      maxChars: { type: 'number', description: 'Maximum body characters shown inline (default 50000).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          status: { type: 'number', required: true },
          url: { type: 'string', required: true },
          contentType: { type: 'string', required: true },
          bytes: { type: 'number', required: true },
          chars: { type: 'number', required: true },
          truncated: { type: 'boolean', required: true },
          body: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `${String(value.status)} ${String(value.url)} (${String(value.bytes)} bytes, ${String(value.contentType || 'no content-type')})\n${String(value.body)}${value.truncated === true ? `\n(body truncated at ${String(value.body.length)} of ${String(value.chars)} characters — raise maxChars or narrow the API)` : ''}` }],
    },
    timeoutMs,
    isConcurrencySafe: args => isReadMethod(args.method),
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_fetch_json', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      const method = String(args.method ?? 'GET').toUpperCase()
      if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new Error(`fetch_json: invalid_method: unsupported method ${JSON.stringify(method)}`)
      if (!isReadMethod(method) && args.allowMutation !== true) throw new Error('fetch_json: mutation_requires_confirmation: POST/PUT/PATCH/DELETE can change server state; set allowMutation=true only when the user or task explicitly authorizes the operation')
      const headers: Record<string, string> = {}
      for (const [key, raw] of Object.entries(args.headers ?? {})) {
        if (typeof raw !== 'string') throw new Error(`fetch_json: invalid_headers: header ${key} must be a string`)
        headers[key] = raw
      }
      const maxBytes = Math.max(1, Math.min(Number(args.maxBytes ?? 1_000_000), 10_000_000))
      const init = {
        ...method !== 'GET' ? { method } : {},
        ...Object.keys(headers).length > 0 ? { headers } : {},
        ...args.body !== undefined ? { body: args.body } : {},
        timeoutMs: Math.max(1000, Math.min(Number(args.timeoutMs ?? 15_000), timeoutMs)),
        maxBytes,
      }
      const text = await pageOperationValue(browser, session, { operation: 'fetch', url: args.url, init }, exec.signal)
      const out = JSON.parse(text) as { ok: boolean; errorClass?: string; error?: string; status: number; statusText: string; url: string; type: string; bytes: number; chars: number; truncated: boolean; body: string }
      if (out.errorClass !== undefined) throw new Error(`fetch_json: ${out.errorClass}: ${out.error ?? out.statusText ?? evidenceUrl(args.url)}`)
      const limit = Math.max(200, Number(args.maxChars ?? 50_000))
      const truncated = out.body.length > limit
      const body = truncated ? out.body.slice(0, limit) : out.body
      try { JSON.parse(out.body) } catch {
        throw new Error(`fetch_json: non_json: ${out.url || args.url} answered ${out.status} with ${out.type || 'no content type'}, not JSON: ${out.body.slice(0, 200)}`)
      }
      return {
        ok: out.ok,
        status: out.status,
        url: evidenceUrl(out.url || args.url),
        contentType: out.type,
        bytes: out.bytes,
        chars: out.chars,
        truncated,
        body,
      }
    },
  })]
}
