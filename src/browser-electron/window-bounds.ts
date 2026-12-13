/** Local persistence and display clamping for built-in Electron window bounds. */

import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { BROWSER_PROFILE_DIR } from '../../assets/browser-policy.mjs'
import { dshHome } from '../host/paths.ts'
import { writeFileAtomic } from '../host/atomic-file.ts'

export interface WindowBoundsState {
  readonly x?: number
  readonly y?: number
  readonly width: number
  readonly height: number
  readonly maximized?: boolean
}

export interface WorkArea {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export const DEFAULT_WINDOW_BOUNDS: WindowBoundsState = { width: 1400, height: 900 }

/** The local bounds file beside the browser profile. */
export function windowBoundsPath(home: string = dshHome()): string {
  return join(home, BROWSER_PROFILE_DIR, 'window-bounds.json')
}

/** Keep a restored rectangle visible inside the matching display's work area. */
export function clampWindowBounds(bounds: WindowBoundsState, workArea: WorkArea): WindowBoundsState {
  const width = Math.max(320, Math.min(Math.floor(bounds.width), Math.floor(workArea.width)))
  const height = Math.max(240, Math.min(Math.floor(bounds.height), Math.floor(workArea.height)))
  const maxX = workArea.x + workArea.width - width
  const maxY = workArea.y + workArea.height - height
  const x = Math.max(workArea.x, Math.min(Math.floor(bounds.x ?? workArea.x), maxX))
  const y = Math.max(workArea.y, Math.min(Math.floor(bounds.y ?? workArea.y), maxY))
  return { x, y, width, height, ...bounds.maximized === true ? { maximized: true } : {} }
}

/** Parse a stored bounds document, rejecting malformed or unusable values. */
export function parseWindowBounds(body: string): WindowBoundsState | undefined {
  try {
    const value = JSON.parse(body) as Partial<Record<keyof WindowBoundsState, unknown>>
    if (typeof value.width !== 'number' || typeof value.height !== 'number' || !Number.isFinite(value.width) || !Number.isFinite(value.height)) return undefined
    if (!(value.width >= 320) || !(value.height >= 240)) return undefined
    const out: { x?: number; y?: number; width: number; height: number; maximized?: boolean } = {
      width: value.width,
      height: value.height,
    }
    if (typeof value.x === 'number' && Number.isFinite(value.x)) out.x = value.x
    if (typeof value.y === 'number' && Number.isFinite(value.y)) out.y = value.y
    if (value.maximized === true) out.maximized = true
    return out
  } catch {
    return undefined
  }
}

/** Load the last saved bounds; corruption and absence both fall back to the default. */
export function loadWindowBounds(file: string = windowBoundsPath()): WindowBoundsState {
  try {
    return parseWindowBounds(readFileSync(file, 'utf8')) ?? DEFAULT_WINDOW_BOUNDS
  } catch {
    return DEFAULT_WINDOW_BOUNDS
  }
}

/** Persist bounds best-effort; window management must never fail because of a preference file. */
export function saveWindowBounds(bounds: WindowBoundsState, file: string = windowBoundsPath()): void {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileAtomic(file, `${JSON.stringify(bounds)}\n`)
  } catch {
    // A preference write is not worth breaking window close or resize.
  }
}
