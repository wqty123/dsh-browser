/** State transitions for the built-in browser's in-page find bar. */

export interface FindBarState {
  readonly open: boolean
  readonly query: string
  readonly matches: number
  readonly activeMatch: number
}

export const EMPTY_FIND_STATE: FindBarState = { open: false, query: '', matches: 0, activeMatch: 0 }

/** Open the bar, preserving an existing query just as browser find bars do. */
export function openFind(state: FindBarState): FindBarState {
  return { ...state, open: true }
}

/** A new query clears stale match counts until Chromium reports fresh ones. */
export function queryFind(state: FindBarState, query: string): FindBarState {
  return { ...state, open: true, query, matches: 0, activeMatch: 0 }
}

/** Fold one Electron found-in-page result into the visible counter. */
export function findResult(state: FindBarState, result: { matches?: unknown; activeMatchOrdinal?: unknown }): FindBarState {
  const matches = typeof result.matches === 'number' && Number.isFinite(result.matches) ? Math.max(0, Math.floor(result.matches)) : state.matches
  const active = typeof result.activeMatchOrdinal === 'number' && Number.isFinite(result.activeMatchOrdinal)
    ? Math.max(0, Math.floor(result.activeMatchOrdinal))
    : matches === 0 ? 0 : Math.max(1, state.activeMatch)
  return { ...state, matches, activeMatch: Math.min(active, matches) }
}

/** Options for one Chromium find request. */
export function findInPageOptions(backward = false, findNext = false): { forward: boolean; findNext?: true } {
  // Electron 44 treats an explicit `findNext: false` as "do not start a new
  // search" rather than as the default value, so omit the key on a fresh query.
  return { forward: !backward, ...(findNext ? { findNext: true as const } : {}) }
}

/** Closing clears the search and its selection state. */
export function closeFind(): FindBarState {
  return EMPTY_FIND_STATE
}
