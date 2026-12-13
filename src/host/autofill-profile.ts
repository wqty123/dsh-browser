/**
 * Local non-sensitive autofill profile.
 *
 * This store is deliberately separate from the encrypted credential vault. It only keeps
 * everyday form values the user has already typed (email addresses, telephone numbers,
 * names and usernames), never passwords, verification codes or payment data. The file is
 * plaintext by design, so the allowlist and value guardrails below are the security boundary.
 * @module dsh-browser/host/autofill-profile
 */
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from './atomic-file.ts'
import { dshHome } from './paths.ts'
import { withSharedFileLockSync } from './shared-file-lock.ts'

export const AUTOFILL_PROFILE_SCHEMA = 'dsh.browser.autofill-profile/v1'
export const AUTOFILL_PROFILE_KINDS = ['email', 'tel', 'name', 'username'] as const
export type AutofillProfileKind = typeof AUTOFILL_PROFILE_KINDS[number]

export interface AutofillProfileEntry {
  readonly id: string
  readonly kind: AutofillProfileKind
  readonly value: string
  readonly useCount: number
  readonly firstUsedAt: string
  readonly lastUsedAt: string
}

interface ProfileDocument {
  readonly schema: typeof AUTOFILL_PROFILE_SCHEMA
  readonly entries: AutofillProfileEntry[]
}

/** Metadata the in-page collector knows but the store itself cannot infer. */
export interface AutofillProfileCandidate {
  readonly kind: string
  readonly value: string
  readonly inputType?: string
  readonly autocomplete?: string
  readonly otp?: boolean
  readonly payment?: boolean
  readonly sensitiveForm?: boolean
}

const DEFAULT_MAX_ENTRIES_PER_KIND = 20
const MAX_VALUE_LENGTH = 300

/** Path required by the zero-config profile feature; intentionally outside the credential vault. */
export function autofillProfilePath(home = dshHome()): string {
  return join(home, 'dsh-browser', 'autofill-profile.json')
}

export function isAutofillProfileKind(value: unknown): value is AutofillProfileKind {
  return typeof value === 'string' && (AUTOFILL_PROFILE_KINDS as readonly string[]).includes(value)
}

/** True when the digit content is a plausible 13-19 digit payment card number. */
export function luhnLike(value: string): boolean {
  const digits = value.replace(/\D/gu, '')
  if (digits.length < 13 || digits.length > 19) return false
  let sum = 0
  let double = false
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = digits.charCodeAt(index) - 48
    if (double) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    sum += digit
    double = !double
  }
  return sum % 10 === 0
}

/** Trim and normalize whitespace without changing the user's meaningful punctuation. */
export function normalizeAutofillValue(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/gu, '').replace(/\s+/gu, ' ').trim()
}

/** Validate one value before it can enter the plaintext profile. */
export function validAutofillValue(value: string): boolean {
  return value !== '' && value.length <= MAX_VALUE_LENGTH && !luhnLike(value)
}

/**
 * Whether candidate metadata rules out storage. This is the host-side hard stop for
 * sensitive form contexts; the in-page collector applies the same rules before sending.
 */
export function candidateAllowed(candidate: AutofillProfileCandidate): boolean {
  if (!isAutofillProfileKind(candidate.kind)) return false
  const inputType = String(candidate.inputType ?? '').toLowerCase()
  if (inputType === 'password') return false
  const autocomplete = String(candidate.autocomplete ?? '').toLowerCase()
  if (candidate.otp === true || autocomplete.includes('one-time-code')) return false
  if (candidate.payment === true || autocomplete.split(/\s+/u).some(token => token.startsWith('cc-'))) return false
  if (candidate.sensitiveForm === true && autocomplete === 'off') return false
  return validAutofillValue(normalizeAutofillValue(candidate.value))
}

function validStoredEntry(value: unknown): value is AutofillProfileEntry {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Partial<AutofillProfileEntry>
  return typeof entry.id === 'string' && entry.id !== ''
    && isAutofillProfileKind(entry.kind)
    && typeof entry.value === 'string' && validAutofillValue(entry.value)
    && Number.isSafeInteger(entry.useCount) && (entry.useCount ?? 0) > 0
    && typeof entry.firstUsedAt === 'string' && typeof entry.lastUsedAt === 'string'
}

function canonicalValue(value: string): string {
  return normalizeAutofillValue(value).toLowerCase()
}

function recencyScore(lastUsedAt: string, now: number): number {
  const at = Date.parse(lastUsedAt)
  if (!Number.isFinite(at)) return 0
  const age = Math.max(0, now - at)
  if (age <= 60 * 60 * 1000) return 3
  if (age <= 24 * 60 * 60 * 1000) return 2
  if (age <= 7 * 24 * 60 * 60 * 1000) return 1
  return 0
}

/**
 * Frecency ranking: frequency dominates after repeated use, while a recently typed
 * one-off value outranks a stale one-off value.
 */
export function autofillProfileScore(entry: AutofillProfileEntry, now = Date.now()): number {
  return entry.useCount * 2 + recencyScore(entry.lastUsedAt, now)
}

