/**
 * Optional, task-scoped dynamic DOM/observation pruning (Prune4Web-style).
 *
 * Operates as a pure, carrier-agnostic filter over already-captured snapshot
 * elements or accessibility nodes. Static viewport-first observations remain
 * the default whenever `query` is omitted, and serve as an automatic fallback
 * whenever a query matches zero controls (for example, icon-only or synonym
 * labels such as `"Ship it"` / `"LGTM"` for query `"approve change"`).
 *
 * Original `ref` numbers are never renumbered so downstream action targets
 * continue to resolve against the underlying observation baseline.
 * @module dsh-browser/tool-browser/observation-prune
 */

export const DEFAULT_PRUNE_THRESHOLD = 2.0

export interface PrunableSnapshotElement {
  readonly ref: number
  readonly kind: string
  readonly label: string
  readonly selector?: string
  readonly observationInView?: boolean
  readonly observationLandmark?: string
  readonly observationChrome?: boolean
}

export interface PrunableA11yNode {
  readonly ref: number
  readonly role: string
  readonly name: string
  readonly value?: string | null
  readonly tag?: string
  readonly selector?: string
  readonly observationInView?: boolean
  readonly observationLandmark?: string
  readonly observationChrome?: boolean
}

export interface PruneOptions {
  /** Minimum score required to retain a control when a query is active. */
  readonly threshold?: number
  /** Retain active dialog/portal controls even without literal keyword overlap. */
  readonly keepDialogs?: boolean
  /** Retain active combobox/listbox controls even without literal keyword overlap. */
  readonly keepComboboxes?: boolean
}

export interface PruneResult<T> {
  readonly items: readonly T[]
  readonly pruned: boolean
  readonly fallback: boolean
  readonly omittedCount: number
  /** Kept refs for `rememberObservationRefs(..., cited)`; undefined when unpruned or on fallback. */
  readonly cited?: ReadonlySet<number>
  readonly note?: string
}

const TOKEN_SPLIT_RE = /[^\p{L}\p{N}]+/gu
const PRIMARY_INPUT_KINDS = new Set(['input', 'textarea', 'select', 'textbox', 'searchbox'])
const DIALOG_HINT_RE = /\bdialog\b|\bmodal\b|\bportal\b/iu

/** Split a task query into unique lowercased tokens (length >= 2, Unicode-aware). */
export function tokenizeQuery(query: string): string[] {
  if (typeof query !== 'string' || query.trim() === '') return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of query.toLowerCase().split(TOKEN_SPLIT_RE)) {
    if (part.length < 2 || seen.has(part)) continue
    seen.add(part)
    out.push(part)
  }
  return out
}

function countTokenHits(blob: string, tokens: readonly string[]): number {
  let hits = 0
  for (const token of tokens) {
    if (blob.includes(token)) hits += 1
  }
  return hits
}

function scoreCommon(
  blob: string,
  tokens: readonly string[],
  meta: {
    readonly isDialog: boolean
    readonly isCombobox: boolean
    readonly isOption: boolean
    readonly isPrimaryInput: boolean
    readonly inView?: boolean
    readonly isChrome?: boolean
    readonly keepDialogs: boolean
    readonly keepComboboxes: boolean
  },
): number {
  const hits = countTokenHits(blob, tokens)
  let score = hits * 3.0
  if (meta.keepDialogs && meta.isDialog) score += 4.5
  if (meta.keepComboboxes && meta.isCombobox) score += 3.0
  if (meta.isOption && hits > 0) score += 2.5
  if (meta.isPrimaryInput) score += 1.2
  // Soft penalties discourage off-screen/chrome noise without hiding explicit keyword matches.
  if (meta.inView === false && !meta.isDialog && !meta.isCombobox) score -= 2.0
  if (meta.isChrome === true && hits === 0 && !meta.isDialog && !meta.isCombobox) score -= 2.0
  return score
}

