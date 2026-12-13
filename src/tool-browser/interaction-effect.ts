/**
 * Shared post-action effect receipts and compact observation state for mutating interaction tools.
 * @module dsh-browser/tool-browser/interaction-effect
 */

import { taskKey } from './state.ts'
import { observedEffect } from './probe-client.ts'
import type { JsonValue } from './download-handoff.ts'
import { latestObservationRefs, rememberObservationRefs } from './refs.ts'

type CompactActionRef = {
  readonly ref: number
  readonly kind: string
  readonly label: string
  readonly change: 'new' | 'changed'
  readonly selector?: string
  readonly frame?: boolean
}

function normalizeLabel(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

interface IndexedPriorRow {
  readonly ref: number
  readonly kind?: string
  readonly label: string
  readonly rootIndex?: number
}

function sameRoot(beforeRoot: number | undefined, afterRoot: number | undefined): boolean {
  return !(typeof beforeRoot === 'number' && typeof afterRoot === 'number' && beforeRoot !== afterRoot)
}

/**
 * Return the shared mutating-action receipt plus, when the page observably changed, a small set of
 * new/changed refs. The fresh snapshot is also remembered as the current ref generation; otherwise
 * printing refs in a receipt would invite the model to cite numbers the action tools cannot resolve.
 */
export async function interactionEffect(
  browser: Parameters<typeof observedEffect>[0],
  state: Parameters<typeof latestObservationRefs>[0],
  exec: { agent?: { id?: string } } | undefined,
  session: Parameters<typeof latestObservationRefs>[2],
  before: string | undefined,
  receipt?: { ok?: boolean; action?: string; target?: JsonValue },
  signal?: AbortSignal,
  options?: { forceSnapshot?: boolean },
): Promise<{ ok: boolean } & Record<string, JsonValue>> {
  const effect = await observedEffect(browser, session, before, receipt)
  if ((effect.pageChanged !== true && options?.forceSnapshot !== true) || typeof browser.snapshot !== 'function') return effect
  try {
    const prior = latestObservationRefs(state, taskKey(exec), session)
    const [epoch, snapshot] = await Promise.all([
      browser.pageEpoch === undefined ? Promise.resolve(undefined) : browser.pageEpoch(session, signal).catch(() => undefined),
      browser.snapshot(session, signal),
    ])
    // Keep ref numbers stable for controls that survived the action. Raw snapshots always number
    // rows from 1, so copying those numbers after an insertion would silently reassign a citation the
    // model had already been shown. Surviving rows keep their prior number; genuinely new or
    // post-navigation rows receive numbers above the previous generation's maximum.
    const priorRows = prior?.url === snapshot.url ? prior.rows : []
    const priorBySelector = new Map<string, IndexedPriorRow[]>()
    const priorByNoSelectorLabel = new Map<string, IndexedPriorRow[]>()
    for (const old of priorRows) {
      const indexed: IndexedPriorRow = {
        ref: old.ref,
        ...old.kind === undefined ? {} : { kind: old.kind },
        label: normalizeLabel(old.label ?? old.name),
        ...typeof old.rootIndex === 'number' ? { rootIndex: old.rootIndex } : {},
      }
      if (old.selector !== undefined && old.selector !== '') {
        let bucket = priorBySelector.get(old.selector)
        if (bucket === undefined) { bucket = []; priorBySelector.set(old.selector, bucket) }
        bucket.push(indexed)
      } else {
        let bucket = priorByNoSelectorLabel.get(indexed.label)
        if (bucket === undefined) { bucket = []; priorByNoSelectorLabel.set(indexed.label, bucket) }
        bucket.push(indexed)
      }
    }
    const canUseProviderRefs = prior === undefined || prior.rows.length === 0
    const allocated = new Set<number>()
    let nextRef = Math.max(0, ...((prior?.rows ?? []).map(row => row.ref))) + 1
    const rememberedRows = []
    const allChanges: CompactActionRef[] = []
    for (const row of snapshot.elements) {
      const afterLabel = normalizeLabel(row.label)
      let best: 'same' | 'changed' | 'new' = 'new'
      let matched: { readonly ref: number } | undefined
      if (row.selector !== undefined && row.selector !== '') {
        const candidates = priorBySelector.get(row.selector)
        if (candidates !== undefined) {
          for (const old of candidates) {
            if (!sameRoot(old.rootIndex, row.rootIndex)) continue
            const sameKind = old.kind === undefined || old.kind === row.kind
            if (sameKind && old.label === afterLabel) { best = 'same'; matched = old; break }
            if (matched === undefined) { best = 'changed'; matched = old }
          }
        }
      } else {
        const candidates = priorByNoSelectorLabel.get(afterLabel)
        if (candidates !== undefined) {
          for (const old of candidates) {
            if (!sameRoot(old.rootIndex, row.rootIndex)) continue
            if (old.kind === undefined || old.kind === row.kind) { best = 'same'; matched = old; break }
          }
        }
      }
      let ref = matched !== undefined && !allocated.has(matched.ref) ? matched.ref : (canUseProviderRefs ? row.ref : nextRef)
      if (matched !== undefined && allocated.has(matched.ref)) best = 'new'
      while (allocated.has(ref)) ref += 1
      allocated.add(ref)
      nextRef = Math.max(nextRef, ref + 1)
      const remembered = { ...row, ref }
      rememberedRows.push(remembered)
      if (best === 'same') continue
      allChanges.push({
        ref,
        kind: row.kind,
        label: row.label.slice(0, 80),
        change: best,
        ...row.selector !== undefined && row.selector !== '' ? { selector: row.selector } : {},
        ...row.frame === true ? { frame: true } : {},
      })
    }
    rememberObservationRefs(state, taskKey(exec), session, snapshot.url, 'snapshot', rememberedRows, epoch, undefined, snapshot.mutationGeneration)
    const refs = allChanges.slice(0, 8)
    return {
      ...effect,
      state: {
        refs,
        truncated: snapshot.truncated === true || allChanges.length > refs.length,
      },
    }
  } catch (error) {
    if (signal?.aborted === true || (error instanceof Error && error.name === 'AbortError')) throw error
    return effect
  }
}
