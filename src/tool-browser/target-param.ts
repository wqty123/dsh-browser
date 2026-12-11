/**
 * Shared model-facing element target schema.
 * @module dsh-browser/tool-browser/target-param
 */

export const targetParam = {
  type: 'object' as const,
  required: true as const,
  additionalProperties: false as const,
  properties: {
    by: { type: 'string' as const, enum: ['css', 'text', 'xpath'], description: 'Locator kind (default css). text matches visible text or accessible labels, exact first then contains; multiple visible logical matches are refused unless index explicitly chooses one.' },
    value: { type: 'string' as const, description: 'The CSS selector, visible text, or XPath expression. Omit when ref is passed.' },
    index: { type: 'number' as const, description: '0-based index explicitly choosing among multiple matches (CSS/XPath default 0).' },
    ref: { type: 'json' as const, description: 'Element reference printed by the latest dsh_browser_snapshot/a11y/find/locate (for example e3, ref=e3, [ref=3], or 3). Do not combine with by/value.' },
  },
  description: 'Locate the element by snapshot/a11y ref, or css/text/xpath.',
}

/**
 * Read a target's `index`, refusing the values that cannot mean anything.
 *
 * The index is looked up in the page (`els[index] ?? null`), so a negative one — `-1`, the
 * common "give me the last one" shorthand — matches nothing. The page script then treated
 * that as "not on the page yet" and polled for its whole 10s budget before reporting
 * "element not found", which reads like a slow page rather than a bad argument. Refusing it
 * here names the real problem immediately.
 * @param target - the caller's target, or undefined when there is none.
 * @returns the index, or undefined to let the page default to 0.
 */
export function targetIndex(target: { readonly index?: unknown } | undefined): number | undefined {
  const index = target?.index
  if (index === undefined) return undefined
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) {
    throw new Error(`target.index must be a non-negative integer (got ${JSON.stringify(index)}); it is a 0-based position among the matches, and negative values such as -1 match nothing — pass the position you want, or narrow the selector`)
  }
  return index
}

/** Short human-readable echo of an action target for receipt text: the ref, the locator, or the point. */
export function targetEcho(target: unknown, x?: unknown, y?: unknown): string {
  if (target !== null && typeof target === 'object') {
    const row = target as { ref?: unknown; value?: unknown }
    if (row.ref !== undefined) return ` to e${String(row.ref).replace(/^(?:ref=|@?e)/i, '')}`
    if (typeof row.value === 'string' && row.value !== '') return ` to "${row.value.length > 40 ? row.value.slice(0, 40) + '…' : row.value}"`
  }
  if (typeof x === 'number' && typeof y === 'number') return ` at (${x},${y})`
  return ''
}

/** The readback warning for one input action, naming the mismatch class and the no-blind-retry rule. */
export function readbackWarning(mismatch: unknown): string {
  if (mismatch === 'reordered') return ' Readback characters are reordered — focus likely moved while typing; clear the field and re-observe before any retry, and never blind-retype a one-time code (a partial or duplicated code can invalidate it).'
  if (mismatch === 'filtered_or_truncated') return ' Readback is a filtered/truncated form of the value — the page dropped characters; do not re-fill the same value, adjust it to what the page accepts.'
  return ' Readback did not match; re-observe the field before relying on it and do not re-fill blindly.'
}
