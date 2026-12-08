/**
 * Download handoff planner and host-tool executor adapter.
 *
 * The browser carrier owns writing the local file; this module owns the separate operator-configured
 * handoff to another tool. Keeping the DSH executor-version adaptation here gives the download tool
 * one narrow seam instead of embedding transport archaeology in its handler.
 * @module dsh-browser/tool-browser/download-handoff
 */

import { statSync } from 'node:fs'
import type { RuntimePreferencesSnapshot } from '../compat/contracts.ts'
import { truncateCodepoints } from './unicode-text.ts'

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

export interface DownloadHandoffPlan {
  readonly tool: string
  readonly args: Record<string, string>
  readonly onFail: 'keep-local' | 'stop'
}

export interface DownloadHandoffExecution {
  readonly signal?: AbortSignal
  readonly agent?: unknown
  readonly rootCallId?: unknown
  readonly token?: unknown
  readonly toolSet?: unknown
  deferContext?(context: unknown): void
  concludeTurn?(): void
}

export interface DownloadHandoffOutcome {
  readonly handoff?: { readonly tool: string; readonly result: string; readonly value: JsonValue }
  readonly remoteError?: string
  readonly remoteResult?: { readonly tool: string; readonly value: JsonValue }
}

interface ToolsExecutorService {
  execute?(input: unknown): Promise<unknown>
  readonly setExecutor?: unknown
  readonly setRoot?: unknown
}

/** Decide where a saved file goes next; an empty tool means local-only, exactly the original behavior. */
export function planDownloadHandoff(
  url: string,
  path: string,
  delivery: RuntimePreferencesSnapshot['delivery'] | undefined,
): DownloadHandoffPlan | undefined {
  if (delivery === undefined) return undefined
  let host = ''
  try { host = new URL(url).hostname.toLowerCase() } catch { host = '' }
  const override = host === '' ? undefined : (delivery.sites[host] ?? delivery.sites['*'])
  const tool = override ?? delivery.tool
  if (typeof tool !== 'string' || tool.trim() === '') return undefined
  const name = path.split(/[\\/]/).pop() ?? path
  const size = (() => { try { return String(statSync(path).size) } catch { return '' } })()
  const args: Record<string, string> = {}
  for (const [key, value] of Object.entries(delivery.args)) {
    args[key] = String(value).split('{path}').join(path).split('{name}').join(name).split('{size}').join(size)
  }
  if (Object.keys(args).length === 0) args.file_path = path
  return { tool: tool.trim(), args, onFail: delivery.onFail }
}

/** Execute one configured handoff through the host tools service, adapting the supported executor shapes. */
export async function executeDownloadHandoff(
  service: ToolsExecutorService | undefined,
  plan: DownloadHandoffPlan,
  exec: DownloadHandoffExecution,
  localPath: string,
): Promise<DownloadHandoffOutcome> {
  let remoteValue: JsonValue | undefined
  try {
    if (service?.execute === undefined) throw new Error('the tools service is not available on this surface')
    if (plan.tool === 'dsh_browser_download') throw new Error('the delivery tool must be a different tool from dsh_browser_download')
    exec.signal?.throwIfAborted()
    const callId = 'handoff-' + globalThis.crypto.randomUUID()
    // Alpha.3 keeps the batch API while replacing executor selection with root registries; earlier
    // runtimes accept one parsed call. Choose once before dispatch so retry cannot upload twice.
    const batched = typeof service.setExecutor === 'function' || typeof service.setRoot === 'function'
    const answer = await service.execute(batched ? {
      calls: [{ type: 'tool-call', id: callId, name: plan.tool, arguments: JSON.stringify(plan.args) }],
      agent: exec.agent,
      toolSet: exec.toolSet,
      signal: exec.signal,
    } : {
      callId,
      rootCallId: exec.rootCallId,
      parent: exec.token,
      name: plan.tool,
      arguments: plan.args,
      agent: exec.agent,
      signal: exec.signal,
    })
    let outcome = answer
    let concluded = false
    if (batched) {
      const batch = answer as { results?: { callId?: string; result?: unknown }[]; additionalContexts?: unknown[]; concluded?: boolean } | null
      if (!Array.isArray(batch?.results) || batch.results.length !== 1 || batch.results[0]?.callId !== callId) {
        throw new Error('the delivery executor returned no matching tool result')
      }
      for (const context of batch.additionalContexts ?? []) exec.deferContext?.(context)
      concluded = batch.concluded === true
      outcome = batch.results[0].result
    }
    const settled = outcome as { value?: JsonValue; additionalContexts?: unknown[]; concludesTurn?: boolean } | null
    remoteValue = settled?.value
    const summary = summariseToolResult(outcome)
    if (!batched) {
      for (const context of settled?.additionalContexts ?? []) exec.deferContext?.(context)
      concluded = settled?.concludesTurn === true
    }
    if (concluded) exec.concludeTurn?.()
    return { handoff: { tool: plan.tool, result: summary, value: remoteValue ?? null } }
  } catch (error) {
    exec.signal?.throwIfAborted()
    const reason = error instanceof Error ? error.message : String(error)
    if (plan.onFail === 'stop') throw new Error(`dsh_browser_download: saved to ${localPath} locally, but the handoff to "${plan.tool}" failed: ${reason}`)
    return {
      remoteError: plan.tool + ': ' + reason,
      ...remoteValue === undefined ? {} : { remoteResult: { tool: plan.tool, value: remoteValue } },
    }
  }
}

/** Check the canonical outcome before describing a completed delivery. */
function summariseToolResult(answer: unknown): string {
  const outcome = answer as { isError?: boolean; value?: unknown; error?: { message?: string }; content?: { text?: string }[] } | null
  if (outcome === null || typeof outcome !== 'object' || typeof outcome.isError !== 'boolean') {
    throw new Error('the delivery executor returned an invalid tool result')
  }
  if (outcome.isError) {
    throw new Error(outcome.error?.message || outcome.content?.map(block => block.text ?? '').join(' ') || 'the delivery tool failed')
  }
  if (!('value' in outcome)) throw new Error('the delivery executor returned an invalid tool result')
  const failure = deliveryFailure(outcome.value)
  if (failure !== undefined) throw new Error(failure)
  const text = typeof outcome.value === 'string' ? outcome.value : JSON.stringify(outcome.value)
  return truncateCodepoints(text, 200, '…')
}

/** Read explicit failure markers in common MCP structured or JSON text responses. */
function deliveryFailure(value: unknown): string | undefined {
  const object = (candidate: unknown): Record<string, unknown> | undefined => {
    if (typeof candidate === 'string') {
      try { candidate = JSON.parse(candidate) } catch { return undefined }
    }
    return candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)
      ? candidate as Record<string, unknown> : undefined
  }
  const response = object(value)
  if (response === undefined) return undefined
  const blocks = Array.isArray(response.content) ? response.content : []
  const candidates = [
    response,
    object(response.structuredContent),
    ...blocks.map(block => {
      const content = object(block)
      return content?.type === 'text' ? object(content.text) : undefined
    }),
  ]
  for (const candidate of candidates) {
    if (candidate === undefined) continue
    if (candidate.isError !== true && candidate.ok !== false && candidate.success !== false
      && candidate.status !== 'error' && candidate.status !== 'failed') continue
    const error = object(candidate.error)
    const detail = [candidate.message, candidate.error, error?.message].find(item => typeof item === 'string' && item !== '')
    return typeof detail === 'string' ? detail : 'the delivery tool reported a failed upload'
  }
  return undefined
}
