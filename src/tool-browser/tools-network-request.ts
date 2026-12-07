/**
 * Single-network-request evidence reader.
 * @module dsh-browser/tool-browser/tools-network-request
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assertAllowed, agentOf, taskKey, ensureSession, type ToolScope, type ToolDefinition } from './state.ts'
import { installProbe, probe, type ProbeRow } from './probe-client.ts'
import type { JsonValue } from './download-handoff.ts'
import { redactBodyText } from '../browser/body-redaction.ts'
import { workspaceFor } from './tools-web-fetch.ts'

function compactEntry(row: ProbeRow, includeBodies = false): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {}
  for (const key of ['sequence', 'kind', 'method', 'status', 'type', 'url', 'finalUrl', 'ms', 'bytes', 'transferSize', 'decodedBytes', 'responseType', 'redirected', 'requestHeadersSnippet', 'responseHeadersSnippet', 'requestBodySnippet', 'requestBody', 'requestBodyTruncated', 'responseBodySnippet', 'responseBody', 'responseBodyTruncated']) {
    if (row[key] !== undefined && row[key] !== '') {
      out[key] = /(?:request|response)Body(?:Snippet)?$/.test(key) && typeof row[key] === 'string' ? redactBodyText(row[key]) : row[key] as JsonValue
    }
  }
  if (!includeBodies) {
    delete out.requestBody
    delete out.responseBody
  }
  if (out.requestBody !== undefined || out.responseBody !== undefined || out.requestBodySnippet !== undefined || out.responseBodySnippet !== undefined) out.hasBodyCapture = true
  return out
}


async function writeBodyArtifact(ctx: ToolScope['ctx'], exec: Parameters<ToolDefinition['execute']>[1], sequence: unknown, part: string, text: string): Promise<Record<string, JsonValue>> {
  const workspace = await workspaceFor(ctx, exec)
  const directory = join(workspace, '.dsh-browser', 'network')
  await mkdir(directory, { recursive: true })
  const bytes = new TextEncoder().encode(text)
  const artifactPath = join(directory, `request-${String(sequence)}-${part}-${randomUUID()}.txt`)
  await writeFile(artifactPath, bytes)
  return { artifactPath, artifactBytes: bytes.length, artifactSha256: createHash('sha256').update(bytes).digest('hex') }
}

async function bodyEvidence(ctx: ToolScope['ctx'], exec: Parameters<ToolDefinition['execute']>[1], args: Record<string, unknown>, entry: Record<string, JsonValue>, part: 'request-body' | 'response-body'): Promise<Record<string, JsonValue>> {
  const field = part === 'request-body' ? 'requestBody' : 'responseBody'
  const snippetField = part === 'request-body' ? 'requestBodySnippet' : 'responseBodySnippet'
  const truncatedField = part === 'request-body' ? 'requestBodyTruncated' : 'responseBodyTruncated'
  const body = entry[field]
  const snippet = entry[snippetField]
  if (body === undefined && snippet === undefined) return { sequence: entry.sequence, bodyEvidence: `${part.replace('-', ' ')} was not captured` }
  const text = typeof body === 'string' ? body : String(snippet ?? '')
  const limit = part === 'request-body' ? 1_000 : 4_000
  const useArtifact = args.output === 'artifact' || (args.output !== 'inline' && text.length > limit)
  const artifact = useArtifact ? await writeBodyArtifact(ctx, exec, entry.sequence, part, text) : {}
  return {
    sequence: entry.sequence,
    [snippetField]: useArtifact ? text.slice(0, limit) : snippet ?? text.slice(0, limit),
    [truncatedField]: entry[truncatedField] === true,
    bodyCapturedChars: text.length,
    ...useArtifact && text.length > limit ? { omittedChars: text.length - limit } : {},
    ...artifact,
  }
}

/** Define the numbered network-request detail tool. */
export function networkRequestTools(scope: ToolScope): ToolDefinition[] {
  const { ctx, state, timeoutMs } = scope
  return [defineTool({
    name: 'dsh_browser_network_request',
    description: 'Show details of one network request by the #index printed by dsh_browser_network. Omit part for a compact summary, or read only request-headers, request-body, response-headers, or response-body. Bodies exist only when captureBodies:true was enabled before that request; sensitive values are redacted, inline output stays bounded, and larger captured bodies are written as workspace artifacts. Capture is bounded at 8192 request characters and 65536 response bytes with explicit truncation evidence.',
    parameters: {
      index: { type: 'number', required: true, description: 'The # sequence number printed by dsh_browser_network.' },
      part: { type: 'string', enum: ['summary', 'request-headers', 'request-body', 'response-headers', 'response-body'], description: 'Read only this part (default summary).' },
      output: { type: 'string', enum: ['auto', 'inline', 'artifact'], description: 'Body output mode: auto artifacts bodies over the inline preview limit, inline forces bounded preview only, artifact always writes the captured body (default auto).' },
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
        if (entry.artifactPath !== undefined) parts.push(`artifact: ${String(entry.artifactPath)} (${String(entry.artifactBytes)} bytes; read windows with dsh_browser_read_artifact${typeof entry.omittedChars === 'number' ? `, ${String(entry.omittedChars)} chars omitted inline` : ''})`)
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
      const entry: Record<string, JsonValue> = compactEntry(row, args.part === 'request-body' || args.part === 'response-body')
      if (args.part === 'request-headers') {
        const body = entry.requestHeadersSnippet
        return { found: true, entry: body === undefined ? { sequence: entry.sequence, headerEvidence: 'request headers were not captured' } : { sequence: entry.sequence, requestHeadersSnippet: body } }
      }
      if (args.part === 'response-headers') {
        const body = entry.responseHeadersSnippet
        return { found: true, entry: body === undefined ? { sequence: entry.sequence, headerEvidence: 'response headers were not captured' } : { sequence: entry.sequence, responseHeadersSnippet: body } }
      }
      if (args.part === 'request-body') return { found: true, entry: await bodyEvidence(ctx, exec, args as Record<string, unknown>, entry, 'request-body') }
      if (args.part === 'response-body') return { found: true, entry: await bodyEvidence(ctx, exec, args as Record<string, unknown>, entry, 'response-body') }
      return { found: true, entry }
    },
  })]
}
