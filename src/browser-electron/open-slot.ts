/**
 * The last page a tool opened, shared by the provider and the HTTP surface.
 *
 * The provider instance that runs a tool and the one that answers routes are not guaranteed to be the
 * same object (a surface can be built per context), so an instance field read back `null`. A module-level
 * slot is what both sides can see — and it is what lets the Web sidebar place a tool-opened page with one
 * call instead of a manual address-bar dance.
 * @module dsh-builtin-browser/browser-electron/open-slot
 */

/**
 * The slot lives on \`globalThis\`: the plugin's lib can be imported by more than one module instance in the
 * same process (tools and the HTTP surface), and module-level state is per instance — which read back as
 * \`null\` even after an open.
 */
const SLOT = '__dshBuiltinBrowserLastOpen'
const HOSTS_SLOT = '__dshBuiltinBrowserPanelHosts'
const PANEL_HOST_ACTIVE_MS = 5_000

/**
 * Record an open request.
 * @param url - the page a tool asked to open.
 * @param at - arrival time in epoch milliseconds.
 */
export function setLastOpen(url: string, at: number, owner?: string, surface?: 'panel' | 'builtin'): void {
  (globalThis as unknown as Record<string, unknown>)[SLOT] = { url, at, ...owner === undefined ? {} : { owner }, ...surface === undefined ? {} : { surface } }
}

/**
 * Read the most recent open request.
 * @returns the request, or undefined when nothing was opened since start.
 */
export function getLastOpen(): { readonly url: string; readonly at: number; readonly owner?: string; readonly surface?: 'panel' | 'builtin' } | undefined {
  return (globalThis as unknown as Record<string, { url: string; at: number; owner?: string; surface?: 'panel' | 'builtin' } | undefined>)[SLOT]
}

/**
 * Clear an open record (the client's acknowledgement after placing the sidebar tab).
 *
 * If the “last open” remains forever, refreshing the page or opening DSH in another tab replays it and pulls
 * back the sidebar/page the user already closed. Clearing on acknowledgement makes the record a one-time event.
 * @param at - clear only when the record's arrival time matches; omit to clear unconditionally.
 * @returns whether a record was actually cleared.
 */
export function clearLastOpen(at?: number): boolean {
  const current = getLastOpen()
  if (current === undefined) return false
  if (at !== undefined && current.at !== at) return false
  delete (globalThis as unknown as Record<string, unknown>)[SLOT]
  return true
}

interface PanelHostEntry {
  readonly owner: string
  readonly host: string
  readonly at: number
}

function panelOwner(owner: string | undefined): string {
  const value = (owner ?? '').trim()
  return value.startsWith('session-') ? value.slice('session-'.length) : value
}

/** Remember the Host a connected Web sidebar is actually using, keyed by its conversation. */
export function rememberPanelHost(authority: string | undefined, owner?: string): void {
  if (authority === undefined) return
  let hostname = ''
  try { hostname = new URL('http://' + authority).hostname.toLowerCase().replace(/\.$/u, '') } catch { return }
  if (hostname === '') return
  const key = panelOwner(owner)
  const box = globalThis as unknown as Record<string, PanelHostEntry[]>
  const now = Date.now()
  const entries = [{ owner: key, host: hostname, at: now }, ...(box[HOSTS_SLOT] ?? [])
    .filter(entry => entry.owner !== key || entry.host !== hostname)
    .filter(entry => now - entry.at <= PANEL_HOST_ACTIVE_MS)]
  box[HOSTS_SLOT] = entries.slice(0, 64)
}

/** Active Hosts used by this conversation's connected sidebars, plus the unkeyed host of an older client. */
export function panelHostsForOwner(owner: string | undefined, now = Date.now()): readonly string[] {
  const key = panelOwner(owner)
  const entries = (globalThis as unknown as Record<string, PanelHostEntry[] | undefined>)[HOSTS_SLOT] ?? []
  return Object.freeze([...new Set(entries
    .filter(entry => now - entry.at <= PANEL_HOST_ACTIVE_MS)
    .filter(entry => entry.owner === key || entry.owner === '')
    .map(entry => entry.host))])
}

/** Forget observed sidebar hosts; tests and plugin disposal use this to avoid cross-instance leakage. */
export function clearPanelHosts(): void {
  delete (globalThis as unknown as Record<string, unknown>)[HOSTS_SLOT]
}
