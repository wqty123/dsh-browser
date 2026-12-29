/**
 * Host-side persistence for per-origin display preferences.
 *
 * The renderer used to keep zoom and mobile layout only in localStorage, which the desktop
 * native host and external providers cannot read. This document is the authoritative copy; the
 * renderer's localStorage entry is a mirror/fallback for the moment before hydration.
 * @module dsh-browser/host/display-preferences-store
 */
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { BROWSER_PROFILE_DIR } from '../../assets/browser-policy.mjs'
import { writeFileAtomic } from './atomic-file.ts'
import { dshHome } from './paths.ts'
import { withSharedFileLockSync } from './shared-file-lock.ts'
import { DEFAULT_DISPLAY_PREFERENCE, displayPreferenceOf, originOf, type OriginDisplayPreference } from '../shared/display-preferences.ts'
import { clampZoom } from '../browser/zoom-range.ts'

/** Oldest origins are dropped once the document grows past this many entries. */
const MAX_ORIGINS = 1000
const DOCUMENT_VERSION = 1

/** Absolute path of the host display-preference document. */
export function displayPreferencesPath(): string {
  return join(dshHome(), BROWSER_PROFILE_DIR, 'display-preferences.json')
}

function parseDocument(raw: string): Record<string, OriginDisplayPreference> {
  let parsed: unknown
  try { parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) } catch { return {} }
  const origins = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as { origins?: unknown }).origins
    : undefined
  if (origins === null || typeof origins !== 'object' || Array.isArray(origins)) return {}
  const result: Record<string, OriginDisplayPreference> = {}
  for (const [origin, row] of Object.entries(origins as Record<string, unknown>)) {
    if (originOf(origin) !== origin) continue
    result[origin] = displayPreferenceOf(row)
  }
  return result
}

function serializeDocument(origins: Record<string, OriginDisplayPreference>): string {
  return `${JSON.stringify({ version: DOCUMENT_VERSION, origins }, null, 2)}\n`
}

/** Validate the keys and value types of one patch before the store accepts it. */
function validatePatch(patch: Record<string, unknown>): { zoom?: number; mobileUa?: boolean } {
  if (Object.keys(patch).some(key => key !== 'zoom' && key !== 'mobileUa')) {
    throw new TypeError('unsupported display preference field')
  }
  const result: { zoom?: number; mobileUa?: boolean } = {}
  if (patch.zoom !== undefined) {
    if (typeof patch.zoom !== 'number' || !Number.isFinite(patch.zoom)) throw new TypeError('zoom must be a finite number')
    result.zoom = clampZoom(patch.zoom)
  }
  if (patch.mobileUa !== undefined) {
    if (typeof patch.mobileUa !== 'boolean') throw new TypeError('mobileUa must be a boolean')
    result.mobileUa = patch.mobileUa
  }
  return result
}

/**
 * File-backed per-origin display preferences. Reads re-stat the file so a write from another
 * process is picked up without a restart; writes commit atomically under the shared cross-process
 * lock used by the other host state documents.
 */
export class DisplayPreferencesStore {
  private readonly file: string
  private cached: Record<string, OriginDisplayPreference> | undefined
  private cachedMtimeMs = -1

  constructor(file: string = displayPreferencesPath()) {
    this.file = file
  }

  /** Path this store reads and writes. */
  path(): string {
    return this.file
  }

  /** All stored preferences, keyed by exact origin. */
  list(): Record<string, OriginDisplayPreference> {
    return { ...this.read() }
  }

  /**
   * Merge one validated patch into an origin.
   * @param originInput - an http(s) origin or URL; paths/queries are dropped.
   * @param patchInput - only `zoom` and `mobileUa` are accepted.
   * @returns the merged preference.
   */
  patch(originInput: string, patchInput: Record<string, unknown>): OriginDisplayPreference {
    const origin = originOf(originInput)
    if (origin === undefined) throw new TypeError('display preferences require an http(s) origin')
    if (patchInput === null || typeof patchInput !== 'object' || Array.isArray(patchInput)) throw new TypeError('patch must be an object')
    const patch = validatePatch(patchInput)
    const preferences = this.read()
    const current = preferences[origin] ?? DEFAULT_DISPLAY_PREFERENCE
    const next: OriginDisplayPreference = {
      zoom: patch.zoom ?? current.zoom,
      mobileUa: patch.mobileUa ?? current.mobileUa,
    }
    preferences[origin] = next
    this.write(preferences)
    return next
  }

  /**
   * Apply a batch of per-origin patches. Used by the renderer's one-time localStorage migration.
   * @param input - `{ [origin]: { zoom?, mobileUa? } }`; every entry must be valid.
   */
  merge(input: unknown): void {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('preferences must be an object')
    const patches: Array<{ origin: string; patch: { zoom?: number; mobileUa?: boolean } }> = []
    for (const [originInput, row] of Object.entries(input as Record<string, unknown>)) {
      const origin = originOf(originInput)
      if (origin === undefined) throw new TypeError(`invalid origin: ${originInput}`)
      if (row === null || typeof row !== 'object' || Array.isArray(row)) throw new TypeError(`invalid preference for ${origin}`)
      patches.push({ origin, patch: validatePatch(row as Record<string, unknown>) })
    }
    if (patches.length === 0) return
    const preferences = this.read()
    for (const { origin, patch } of patches) {
      const current = preferences[origin] ?? DEFAULT_DISPLAY_PREFERENCE
      preferences[origin] = { zoom: patch.zoom ?? current.zoom, mobileUa: patch.mobileUa ?? current.mobileUa }
    }
    this.write(preferences)
  }

  private read(): Record<string, OriginDisplayPreference> {
    let mtimeMs: number
    try {
      mtimeMs = statSync(this.file).mtimeMs
    } catch (error) {
      // Only an absent document means first-run defaults; storage errors do not erase what the
      // operator had already set, so a transient failure leaves the last good cache untouched.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.cached = undefined
        this.cachedMtimeMs = -1
      }
      return {}
    }
    if (this.cached !== undefined && this.cachedMtimeMs === mtimeMs) return { ...this.cached }
    let raw: string
    try { raw = readFileSync(this.file, 'utf8') } catch { return {} }
    const preferences = parseDocument(raw)
    this.cached = preferences
    this.cachedMtimeMs = mtimeMs
    return { ...preferences }
  }

  private write(preferences: Record<string, OriginDisplayPreference>): void {
    const origins = Object.keys(preferences)
    for (const origin of origins.slice(0, Math.max(0, origins.length - MAX_ORIGINS))) delete preferences[origin]
    mkdirSync(dirname(this.file), { recursive: true })
    withSharedFileLockSync(this.file, () => {
      writeFileAtomic(this.file, serializeDocument(preferences))
    })
    this.cached = preferences
    try { this.cachedMtimeMs = statSync(this.file).mtimeMs } catch { this.cachedMtimeMs = -1 }
  }
}
