/**
 * Observation-reference cache: the bridge between what snapshot/a11y prints and what actions accept.
 *
 * The cache deliberately lives in the tool layer rather than in page JS. A dsh ref is not a durable DOM
 * identity; it is a citation into the latest observation. Resolving it back to a semantic target keeps the
 * carrier contract unchanged while removing the model-side translation step that caused bench misuse.
 * @module dsh-browser/tool-browser/refs
 */

import type { BrowserElementTarget, BrowserSessionId } from '../browser/types.ts'
import type { PageEpoch } from '../browser/invocation.ts'
import type { ToolBrowserState } from './state.ts'
import { pageOperationValue } from './probe-client.ts'

export interface RefRow {
  readonly ref: number
  readonly kind?: string
  readonly role?: string
  readonly label?: string
  readonly name?: string
  readonly selector?: string
  readonly frame?: boolean
  readonly rootIndex?: number
  readonly frameTargetId?: string
  readonly frameId?: string
  readonly frameOrigin?: string
  readonly backendNodeId?: number
  readonly closedShadow?: boolean
  readonly x?: number
  readonly y?: number
}

export type RefTarget = {
  readonly by: 'css' | 'text' | 'xpath'
  readonly value: string
  readonly index?: number
  readonly rootIndex?: number
  readonly frameTargetId?: string
  readonly frameId?: string
  readonly frameOrigin?: string
  readonly backendNodeId?: number
  readonly closedShadow?: boolean
  readonly x?: number
  readonly y?: number
}

/** Copy internal observation-only target evidence across tool-layer target reconstruction. */
export function targetInternalFields(target: { readonly rootIndex?: number; readonly frameTargetId?: string; readonly frameId?: string; readonly frameOrigin?: string; readonly backendNodeId?: number; readonly closedShadow?: boolean }): Partial<BrowserElementTarget> {
  return {
    ...target.rootIndex !== undefined ? { rootIndex: target.rootIndex } : {},
    ...target.frameTargetId !== undefined ? { frameTargetId: target.frameTargetId } : {},
    ...target.frameId !== undefined ? { frameId: target.frameId } : {},
    ...target.frameOrigin !== undefined ? { frameOrigin: target.frameOrigin } : {},
    ...target.backendNodeId !== undefined ? { backendNodeId: target.backendNodeId } : {},
    ...target.closedShadow !== undefined ? { closedShadow: target.closedShadow } : {},
  }
}

export interface RefEntry {
  readonly url: string
  readonly source: 'snapshot' | 'a11y'
  readonly rows: readonly RefRow[]
  readonly epoch?: PageEpoch
  readonly fingerprint: string
  readonly targets: ReadonlyMap<number, RefTarget>
  readonly createdAt: number
  readonly mutationGeneration?: number
}

function keyFor(task: string, session: BrowserSessionId): string {
  return `${task}\0${String(session)}`
}

function norm(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

function parseRef(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
  if (typeof value !== 'string') return undefined
  let text = value.trim()
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1).trim()
  const match = /^(?:ref\s*=\s*)?@?e?(\d+)$/i.exec(text)
  if (match === null) return undefined
  const ref = Number(match[1])
  return Number.isSafeInteger(ref) && ref > 0 ? ref : undefined
}

function fingerprintRows(rows: readonly RefRow[]): string {
  // FNV-1a over semantic identity, not position/coordinates: enough to make the generation
  // explicit in diagnostics without pretending a hash is a durable DOM handle.
  let hash = 0x811c9dc5
  const text = rows.map(row => `${row.ref}:${row.kind ?? row.role ?? ''}:${norm(row.label ?? row.name)}:${row.selector ?? ''}:${row.frame === true ? 'frame' : 'top'}`).join('\n')
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16)
}


/** Return the latest remembered observation generation for one task/session, when present. */
export function latestObservationRefs(state: ToolBrowserState, task: string, session: BrowserSessionId): RefEntry | undefined {
  return state.observationRefs.get(keyFor(task, session)) as RefEntry | undefined
}

/** Remember the latest snapshot/a11y rows as the only valid ref generation for one task/session. */
export function rememberObservationRefs(
  state: ToolBrowserState,
  task: string,
  session: BrowserSessionId,
  url: string,
  source: 'snapshot' | 'a11y',
  rows: readonly RefRow[],
  epoch?: PageEpoch,
  actionableRefs?: ReadonlySet<number>,
  mutationGeneration?: number,
): void {
  const targets = new Map<number, RefTarget>()
  const occurrences = new Map<string, number>()
  for (const row of rows) {
    const label = norm(row.label ?? row.name)
    const selector = typeof row.selector === 'string' && row.selector !== '' ? row.selector : undefined
    const rootIndex = typeof row.rootIndex === 'number' && Number.isSafeInteger(row.rootIndex) && row.rootIndex >= 0 ? row.rootIndex : undefined
    const frameKey = row.frameTargetId ?? ''
    const backendKey = row.backendNodeId !== undefined ? String(row.backendNodeId) : ''
    const identity = backendKey !== ''
      ? `backend\0${frameKey}\0${backendKey}`
      : selector !== undefined ? `css\0${frameKey}\0${String(rootIndex ?? '')}\0${selector}` : `text\0${frameKey}\0${label}`
    const occurrence = (occurrences.get(identity) ?? 0) + 1
    occurrences.set(identity, occurrence)
    const actionable = actionableRefs === undefined || actionableRefs.has(row.ref)
    const internal = targetInternalFields(row)
    const point = {
      ...typeof row.x === 'number' && Number.isFinite(row.x) ? { x: row.x } : {},
      ...typeof row.y === 'number' && Number.isFinite(row.y) ? { y: row.y } : {},
    }
    if (actionable && row.backendNodeId !== undefined) {
      targets.set(row.ref, { by: 'css', value: selector ?? label ?? '', ...occurrence > 1 ? { index: occurrence - 1 } : {}, ...internal, ...point })
    } else if (actionable && selector !== undefined) {
      targets.set(row.ref, { by: 'css', value: selector, ...occurrence > 1 ? { index: occurrence - 1 } : {}, ...internal, ...point })
    } else if (actionable && label !== '') {
      targets.set(row.ref, { by: 'text', value: label, ...occurrence > 1 ? { index: occurrence - 1 } : {}, ...internal, ...point })
    }
  }
  const cacheKey = keyFor(task, session)
  if (!state.observationRefs.has(cacheKey) && state.observationRefs.size >= 64) {
    const oldest = state.observationRefs.keys().next()
    if (!oldest.done) state.observationRefs.delete(oldest.value)
  }
  state.observationRefs.set(cacheKey, { url, source, rows, ...epoch !== undefined ? { epoch } : {}, fingerprint: fingerprintRows(rows), targets, createdAt: Date.now(), ...mutationGeneration !== undefined ? { mutationGeneration } : {} })
}

