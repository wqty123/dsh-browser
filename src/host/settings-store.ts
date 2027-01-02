/**
 * File-backed persistence for the browser settings contract.
 * @module dsh-browser/host/settings-store
 */

import { lstatSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { writeFileAtomic } from './atomic-file.ts'
import { settingsPath } from '../browser/settings.ts'
import { withSharedFileLockSync } from './shared-file-lock.ts'
import { DEFAULT_SETTINGS, SETTINGS_SCHEMA, SETTINGS_WHEN_UNREADABLE, resolveSettings, settingsSchemaSupported } from '../browser/settings.ts'
import type { BrowserSettings } from '../browser/settings.ts'
export * from '../browser/settings.ts'

/**
 * Parse a settings document envelope. Documents written before versioning have no schema key
 * and are the legacy v0 input of v1; a different schema is unknown rather than reinterpreted.
 */
function parseSettingsDocument(body: string): unknown {
  const parsed = JSON.parse(body) as unknown
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const schema = (parsed as { schema?: unknown }).schema
    if (!settingsSchemaSupported(parsed)) throw new Error('unsupported settings schema')
  }
  return parsed
}

function fileDeclaresUnsupportedSchema(file: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as unknown
    return !settingsSchemaSupported(raw)
  } catch {
    return false
  }
}

/**
 * File-backed settings with an in-memory snapshot. Reads re-stat the file so an
 * edit from another process (or the settings panel writing through a second
 * code path) is picked up without a restart; writes are serialized across local processes and atomic at the
 * file-commit point.
 */
export class SettingsStore {
  private cached: BrowserSettings | undefined
  /** Last observed mtime, used to invalidate the cache on external edits. */
  private cachedMtimeMs = -1
  private readonly file: string
  private readonly log?: (message: string) => void
  constructor(file: string = settingsPath(), log?: (message: string) => void) {
    this.file = file
    this.log = log
  }

  /** Path this store reads and writes. */
  path(): string {
    return this.file
  }

  /** Seed a fresh Desktop install without replacing a saved choice or a concurrent edit. */
  initializeDesktopBrowser(installed: (channel: 'edge' | 'chrome') => boolean): void {
    try {
      if (lstatSync(this.file, { throwIfNoEntry: false })) return
      const channel = (['edge', 'chrome'] as const).find(installed)
      if (!channel) return
      withSharedFileLockSync(this.file, () => {
        if (lstatSync(this.file, { throwIfNoEntry: false })) return
        const browser = { channel, systemProfile: 'user' }
        writeFileAtomic(this.file, JSON.stringify({ schema: SETTINGS_SCHEMA, browser }, null, 2) + '\n')
        this.invalidate()
      })
    } catch (error) {
      this.log?.(`dsh-builtin-browser: could not save the initial browser choice (${String(error)})`)
    }
  }

  /** Drop the cached document so the next read reflects the file committed by another store instance. */
  invalidate(): void {
    this.cached = undefined
    this.cachedMtimeMs = -1
  }

  /**
   * Current settings, re-read when the file changed on disk.
   * @returns the resolved settings document.
   */
  get(): BrowserSettings {
    let mtimeMs = -1
    try {
      // stat directly: existsSync costs about thirteen times what the stat does, and the
      // stat already throws when the file is missing — which the catch below handles.
      mtimeMs = statSync(this.file).mtimeMs
    } catch (error) {
      // Only an absent document means first-run defaults. Access/storage errors do not
      // erase the operator's decisions, even when an earlier read was cached.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.cached = undefined
        this.cachedMtimeMs = -1
        return SETTINGS_WHEN_UNREADABLE
      }
      mtimeMs = -1
    }
    // Return the cache BEFORE reading. The read used to happen first "just in case", which
    // made the cache pointless: every call paid for a synchronous read of the whole file and
    // then discarded it. This is on the path of every tool call that consults a setting, so
    // it was a stat plus a read per call where a single stat will do.
    if (this.cached !== undefined && mtimeMs === this.cachedMtimeMs) return this.cached

