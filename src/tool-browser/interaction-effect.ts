/**
 * Shared post-action effect receipts and compact observation state for mutating interaction tools.
 * @module dsh-browser/tool-browser/interaction-effect
 */

import { taskKey } from './state.ts'
import { observedEffect, scanProbeRoots } from './probe-client.ts'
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

function sameRowIdentity(before: { readonly kind?: string; readonly role?: string; readonly label?: string; readonly name?: string; readonly selector?: string; readonly rootIndex?: number }, after: { readonly kind: string; readonly label: string; readonly selector?: string; readonly rootIndex?: number }): 'same' | 'changed' | 'new' {
  if (typeof before.rootIndex === 'number' && typeof after.rootIndex === 'number' && before.rootIndex !== after.rootIndex) return 'new'
  const beforeKind = before.kind
  const beforeLabel = String(before.label ?? before.name ?? '').replace(/\s+/g, ' ').trim()
  const afterLabel = after.label.replace(/\s+/g, ' ').trim()
  const sameKind = beforeKind === undefined || beforeKind === after.kind
  if (before.selector !== undefined && before.selector !== '' && after.selector !== undefined && after.selector !== '' && before.selector === after.selector) {
    return sameKind && beforeLabel === afterLabel ? 'same' : 'changed'
  }
  if ((before.selector === undefined || before.selector === '') && (after.selector === undefined || after.selector === '') && sameKind && beforeLabel === afterLabel) return 'same'
  return 'new'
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
  receipt?: { action?: string; target?: JsonValue },
  signal?: AbortSignal,
): Promise<Record<string, JsonValue>> {
  const effect = await observedEffect(browser, session, before, receipt)
  if (effect.pageChanged !== true || typeof browser.snapshot !== 'function') return effect
  try {
    const prior = latestObservationRefs(state, taskKey(exec), session)
    const epoch = browser.pageEpoch === undefined ? undefined : await browser.pageEpoch(session, signal).catch(() => undefined)
    const beforeMutationGeneration = await scanProbeRoots(browser, session, signal)
    const snapshot = await browser.snapshot(session, signal)
    // Keep ref numbers stable for controls that survived the action. Raw snapshots always number
    // rows from 1, so copying those numbers after an insertion would silently reassign a citation the
    // model had already been shown. Surviving rows keep their prior number; genuinely new or
    // post-navigation rows receive numbers above the previous generation's maximum.
    const priorRows = prior?.url === snapshot.url ? prior.rows : []
    const canUseProviderRefs = prior === undefined || prior.rows.length === 0
    const allocated = new Set<number>()
    let nextRef = Math.max(0, ...((prior?.rows ?? []).map(row => row.ref))) + 1
    const rememberedRows = []
    const allChanges: CompactActionRef[] = []
    for (const row of snapshot.elements) {
      let best: 'same' | 'changed' | 'new' = 'new'
      let matched: { readonly ref: number } | undefined
      for (const old of priorRows ?? []) {
        const comparison = sameRowIdentity(old, row)
        if (comparison === 'same') { best = 'same'; matched = old; break }
        if (comparison === 'changed' && matched === undefined) { best = 'changed'; matched = old }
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
    const mutationGeneration = rememberedRows.length === 0 ? undefined : await scanProbeRoots(browser, session, signal)
    if (beforeMutationGeneration !== undefined && mutationGeneration !== undefined && beforeMutationGeneration !== mutationGeneration) throw new Error('stale_observation: the DOM changed while the post-action snapshot was captured; capture a fresh snapshot before acting')
    rememberObservationRefs(state, taskKey(exec), session, snapshot.url, 'snapshot', rememberedRows, epoch, undefined, mutationGeneration)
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