/**
 * Resolve a target object that may cite the latest observation by ref.
 *
 * The URL check is intentionally cheap and strict: after navigation an old citation must fail closed.
 * Same-URL DOM replacement is still possible, so the resolved target remains semantic rather than a claim
 * of element identity; actionability and ambiguity are enforced by the normal target resolver.
 */
export async function resolveTargetRef(
  browser: { pageOperation: (...args: never[]) => Promise<unknown>; pageEpoch?: (...args: never[]) => Promise<PageEpoch | undefined> },
  state: ToolBrowserState,
  task: string,
  session: BrowserSessionId,
  target: { readonly by?: unknown; readonly value?: unknown; readonly index?: unknown; readonly ref?: unknown } | undefined,
  signal: AbortSignal | undefined,
  toolName: string,
): Promise<RefTarget | undefined> {
  if (target === undefined) return undefined
  if (target.ref === undefined) {
    if (typeof target.value !== 'string' || target.value === '') throw new Error(`${toolName}: target.value is required unless target.ref cites a snapshot/a11y element`)
    return {
      ...target.by === 'text' || target.by === 'xpath' ? { by: target.by } : { by: 'css' as const },
      value: target.value,
      ...typeof target.index === 'number' ? { index: target.index } : {},
    }
  }
  if (target.value !== undefined || target.by !== undefined) throw new Error(`${toolName}: pass either target.ref or target.by/value, not both`)
  const ref = parseRef(target.ref)
  if (ref === undefined) throw new Error(`${toolName}: target.ref must be a positive snapshot/a11y ref such as 3, "e3", "ref=e3", "@3" or "[ref=3]"`)
  const cacheKey = keyFor(task, session)
  const entry = state.observationRefs.get(cacheKey) as RefEntry | undefined
  if (entry === undefined) throw new Error(`stale_ref: no snapshot/a11y observation exists for this browser session. Capture a fresh dsh_browser_snapshot or dsh_browser_a11y, then pass one of its refs.`)
  const resolved = entry.targets.get(ref)
  if (resolved === undefined) {
    const max = entry.rows.length === 0 ? 0 : Math.max(...entry.rows.map(row => row.ref))
    throw new Error(`stale_ref: ref ${ref} is not in the latest ${entry.source} (valid refs 1-${max}). Capture a fresh snapshot/a11y or choose one of those refs.`)
  }
  try {
    let current = ''
    let lastMutationAt = 0
    let mutationGeneration = 0
    try {
      const raw = await pageOperationValue(browser as never, session, { operation: 'probe', method: 'summary', args: [] }, signal)
      const summary = JSON.parse(raw) as { url?: unknown; lastMutationAt?: unknown; mutationGeneration?: unknown }
      current = typeof summary.url === 'string' ? summary.url : ''
      lastMutationAt = Number(summary.lastMutationAt ?? 0)
      mutationGeneration = Number(summary.mutationGeneration ?? 0)
      if (current === '') throw new Error('probe summary did not expose a page url')
    } catch (error) {
      // Compatibility carriers and unit seams may expose only the URL operation. Keep ref use possible
      // there, while trusted probes enforce the stronger DOM-mutation evidence above.
      const raw = await pageOperationValue(browser as never, session, { operation: 'url' }, signal)
      current = raw.replace(/^"|"$/g, '')
    }
    if (current !== entry.url) throw new Error(`stale_ref: the page navigated since ${entry.source} refs were captured (${entry.url} -> ${current}). Capture a fresh snapshot/a11y before acting.`)
    if ((entry.mutationGeneration !== undefined && mutationGeneration > entry.mutationGeneration) || (entry.mutationGeneration === undefined && lastMutationAt > entry.createdAt && lastMutationAt !== 0)) {
      throw new Error(`stale_ref: the DOM mutated after ${entry.source} refs were captured. Capture a fresh snapshot/a11y before acting; refs are bounded observation citations, not durable DOM handles.`)
    }
    if (entry.epoch !== undefined && typeof browser.pageEpoch === 'function') {
      const epoch = await browser.pageEpoch(session as never, signal as never)
      if (epoch !== undefined && (epoch.frameId !== entry.epoch.frameId || epoch.loaderId !== entry.epoch.loaderId)) {
        throw new Error(`stale_ref: ref ${ref} is not valid for the current page state. Capture a new snapshot before reusing it.`)
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('stale_ref:')) throw error
    throw new Error(`stale_ref: could not verify the page for ref ${ref}; capture a fresh snapshot/a11y before acting (${error instanceof Error ? error.message : String(error)})`)
  }
  return resolved
}
