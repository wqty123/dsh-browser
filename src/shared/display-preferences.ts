/**
 * The per-origin display preference contract shared by the renderer and the host store.
 *
 * Zoom and mobile layout belong to the origin, not to a tab or a carrier: the sidebar and the
 * standalone window read the same record. Keeping the shape and the origin normalisation in one
 * module stops the two ends from drifting into different keys for the same site.
 * @module dsh-browser/shared/display-preferences
 */
import { clampZoom } from '../browser/zoom-range.ts'

/** What the browser remembers for one origin. */
export interface OriginDisplayPreference {
  readonly zoom: number
  readonly mobileUa: boolean
}

export const DEFAULT_DISPLAY_PREFERENCE: OriginDisplayPreference = { zoom: 1, mobileUa: false }

/**
 * The http(s) origin of a URL or origin string; anything else has no display preference.
 * @param url - a full URL (any path/query/fragment is dropped) or an origin.
 */
export function originOf(url: string | undefined): string | undefined {
  if (url === undefined) return undefined
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined
  } catch {
    return undefined
  }
}

/**
 * Coerce one stored row into a preference. Missing or mistyped fields fall back to defaults,
 * matching how the renderer always tolerated a partially written localStorage entry.
 */
export function displayPreferenceOf(value: unknown): OriginDisplayPreference {
  const row = value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as { zoom?: unknown; mobileUa?: unknown }
    : {}
  return { zoom: clampZoom(row.zoom), mobileUa: row.mobileUa === true }
}
