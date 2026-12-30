/** Per-origin display preferences for the sidebar browser chrome and guest carriers. */
import { clampZoom, ZOOM_STEP } from '../../browser/zoom-range.ts'

export { MIN_ZOOM, MAX_ZOOM, ZOOM_STEP, clampZoom } from '../../browser/zoom-range.ts'

const STORAGE_KEY = 'dsh-builtin-browser.display-preferences.v1'

export interface OriginDisplayPreference {
  readonly zoom: number
  readonly mobileUa: boolean
}

const DEFAULT_PREFERENCE: OriginDisplayPreference = { zoom: 1, mobileUa: false }

function readPreferences(): Record<string, OriginDisplayPreference> {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
    if (raw === undefined || raw === null || raw === '') return {}
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: Record<string, OriginDisplayPreference> = {}
    for (const [origin, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
      const row = value as { zoom?: unknown; mobileUa?: unknown }
      result[origin] = { zoom: clampZoom(row.zoom), mobileUa: row.mobileUa === true }
    }
    return result
  } catch {
    return {}
  }
}

function writePreferences(preferences: Record<string, OriginDisplayPreference>): void {
  try { globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(preferences)) } catch { /* Private-mode storage may refuse writes. */ }
}

export function originOf(url: string | undefined): string | undefined {
  if (url === undefined) return undefined
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined
  } catch {
    return undefined
  }
}

export function originDisplayPreference(url: string | undefined): OriginDisplayPreference {
  const origin = originOf(url)
  if (origin === undefined) return DEFAULT_PREFERENCE
  return readPreferences()[origin] ?? DEFAULT_PREFERENCE
}

export function writeOriginDisplayPreference(url: string | undefined, patch: Partial<OriginDisplayPreference>): OriginDisplayPreference {
  const origin = originOf(url)
  if (origin === undefined) return DEFAULT_PREFERENCE
  const preferences = readPreferences()
  const current = preferences[origin] ?? DEFAULT_PREFERENCE
  const next = {
    zoom: clampZoom(patch.zoom ?? current.zoom),
    mobileUa: patch.mobileUa ?? current.mobileUa,
  }
  preferences[origin] = next
  writePreferences(preferences)
  return next
}

export function zoomBy(url: string | undefined, direction: 1 | -1): OriginDisplayPreference {
  const current = originDisplayPreference(url)
  return writeOriginDisplayPreference(url, { zoom: clampZoom(current.zoom + direction * ZOOM_STEP) })
}

export const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
export const SIDEBAR_DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
