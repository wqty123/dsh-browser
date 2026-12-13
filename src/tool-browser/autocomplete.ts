import { codedError } from './errors.ts'

function normalizedChoice(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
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
  const matches = rows.filter(row => row.name === needle)
  const pool = matches.length > 0 ? matches : rows.filter(row => row.name.startsWith(needle))
  const candidates = pool.length > 0 ? pool : rows.filter(row => row.name.includes(needle))
  if (candidates.length === 0) throw codedError(`dsh_browser_input:suggestion_not_found: typed text was inserted, but no visible autocomplete suggestion matched ${JSON.stringify(wanted)}; re-observe the suggestions and choose explicitly`, 'BROWSER_TYPE_SUGGESTION_NOT_FOUND', 'not_found')
  if (candidates.length !== 1) throw codedError(`dsh_browser_input:ambiguous: typed text was inserted, but ${candidates.length} visible autocomplete suggestions match ${JSON.stringify(wanted)}; re-observe and pass a more specific suggestion`, 'BROWSER_TYPE_SUGGESTION_AMBIGUOUS', 'ambiguous')
  const choice = candidates[0]
  await (browser as { click: (session: never, request: { target: { by: 'css'; value: string; rootIndex?: number } }, signal?: AbortSignal) => Promise<void> }).click(session, { target: { by: 'css', value: choice.selector, ...choice.rootIndex !== undefined ? { rootIndex: choice.rootIndex } : {} } }, signal)
  return { label: choice.label, selector: choice.selector }
}
