/**
 * Single-network-request evidence reader.
 * @module dsh-browser/tool-browser/tools-network-request
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { assertAllowed, agentOf, taskKey, ensureSession, type ToolScope, type ToolDefinition } from './state.ts'
import { installProbe, probe, type ProbeRow } from './probe-client.ts'
import type { JsonValue } from './download-handoff.ts'

function compactEntry(row: ProbeRow): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {}
  for (const key of ['sequence', 'kind', 'method', 'status', 'type', 'url', 'finalUrl', 'ms', 'bytes', 'transferSize', 'decodedBytes', 'responseType', 'redirected', 'requestHeadersSnippet', 'responseHeadersSnippet', 'requestBodySnippet', 'responseBodySnippet', 'responseBodyTruncated']) {
    if (row[key] !== undefined && row[key] !== '') out[key] = row[key] as JsonValue
  }
  return out
}

/** Define the numbered network-request detail tool. */
export function networkRequestTools(scope: ToolScope): ToolDefinition[] {
  const { ctx, state, timeoutMs } = scope
  return [defineTool({
    name: 'dsh_browser_network_request',
    description: 'Show details of one network request by the #index printed by dsh_browser_network. Omit part for a compact summary, or read only request-body or response-body. Bodies exist only when captureBodies:true was enabled before that request; they are bounded, redacted snippets, never complete payloads.',
    parameters: {
      index: { type: 'number', required: true, description: 'The # sequence number printed by dsh_browser_network.' },
      part: { type: 'string', enum: ['summary', 'request-headers', 'request-body', 'response-headers', 'response-body'], description: 'Read only this part (default summary).' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          found: { type: 'boolean', required: true },
          entry: { type: 'object', additionalProperties: true },
          reason: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value.found !== true) return [{ type: 'text', text: `Request not found: ${String(value.reason ?? 'unknown')}` }]
        const entry = value.entry as Record<string, unknown>
        const head = `#${String(entry.sequence)} ${String(entry.method)} ${String(entry.status)} ${String(entry.kind)} ${String(entry.url)}`
        const parts = [head]
        if (entry.requestHeadersSnippet !== undefined) parts.push(`request-headers: ${String(entry.requestHeadersSnippet)}`)
        if (entry.responseHeadersSnippet !== undefined) parts.push(`response-headers: ${String(entry.responseHeadersSnippet)}`)
        if (entry.requestBodySnippet !== undefined) parts.push(`request-body: ${String(entry.requestBodySnippet)}`)
        if (entry.responseBodySnippet !== undefined) parts.push(`response-body: ${String(entry.responseBodySnippet)}${entry.responseBodyTruncated === true ? ' …(truncated)' : ''}`)
        if (entry.bodyEvidence === undefined && entry.requestBodySnippet === undefined && entry.responseBodySnippet === undefined) parts.push('bodies: not captured; call dsh_browser_network with captureBodies:true before the request, then retry the action')
        return [{ type: 'text', text: parts.join('\n') }]
      },
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      assertAllowed(state, 'dsh_browser_network_request', taskKey(exec))
      const browser = ctx.get('browser')
      if (browser === undefined) throw new Error('tool-browser: browser service unavailable')
      const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
      await installProbe(browser, session, exec.signal)
      const rows = await probe<ProbeRow[]>(browser, session, 'read', ['network', '', 300], exec.signal)
      const row = rows.find(candidate => Number(candidate.sequence) === Number(args.index))
      if (row === undefined) return { found: false, reason: `no network row #${String(args.index)} in the current page buffer; run dsh_browser_network to list valid indexes` }
      const entry: Record<string, JsonValue> = compactEntry(row)
      if (args.part === 'request-headers') {
        const body = entry.requestHeadersSnippet
        return { found: true, entry: body === undefined ? { sequence: entry.sequence, headerEvidence: 'request headers were not captured' } : { sequence: entry.sequence, requestHeadersSnippet: body } }
      }
      if (args.part === 'response-headers') {
        const body = entry.responseHeadersSnippet
        return { found: true, entry: body === undefined ? { sequence: entry.sequence, headerEvidence: 'response headers were not captured' } : { sequence: entry.sequence, responseHeadersSnippet: body } }
      }
      if (args.part === 'request-body') {
        const body = entry.requestBodySnippet
        return { found: true, entry: body === undefined ? { sequence: entry.sequence, bodyEvidence: 'request body was not captured' } : { sequence: entry.sequence, requestBodySnippet: body } }
      }
      if (args.part === 'response-body') {
        const body = entry.responseBodySnippet
        return { found: true, entry: body === undefined ? { sequence: entry.sequence, bodyEvidence: 'response body was not captured' } : { sequence: entry.sequence, responseBodySnippet: body, responseBodyTruncated: entry.responseBodyTruncated === true } }
      }
      return { found: true, entry }
    },
  })]
}
