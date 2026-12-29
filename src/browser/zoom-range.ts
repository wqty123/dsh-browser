/** Canonical page zoom range shared by the sidebar browser chrome and the standalone Electron window. */

export const MIN_ZOOM = 0.5
export const MAX_ZOOM = 2
export const ZOOM_STEP = 0.1

/** Clamp one zoom factor to the inclusive 50%–200% range, rounded to whole percent. */
export function clampZoom(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 100) / 100))
}
