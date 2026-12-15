import { codedError } from './errors.ts'

function normalizedChoice(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

interface SuggestionRow {
  readonly label: string
  readonly selector: string
  readonly name: string
  readonly role?: string
  readonly rootIndex?: number
}

/**
 * Fixed infrastructure probe for custom autocomplete widgets that render visible rows without
 * exposing option/menuitem/listitem accessibility nodes. `wanted` arrives as an argument; caller
 * text is never interpolated into trusted script source.
 */
const VISIBLE_SUGGESTION_PROBE = `
(() => {
const needle = String(arguments[0] ?? '').replace(/\\s+/g, ' ').trim().toLowerCase()
const norm = value => String(value ?? '').replace(/\\s+/g, ' ').trim().toLowerCase()
const cssEscape = value => typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(value) : String(value).replace(/[^a-zA-Z0-9_-]/g, ch => '\\\\' + ch)
const selectorFor = el => {
  if (el.id) return '#' + cssEscape(el.id)
  const parts = []
  for (let node = el; node && node.nodeType === 1 && node !== document.body; node = node.parentElement) {
    const tag = node.tagName.toLowerCase()
    const parent = node.parentElement
    if (!parent) break
    const same = [...parent.children].filter(child => child.tagName === node.tagName)
    parts.unshift(tag + (same.length > 1 ? ':nth-of-type(' + (same.indexOf(node) + 1) + ')' : ''))
  }
  return parts.length ? 'body > ' + parts.join(' > ') : ''
}
const visible = el => {
  if (!(el instanceof Element)) return false
  const style = getComputedStyle(el)
  if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0) return false
  const rect = el.getBoundingClientRect()
  if (rect.width < 2 || rect.height < 2) return false
  if (rect.bottom < 0 || rect.right < 0 || rect.top > innerHeight || rect.left > innerWidth) return false
  return true
}
const rows = [...document.querySelectorAll('body *')]
  .filter(el => visible(el) && !el.closest('input,textarea,select,script,style,noscript,[aria-hidden="true"]'))
  .map(el => {
    const rect = el.getBoundingClientRect()
    const label = String(el.innerText ?? el.textContent ?? '').replace(/\\s+/g, ' ').trim()
    return { el, label, name: norm(label), area: rect.width * rect.height, width: rect.width, height: rect.height }
  })
  .filter(row => row.name !== '' && row.name.includes(needle) && row.label.length <= 180 && !(row.width > innerWidth * 0.9 && row.height > innerHeight * 0.5))
const leaves = rows.filter(row => !rows.some(other => other.el !== row.el && row.el.contains(other.el)))
return leaves.slice(0, 30).map(row => ({ label: row.label, selector: selectorFor(row.el) })).filter(row => row.selector !== '')
})()
`

function matchingCandidates(rows: readonly SuggestionRow[], needle: string): readonly SuggestionRow[] {
  const exact = rows.filter(row => row.name === needle)
  const prefix = exact.length > 0 ? exact : rows.filter(row => row.name.startsWith(needle))
  return prefix.length > 0 ? prefix : rows.filter(row => row.name.includes(needle))
}

async function visibleDomRows(browser: never, session: never, wanted: string, signal?: AbortSignal): Promise<readonly SuggestionRow[]> {
  const carrier = browser as {
    execute?: (session: never, request: { script: string; args?: readonly unknown[]; trustedInternal?: boolean; timeoutMs?: number }, signal?: AbortSignal) => Promise<{ ok: true; value: unknown } | { ok: false; exception: string }>
  }
  if (typeof carrier.execute !== 'function') return []
  try {
    const result = await carrier.execute(session, { script: VISIBLE_SUGGESTION_PROBE, args: [wanted], trustedInternal: true, timeoutMs: 5000 }, signal)
    if (result.ok !== true || !Array.isArray(result.value)) return []
    return result.value.flatMap(item => {
      if (typeof item !== 'object' || item === null) return []
      const row = item as { label?: unknown; selector?: unknown }
      if (typeof row.label !== 'string' || typeof row.selector !== 'string' || row.selector === '') return []
      return [{ label: row.label, selector: row.selector, name: normalizedChoice(row.label) }]
    })
  } catch {
    return []
  }
}

/** Choose one visible autocomplete suggestion after typeahead input; ambiguity and absence fail closed. */
export async function selectAutocompleteSuggestion(browser: never, session: never, wanted: string, signal?: AbortSignal): Promise<{ label: string; selector: string }> {
  await new Promise(resolve => setTimeout(resolve, 150))
  const tree = await (browser as { a11y: (session: never, request: { maxNodes: number }, signal?: AbortSignal) => Promise<{ nodes: Array<{ role?: unknown; name?: unknown; selector?: unknown; states?: unknown; rootIndex?: unknown }> }> }).a11y(session, { maxNodes: 800 }, signal)
  const needle = normalizedChoice(wanted)
  const rows = tree.nodes.filter(node => {
    const role = String(node.role ?? '')
    const name = normalizedChoice(node.name)
    const enabled = !Array.isArray(node.states) || !node.states.includes('disabled')
    return enabled && name !== '' && typeof node.selector === 'string' && node.selector !== '' && ['option', 'menuitem', 'menuitemradio', 'menuitemcheckbox', 'listitem', 'gridcell'].includes(role)
  }).map(node => ({ label: String(node.name ?? ''), selector: String(node.selector), name: normalizedChoice(node.name), role: String(node.role ?? ''), ...typeof node.rootIndex === 'number' ? { rootIndex: node.rootIndex } : {} }))
  let candidates = matchingCandidates(rows, needle)
  let choice = candidates[0]
  if (candidates.length === 0) {
    const domRows = await visibleDomRows(browser, session, wanted, signal)
    candidates = matchingCandidates(domRows, needle)
    choice = candidates[0]
  }
  if (candidates.length === 0) throw codedError(`dsh_browser_input:suggestion_not_found: typed text was inserted, but no visible autocomplete suggestion matched ${JSON.stringify(wanted)}; re-observe the suggestions and choose explicitly`, 'BROWSER_TYPE_SUGGESTION_NOT_FOUND', 'not_found')
  if (candidates.length !== 1 || choice === undefined) throw codedError(`dsh_browser_input:ambiguous: typed text was inserted, but ${candidates.length} visible autocomplete suggestions match ${JSON.stringify(wanted)}; re-observe and pass a more specific suggestion`, 'BROWSER_TYPE_SUGGESTION_AMBIGUOUS', 'ambiguous')
  await (browser as { click: (session: never, request: { target: { by: 'css'; value: string; rootIndex?: number } }, signal?: AbortSignal) => Promise<void> }).click(session, { target: { by: 'css', value: choice.selector, ...choice.rootIndex !== undefined ? { rootIndex: choice.rootIndex } : {} } }, signal)
  return { label: choice.label, selector: choice.selector }
}