function compareEntries(now: number): (left: AutofillProfileEntry, right: AutofillProfileEntry) => number {
  return (left, right) => {
    const score = autofillProfileScore(right, now) - autofillProfileScore(left, now)
    if (score !== 0) return score
    const recency = Date.parse(right.lastUsedAt) - Date.parse(left.lastUsedAt)
    if (recency !== 0) return recency
    return left.value.localeCompare(right.value)
  }
}

function readEntries(file: string): AutofillProfileEntry[] {
  if (!existsSync(file)) return []
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''))
    if (typeof parsed !== 'object' || parsed === null) return []
    const document = parsed as Partial<ProfileDocument>
    if (document.schema !== AUTOFILL_PROFILE_SCHEMA || !Array.isArray(document.entries)) return []
    return document.entries.filter(validStoredEntry).map(entry => ({ ...entry }))
  } catch {
    return []
  }
}

function writeEntries(file: string, entries: readonly AutofillProfileEntry[]): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileAtomic(file, `${JSON.stringify({ schema: AUTOFILL_PROFILE_SCHEMA, entries }, null, 2)}\n`)
  try { chmodSync(file, 0o600) } catch { /* Windows mode bits are best-effort. */ }
}

/** Bounded local profile store. Public methods are synchronous because no secret backend is involved. */
export class AutofillProfileStore {
  private readonly file: string
  private readonly maxEntriesPerKind: number

  constructor(file = autofillProfilePath(), options: { readonly maxEntriesPerKind?: number } = {}) {
    this.file = file
    this.maxEntriesPerKind = Math.max(1, Math.min(100, options.maxEntriesPerKind ?? DEFAULT_MAX_ENTRIES_PER_KIND))
  }

  path(): string {
    return this.file
  }

  /** List one kind in frecency order, optionally narrowed by a case-insensitive prefix. */
  list(kind: AutofillProfileKind, options: { readonly prefix?: string; readonly limit?: number } = {}): AutofillProfileEntry[] {
    if (!isAutofillProfileKind(kind)) return []
    const prefix = normalizeAutofillValue(options.prefix ?? '').toLowerCase()
    const now = Date.now()
    const rows = readEntries(this.file)
      .filter(entry => entry.kind === kind && (prefix === '' || canonicalValue(entry.value).startsWith(prefix)))
      .sort(compareEntries(now))
    return rows.slice(0, Math.max(0, options.limit ?? this.maxEntriesPerKind)).map(entry => ({ ...entry }))
  }

  /** Record one typed value, merging duplicates case-insensitively and enforcing the per-kind cap. */
  record(kind: AutofillProfileKind, input: string, at = Date.now()): AutofillProfileEntry {
    if (!isAutofillProfileKind(kind)) throw new Error('unsupported autofill profile field kind')
    const value = normalizeAutofillValue(input)
    if (!validAutofillValue(value)) throw new Error('value is not allowed in the non-sensitive autofill profile')
    return withSharedFileLockSync(this.file, () => {
      const entries = readEntries(this.file)
      const stamp = new Date(at).toISOString()
      const key = canonicalValue(value)
      let entry = entries.find(row => row.kind === kind && canonicalValue(row.value) === key)
      if (entry === undefined) {
        entry = { id: randomUUID(), kind, value, useCount: 1, firstUsedAt: stamp, lastUsedAt: stamp }
        entries.push(entry)
      } else {
        entry = { ...entry, value, useCount: entry.useCount + 1, lastUsedAt: stamp }
        entries.splice(entries.findIndex(row => row.id === entry?.id), 1, entry)
      }
      const now = Date.now()
      const keptForKind = entries.filter(row => row.kind === kind).sort(compareEntries(now)).slice(0, this.maxEntriesPerKind)
      const kept = entries.filter(row => row.kind !== kind).concat(keptForKind)
      writeEntries(this.file, kept)
      return { ...entry }
    })
  }

  /** Remove one entry by id. */
  remove(id: string): boolean {
    if (typeof id !== 'string' || id === '') return false
    return withSharedFileLockSync(this.file, () => {
      const entries = readEntries(this.file)
      const kept = entries.filter(entry => entry.id !== id)
      if (kept.length === entries.length) return false
      writeEntries(this.file, kept)
      return true
    })
  }

  /** Clear one kind, or every profile entry when kind is omitted. Returns the removed count. */
  clear(kind?: AutofillProfileKind): number {
    if (kind !== undefined && !isAutofillProfileKind(kind)) return 0
    return withSharedFileLockSync(this.file, () => {
      const entries = readEntries(this.file)
      const kept = kind === undefined ? [] : entries.filter(entry => entry.kind !== kind)
      const removed = entries.length - kept.length
      if (removed > 0) writeEntries(this.file, kept)
      return removed
    })
  }
}

/** Open the default local profile store. */
export function openAutofillProfile(file = autofillProfilePath()): AutofillProfileStore {
  return new AutofillProfileStore(file)
}