/** Score a snapshot element against tokenized sub-task keywords and structural cues. */
export function scoreSnapshotElement(
  el: PrunableSnapshotElement,
  tokens: readonly string[],
  options: PruneOptions = {},
): number {
  const selector = el.selector ?? ''
  const blob = `${el.label} ${el.kind} ${selector}`.toLowerCase()
  const isDialog = el.observationLandmark === 'dialog' || DIALOG_HINT_RE.test(selector)
  const isCombobox = el.kind === 'select' || /\b(?:combobox|listbox)\b/iu.test(selector)
  const isOption = /\boption\b/iu.test(selector)
  return scoreCommon(blob, tokens, {
    isDialog,
    isCombobox,
    isOption,
    isPrimaryInput: PRIMARY_INPUT_KINDS.has(el.kind),
    inView: el.observationInView,
    isChrome: el.observationChrome,
    keepDialogs: options.keepDialogs !== false,
    keepComboboxes: options.keepComboboxes !== false,
  })
}

/** Score an accessibility tree node against tokenized sub-task keywords and structural cues. */
export function scoreA11yNode(
  node: PrunableA11yNode,
  tokens: readonly string[],
  options: PruneOptions = {},
): number {
  const selector = node.selector ?? ''
  const value = typeof node.value === 'string' ? node.value : ''
  const blob = `${node.name} ${value} ${node.role} ${node.tag ?? ''} ${selector}`.toLowerCase()
  const isDialog = node.observationLandmark === 'dialog' || node.role === 'dialog' || DIALOG_HINT_RE.test(selector)
  const isCombobox = node.role === 'combobox' || node.role === 'listbox'
  const isOption = node.role === 'option'
  return scoreCommon(blob, tokens, {
    isDialog,
    isCombobox,
    isOption,
    isPrimaryInput: PRIMARY_INPUT_KINDS.has(node.role),
    inView: node.observationInView,
    isChrome: node.observationChrome,
    keepDialogs: options.keepDialogs !== false,
    keepComboboxes: options.keepComboboxes !== false,
  })
}

function applyPrune<T extends { readonly ref: number }>(
  items: readonly T[],
  query: string,
  scorer: (item: T, tokens: readonly string[], options: PruneOptions) => number,
  options: PruneOptions = {},
): PruneResult<T> {
  const tokens = tokenizeQuery(query)
  if (tokens.length === 0 || items.length === 0) {
    return { items, pruned: false, fallback: false, omittedCount: 0 }
  }
  const threshold = options.threshold ?? DEFAULT_PRUNE_THRESHOLD
  const kept: T[] = []
  let sawLiteralMatch = false
  for (const item of items) {
    const score = scorer(item, tokens, options)
    if (score < threshold) continue
    kept.push(item)
    // Dialog/combobox context is useful once something matches, but it is not itself
    // a query match. Comparing against the empty-token score separates literal hits
    // from structural retention so context alone cannot suppress the safe fallback.
    if (!sawLiteralMatch && score > scorer(item, [], options)) sawLiteralMatch = true
  }
  // Safe fallback for icon-only or synonym controls that share zero literal query tokens.
  if (!sawLiteralMatch) {
    return {
      items,
      pruned: false,
      fallback: true,
      omittedCount: 0,
      note: `dynamic query "${query.trim()}" matched no controls (possible icon-only or synonym label); fell back to full static observation`,
    }
  }
  const omittedCount = items.length - kept.length
  const cited = new Set(kept.map(item => item.ref))
  return {
    items: kept,
    pruned: omittedCount > 0,
    fallback: false,
    omittedCount,
    cited,
    ...omittedCount > 0
      ? { note: `dynamically pruned by query "${query.trim()}" (${kept.length} of ${items.length} kept; ${omittedCount} omitted; omit query to view full static observation)` }
      : {},
  }
}

/**
 * Filter snapshot elements for a task query while preserving original `ref`s.
 * Falls back to the full static list if zero elements clear the threshold.
 */
export function pruneSnapshotElements<T extends PrunableSnapshotElement>(
  elements: readonly T[],
  query: string,
  options: PruneOptions = {},
): PruneResult<T> {
  return applyPrune(elements, query, scoreSnapshotElement, options)
}

/**
 * Filter accessibility nodes for a task query while preserving original `ref`s.
 * Falls back to the full static list if zero nodes clear the threshold.
 */
export function pruneA11yNodes<T extends PrunableA11yNode>(
  nodes: readonly T[],
  query: string,
  options: PruneOptions = {},
): PruneResult<T> {
  return applyPrune(nodes, query, scoreA11yNode, options)
}
