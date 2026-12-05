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

function sameRowIdentity(before: { readonly kind?: string; readonly role?: string; readonly label?: string; readonly name?: string; readonly selector?: string }, after: { readonly kind: string; readonly label: string; readonly selector?: string }): 'same' | 'changed' | 'new' {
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
    const snapshot = await browser.snapshot(session, signal)
    rememberObservationRefs(state, taskKey(exec), session, snapshot.url, 'snapshot', snapshot.elements, epoch)
    const allChanges: CompactActionRef[] = []
    for (const row of snapshot.elements) {
      let best: 'same' | 'changed' | 'new' = 'new'
      for (const old of prior?.rows ?? []) {
        const comparison = sameRowIdentity(old, row)
        if (comparison === 'same') { best = 'same'; break }
        if (comparison === 'changed') best = 'changed'
      }
      if (best === 'same') continue
      allChanges.push({
        ref: row.ref,
        kind: row.kind,
        label: row.label.slice(0, 80),
        change: best,
        ...row.selector !== undefined && row.selector !== '' ? { selector: row.selector } : {},
        ...row.frame === true ? { frame: true } : {},
      })
    }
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