    let text: string | undefined
    if (mtimeMs !== -1) {
      try {
        text = readFileSync(this.file, 'utf8')
      } catch {
        // It was there a moment ago (the stat above) and cannot be read now: permissions, a
        // lock, a directory in the way. That is not "no document" — the file is not absent, so
        // what it said is unknown, and unknown resolves to the refusing document.
        this.cached = SETTINGS_WHEN_UNREADABLE
        this.cachedMtimeMs = mtimeMs
        return this.cached
      }
    }
    try {
      // A leading BOM is what ordinary Windows editors (Notepad, PowerShell's
      // `Set-Content -Encoding utf8`) leave behind, and `JSON.parse` rejects it.
      // Without this strip, hand-editing the settings file silently discarded every
      // value in it: the document looked correct, and the plugin quietly ran on
      // defaults — including switches the user had just turned off.
      const body = text?.replace(/^\uFEFF/, '')
      this.cached = body === undefined ? DEFAULT_SETTINGS : resolveSettings(parseSettingsDocument(body), m => this.log?.(m))
    } catch {
      // A document that EXISTS but cannot be parsed is not the same as no document at all: the
      // first is a corrupted or half-written file whose contents were the operator's decisions,
      // the second is a first run. Resolving both to the defaults meant a kill during the write,
      // or one stray character, silently reopened the capabilities that had been switched off —
      // so this side refuses them instead (see SETTINGS_WHEN_UNREADABLE).
      this.cached = SETTINGS_WHEN_UNREADABLE
    }
    this.cachedMtimeMs = mtimeMs
    return this.cached
  }

  /**
   * Merge a partial patch into the stored document and persist it.
   * @param patch - the fields to change (unknown keys are ignored).
   * @returns the settings after the merge.
   */
  update(patch: unknown): BrowserSettings {
    try {
      return withSharedFileLockSync(this.file, () => {
      if (fileDeclaresUnsupportedSchema(this.file)) {
        throw new Error('dsh-builtin-browser: settings schema is not supported by this build; refusing to overwrite the document')
      }
      // Re-read under the lock even when the mtime looks unchanged: the merge base must be the
      // newest committed document, not a snapshot another process has since replaced.
      this.cached = undefined
      this.cachedMtimeMs = -1
      const current = this.get()
      const merged = resolveSettings(deepMerge(current as unknown as Record<string, unknown>, patch), m => this.log?.(m))
      try {
        mkdirSync(dirname(this.file), { recursive: true })
        const serialized = `${JSON.stringify({ schema: SETTINGS_SCHEMA, ...merged }, null, 2)}\n`
        writeFileAtomic(this.file, serialized)
        if (readFileSync(this.file, 'utf8') === serialized) {
          this.cached = merged
          this.cachedMtimeMs = statSync(this.file).mtimeMs
        } else {
          this.cached = undefined
          this.cachedMtimeMs = -1
        }
      } catch (error) {
        // Do NOT publish the new value as cached, and do not pretend the file changed: a
        // reader compares the file's mtime against this stamp, so stamping "now" on a failed
        // write made the next get() re-read the file and silently revert the user's change.
        // Clear the cache before failing: the value on disk is still the old one, so leaving
        // the merged document cached would hand the next reader something that does not exist —
        // and the stamp would make it look fresh until the mtime comparison rolled it back.
        this.cached = undefined
        this.cachedMtimeMs = -1
        throw new Error(`dsh-builtin-browser: settings could not be saved: ${error instanceof Error ? error.message : String(error)}`)

      }
      return merged
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes('settings could not be saved')) throw error
      throw new Error(`dsh-builtin-browser: settings could not be saved: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/** One-level-deep merge over the settings sections (patch wins). */
function deepMerge(base: Record<string, unknown>, patch: unknown): Record<string, unknown> {
  if (typeof patch !== 'object' || patch === null) return base
  const result: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    const existing = result[key]
    if (typeof value === 'object' && value !== null && typeof existing === 'object' && existing !== null) {
      result[key] = { ...existing as Record<string, unknown>, ...value as Record<string, unknown> }
    } else {
      result[key] = value
    }
  }
  return result
}
