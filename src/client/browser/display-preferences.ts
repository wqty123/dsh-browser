/** Per-origin display preferences for the sidebar browser chrome and guest carriers. */
import { DISPLAY_PREFERENCES_ROUTE } from '../../../assets/browser-policy.mjs'
import { clampZoom, ZOOM_STEP } from '../../browser/zoom-range.ts'
import { DEFAULT_DISPLAY_PREFERENCE, displayPreferenceOf, originOf, type OriginDisplayPreference } from '../../shared/display-preferences.ts'

export { MIN_ZOOM, MAX_ZOOM, ZOOM_STEP, clampZoom } from '../../browser/zoom-range.ts'
export { originOf }
export type { OriginDisplayPreference }

/** localStorage mirror: a fallback before hydration and offline, never the source of truth once hydrated. */
const STORAGE_KEY = 'dsh-builtin-browser.display-preferences.v1'

/** Host-held preferences once the route answered; undefined before hydration or without a host route. */
let hostPreferences: Record<string, OriginDisplayPreference> | undefined
let hydrating: Promise<void> | undefined
/** Writes issued while hydration is in flight; re-applied over the fetched snapshot. */
const pendingWrites = new Map<string, OriginDisplayPreference>()
const listeners = new Set<() => void>()

function readLocalPreferences(): Record<string, OriginDisplayPreference> {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
    if (raw === undefined || raw === null || raw === '') return {}
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: Record<string, OriginDisplayPreference> = {}
    for (const [origin, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (originOf(origin) !== origin) continue
      result[origin] = displayPreferenceOf(value)
    }
    return result
  } catch {
    return {}
  }
}

function writeLocalPreferences(preferences: Record<string, OriginDisplayPreference>): void {
  try { globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(preferences)) } catch { /* Private-mode storage may refuse writes. */ }
}

function currentPreferences(): Record<string, OriginDisplayPreference> {
  return hostPreferences ?? readLocalPreferences()
}

function parseHostPreferences(value: unknown): Record<string, OriginDisplayPreference> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const result: Record<string, OriginDisplayPreference> = {}
  for (const [origin, row] of Object.entries(value as Record<string, unknown>)) {
    if (originOf(origin) !== origin) continue
    result[origin] = displayPreferenceOf(row)
  }
  return result
}

function hostRequest(init: RequestInit): Promise<Response | undefined> {
  try {
    if (typeof fetch !== 'function') return Promise.resolve(undefined)
    return fetch(DISPLAY_PREFERENCES_ROUTE, { credentials: 'same-origin', ...init }).catch(() => undefined)
  } catch {
    return Promise.resolve(undefined)
  }
}

function putHostPreference(origin: string, preference: OriginDisplayPreference): void {
  pendingWrites.set(origin, preference)
  void hostRequest({
    method: 'PUT',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ origin, patch: preference }),
  }).then(response => {
    if (response?.ok === true && pendingWrites.get(origin) === preference) pendingWrites.delete(origin)
  })
}

/**
 * Pull the host's preference document once. localStorage entries the host has never seen are
 * migrated (the host is authoritative afterwards); when the route is unavailable, callers keep
 * reading the localStorage mirror exactly as before.
 */
export function hydrateDisplayPreferences(): Promise<void> {
  if (hydrating !== undefined) return hydrating
  hydrating = (async () => {
    const local = readLocalPreferences()
    const response = await hostRequest({
      method: 'GET',
      headers: { accept: 'application/json' },
      cache: 'no-store',
    })
    if (response === undefined || !response.ok) return
    let hostMap: Record<string, OriginDisplayPreference> | undefined
    try {
      const body = await response.json() as { preferences?: unknown }
      hostMap = parseHostPreferences(body?.preferences)
    } catch {
      hostMap = undefined
    }
    if (hostMap === undefined) return
    const migrated: Record<string, OriginDisplayPreference> = {}
    for (const [origin, preference] of Object.entries(local)) {
      if (hostMap[origin] === undefined) migrated[origin] = preference
    }
    const merged: Record<string, OriginDisplayPreference> = { ...hostMap, ...migrated }
    for (const [origin, preference] of pendingWrites) merged[origin] = preference
    hostPreferences = merged
    writeLocalPreferences(merged)
    if (Object.keys(migrated).length > 0) {
      void hostRequest({
        method: 'PUT',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ preferences: migrated }),
      })
    }
    // Writes that raced the GET are already in `merged`; push their host copy again so the host
    // document ends up matching this renderer without blocking hydration on the round trip.
    for (const [origin, preference] of pendingWrites) putHostPreference(origin, preference)
    for (const listener of [...listeners]) {
      try { listener() } catch { /* one bad listener must not block the others */ }
    }
  })()
  return hydrating
}

/** Re-run the UI after host preferences arrive (for example a changed zoom for the current origin). */
export function subscribeDisplayPreferences(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/**
 * Watch one URL's display preference for a React effect: apply the current value, start host
 * hydration, and apply every later host answer. Returns the unsubscribe callback.
 */
export function watchDisplayPreferences(url: string | undefined, apply: (preference: OriginDisplayPreference) => void): () => void {
  apply(originDisplayPreference(url))
  void hydrateDisplayPreferences()
  return subscribeDisplayPreferences(() => { apply(originDisplayPreference(url)) })
}

/** Test seam: forget the hydrated host copy so a test can hydrate from a fresh host answer. */
export function resetDisplayPreferencesForTests(): void {
  hostPreferences = undefined
  hydrating = undefined
  pendingWrites.clear()
  listeners.clear()
}

export function originDisplayPreference(url: string | undefined): OriginDisplayPreference {
  const origin = originOf(url)
  if (origin === undefined) return DEFAULT_DISPLAY_PREFERENCE
  return currentPreferences()[origin] ?? DEFAULT_DISPLAY_PREFERENCE
}

export function writeOriginDisplayPreference(url: string | undefined, patch: Partial<OriginDisplayPreference>): OriginDisplayPreference {
  const origin = originOf(url)
  if (origin === undefined) return DEFAULT_DISPLAY_PREFERENCE
  const preferences = { ...currentPreferences() }
  const current = preferences[origin] ?? DEFAULT_DISPLAY_PREFERENCE
  const next: OriginDisplayPreference = {
    zoom: clampZoom(patch.zoom ?? current.zoom),
    mobileUa: patch.mobileUa ?? current.mobileUa,
  }
  preferences[origin] = next
  if (hostPreferences !== undefined) hostPreferences = preferences
  const local = readLocalPreferences()
  local[origin] = next
  writeLocalPreferences(local)
  putHostPreference(origin, next)
  return next
}

export function zoomBy(url: string | undefined, direction: 1 | -1): OriginDisplayPreference {
  const current = originDisplayPreference(url)
  return writeOriginDisplayPreference(url, { zoom: clampZoom(current.zoom + direction * ZOOM_STEP) })
}

export const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
export const SIDEBAR_DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
