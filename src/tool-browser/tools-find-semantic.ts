/**
 * Semantic visible-control lookup for dsh_browser_find.
 * @module dsh-browser/tool-browser/tools-find-semantic
 */

import { agentOf, ensureSession, taskKey, type ToolBrowserState } from './state.ts'
import { installProbe, pageOperationValue, probe, type ProbeRow } from './probe-client.ts'
import { rememberObservationRefs } from './refs.ts'
import { codedError } from './errors.ts'

type Browser = Parameters<typeof ensureSession>[0]
type Exec = { agent?: { id?: string }; signal?: AbortSignal }

/** Run the natural-language locate probe and project it into the unified find result. */
export async function semanticFind(browser: Browser, state: ToolBrowserState, args: { description?: unknown; text?: unknown; limit?: unknown }, exec: Exec) {
  const description = typeof args.description === 'string' && args.description !== '' ? args.description : typeof args.text === 'string' ? args.text : ''
  if (description === '') throw codedError('dsh_browser_find:invalid_input: mode semantic needs a non-empty description', 'BROWSER_FIND_INVALID_INPUT', 'invalid_input')
  const requestedLimit = Number(args.limit ?? 5)
  const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(10, Math.floor(requestedLimit))) : 5
  const session = await ensureSession(browser, state, taskKey(exec), agentOf(exec))
  await installProbe(browser, session, exec.signal)
  const result = await probe<{ status?: string; confidence?: number; candidates?: ProbeRow[]; evidence?: unknown[] }>(browser, session, 'locate', [description, limit], exec.signal)
  const candidates = (result.candidates ?? []).map((candidate, index) => ({ ...candidate, ref: index + 1 }) as ProbeRow & { ref: number })
  const epoch = browser.pageEpoch === undefined ? undefined : await browser.pageEpoch(session, exec.signal).catch(() => undefined)
  let url = epoch?.url ?? ''
  if (url === '') try { url = String(await pageOperationValue(browser, session, { operation: 'url' }, exec.signal)).replace(/^"|"$/g, '') } catch { url = '' }
  const generation = url === '' ? undefined : await probe<{ mutationGeneration?: number }>(browser, session, 'summary', [], exec.signal).then(summary => Number.isFinite(Number(summary.mutationGeneration)) ? Number(summary.mutationGeneration) : undefined, () => undefined)
  if (url !== '') rememberObservationRefs(state, taskKey(exec), session, url, 'snapshot', candidates.map(candidate => ({ ref: Number(candidate.ref), kind: 'control', label: String(candidate.targetText ?? candidate.described ?? ''), ...typeof candidate.selector === 'string' && candidate.selector !== '' ? { selector: candidate.selector } : {}, ...typeof candidate.rootIndex === 'number' && candidate.rootIndex > 0 ? { rootIndex: candidate.rootIndex } : {} })), epoch, undefined, generation)
  const confidence = Number(result.confidence ?? 0)
  const hits = candidates.map(candidate => ({
    ...candidate,
    role: candidate.role ?? 'control',
    name: candidate.name ?? candidate.targetText ?? candidate.described ?? '',
    context: candidate.context ?? candidate.described ?? '',
    x: candidate.x ?? 0,
    y: candidate.y ?? 0,
    ...candidate.confidence !== undefined ? { confidence: candidate.confidence } : candidate.score !== undefined ? { confidence: candidate.score } : confidence > 0 ? { confidence } : {},
  }))
  return {
    count: hits.length,
    hits,
    status: String(result.status ?? 'not_visible'),
    confidence,
    candidates,
    evidence: (result.evidence ?? []) as string[],
  }
}
