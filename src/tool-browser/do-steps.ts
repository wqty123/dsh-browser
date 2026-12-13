/**
 * Pure normalization helpers for dsh_browser_do batch steps.
 * @module dsh-browser/tool-browser/do-steps
 */

export interface BatchTarget {
  readonly by?: 'css' | 'text' | 'xpath'
  readonly value?: string
  readonly index?: number
  readonly ref?: unknown
}

/** Resolve a batch target: a string is visible text; an object passes through. */
export function asTarget(value: unknown): BatchTarget | undefined {
  if (typeof value === 'string' && value !== '') return { by: 'text', value }
  if (value !== null && typeof value === 'object') {
    const raw = value as { by?: unknown; value?: unknown; index?: unknown; ref?: unknown }
    if (raw.ref !== undefined) return { ref: raw.ref }
    if (typeof raw.value === 'string' && raw.value !== '') {
      const by = raw.by === 'css' || raw.by === 'xpath' || raw.by === 'text' ? raw.by : 'text'
      return { by, value: raw.value, ...typeof raw.index === 'number' ? { index: raw.index } : {} }
    }
  }
  return undefined
}

/** Normalize the canonical action form and the legacy action aliases into the one-key batch forms. */
export function canonicalBatchStep(raw: Record<string, unknown>): Record<string, unknown> {
  const action = typeof raw.action === 'string' ? raw.action : ''
  if (action === '') return raw
  const target = raw.target
  if (action === 'open') return { open: { url: raw.url ?? raw.value } }
  if (action === 'click' || action === 'tap') return { tap: { target } }
  if (action === 'input') return { input: { target, text: raw.text ?? raw.value, mode: raw.mode, selectSuggestion: raw.selectSuggestion, submit: raw.submit, checked: raw.checked, optionValue: raw.optionValue, optionText: raw.optionText, optionIndex: raw.optionIndex } }
  if (action === 'select') return { select: { target, optionValue: raw.optionValue ?? raw.value, optionText: raw.optionText, optionIndex: raw.optionIndex } }
  if (action === 'clear') return { clear: { target } }
  if (action === 'fill' || action === 'set_value') return { field: { target, text: raw.text ?? raw.value } }
  if (action === 'type') return { type: { target, text: raw.text ?? raw.value } }
  if (action === 'key' || action === 'press') return { key: { key: raw.key ?? raw.value } }
  if (action === 'scroll') return { scroll: { deltaY: raw.deltaY } }
  if (action === 'back' || action === 'forward' || action === 'refresh') return { [action]: {} }
  if (action === 'sleep') return { sleep_ms: { ms: raw.ms } }
  if (action === 'wait_text' || action === 'wait_gone') return { [action]: { text: raw.text ?? raw.value } }
  if (action === 'wait_url') return { wait_url: { url: raw.url ?? raw.value } }
  if (action === 'wait_idle') return { wait_idle: {} }
  if (action === 'wait_js') return { wait_js: { script: raw.script ?? raw.js, ...raw.intervalMs !== undefined ? { intervalMs: raw.intervalMs } : {} } }
  if (action === 'eval') return { eval: { script: raw.script ?? raw.js } }
  if (action === 'check') {
    if (raw.target !== undefined || raw.checked !== undefined) return { check: { target, checked: raw.checked } }
    return { check: { ...raw.selector !== undefined ? { selector: raw.selector } : {}, ...raw.text !== undefined ? { text: raw.text } : {}, ...raw.url !== undefined ? { url: raw.url } : {}, ...raw.js !== undefined ? { js: raw.js } : {} } }
  }
  if (action === 'snapshot') return { snapshot: {} }
  return raw
}

/** Whether one normalized step resolves its target through the bounded snapshot/a11y ref generation. */
export function usesRefTarget(step: Record<string, unknown>, kind: string): boolean {
  if (!['tap', 'input', 'select', 'clear', 'field', 'type', 'check'].includes(kind)) return false
  const value = step[kind]
  const nestedTarget = (value as { target?: unknown } | undefined)?.target
  const rawTarget = kind === 'tap' || kind === 'clear' ? nestedTarget ?? value : nestedTarget
  return asTarget(rawTarget)?.ref !== undefined
}
