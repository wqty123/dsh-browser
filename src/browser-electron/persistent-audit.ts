import { BROWSER_PROFILE_DIR } from '../../assets/browser-policy.mjs'
/**
 * Opt-in persistent browser action receipts.
 *
 * The file contains receipt metadata only — identifiers, carrier/policy revisions, epochs whose
 * URLs are origins, timestamps, outcomes and error codes. It never contains tool arguments, page
 * bodies, cookies, credentials, typed text, screenshot bytes, or result values.
 * @module dsh-browser/browser-electron/persistent-audit
 */

import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHome } from '../host/paths.ts'
import type { ActionReceipt } from '../browser/invocation.ts'
import { withSharedFileLockSync } from '../host/shared-file-lock.ts'

export interface PersistentAuditLimits {
  readonly maxEntries?: number
  readonly maxAgeDays?: number
}

const DEFAULT_MAX_ENTRIES = 5_000
const DEFAULT_MAX_AGE_DAYS = 30
const PRUNE_SLACK = 500

export function persistentAuditPath(): string {
  return join(dshHome(), BROWSER_PROFILE_DIR, 'audit-receipts.jsonl')
}


function writeAuditFileAtomic(file: string, contents: string): void {
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`
  try {
    writeFileSync(temporary, contents, { mode: 0o600 })
    chmodSync(temporary, 0o600)
    renameSync(temporary, file)
  } catch (error) {
    try { rmSync(temporary, { force: true }) } catch { /* preserve the previous complete log */ }
    throw error
  }
}

function validReceipt(value: unknown): value is ActionReceipt {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const receipt = value as Partial<ActionReceipt>
  return receipt.schema === 'dsh.browser.action-receipt/v1'
    && typeof receipt.traceId === 'string'
    && typeof receipt.tool === 'string'
    && typeof receipt.owner === 'string'
    && typeof receipt.startedAt === 'string'
    && (receipt.outcome === 'ok' || receipt.outcome === 'error')
}

/** Append-only bounded receipt log. Writes are best-effort because audit must not break browsing. */
export class PersistentAuditStore {
  private readonly file: string
  private maxEntries: number
  private maxAgeMs: number
  private knownEntries: number | undefined
  private appendedSincePrune = 0
  private nextExpiryAt = Infinity
  private limitsChanged = false
  private pruneThreshold: number

  constructor(file = persistentAuditPath(), limits: PersistentAuditLimits = {}) {
    this.file = file
    this.maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES
    this.maxAgeMs = (limits.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS) * 86_400_000
    this.pruneThreshold = this.maxEntries + this.slack()
  }

  updateLimits(limits: PersistentAuditLimits): void {
    const maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES
    const maxAgeMs = (limits.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS) * 86_400_000
    if (maxEntries === this.maxEntries && maxAgeMs === this.maxAgeMs) return
    this.maxEntries = maxEntries
    this.maxAgeMs = maxAgeMs
    this.pruneThreshold = this.maxEntries + this.slack()
    this.limitsChanged = true
  }

  exists(): boolean {
    return existsSync(this.file)
  }

  append(receipt: ActionReceipt): void {
    try {
      withSharedFileLockSync(this.file, () => {
        mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
        // A crash can leave an unterminated tail. End that damaged record before appending;
        // otherwise the next valid receipt becomes part of the same unparseable line.
        if (existsSync(this.file) && statSync(this.file).size > 0) {
          const fd = openSync(this.file, 'r')
          try {
            const last = Buffer.alloc(1)
            if (readSync(fd, last, 0, 1, statSync(this.file).size - 1) === 1 && last[0] !== 10) appendFileSync(this.file, '\n')
          } finally {
            closeSync(fd)
          }
        }
        appendFileSync(this.file, `${JSON.stringify(receipt)}\n`, { mode: 0o600 })
        chmodSync(this.file, 0o600)
      })
      this.appendedSincePrune++
      const at = Date.parse(receipt.finishedAt ?? receipt.startedAt)
      if (Number.isFinite(at)) this.nextExpiryAt = Math.min(this.nextExpiryAt, at + this.maxAgeMs + 1)
    } catch {
      // Best-effort: evidence collection must not fail the action it observes.
    }
  }

  list(): ActionReceipt[] {
    const cutoff = Date.now() - this.maxAgeMs
    const fresh = this.readAll().filter(receipt => Date.parse(receipt.finishedAt ?? receipt.startedAt) >= cutoff)
    return fresh.length > this.maxEntries ? fresh.slice(-this.maxEntries) : fresh
  }

  clear(): boolean {
    let cleared = false
    try {
      withSharedFileLockSync(this.file, () => rmSync(this.file, { force: true }))
      cleared = !existsSync(this.file)
    } catch {
      try { rmSync(this.file, { force: true }) } catch { /* reported below */ }
      cleared = !existsSync(this.file)
    }
    if (cleared) {
      this.knownEntries = 0
      this.appendedSincePrune = 0
      this.nextExpiryAt = Infinity
    }
    return cleared
  }

  prune(): void {
    try {
      withSharedFileLockSync(this.file, () => this.pruneUnlocked())
    } catch {
      this.limitsChanged = true
    }
  }

  private slack(): number {
    return Math.min(PRUNE_SLACK, Math.max(1, Math.floor(this.maxEntries / 2)))
  }

  private pruneUnlocked(): void {
    const now = Date.now()
    if (this.knownEntries !== undefined && !this.limitsChanged
      && this.knownEntries + this.appendedSincePrune < this.pruneThreshold
      && now < this.nextExpiryAt) return
    const all = this.readAll()
    const cutoff = now - this.maxAgeMs
    const fresh = all.filter(receipt => Date.parse(receipt.finishedAt ?? receipt.startedAt) >= cutoff)
    const kept = fresh.length > this.maxEntries ? fresh.slice(-this.maxEntries) : fresh
    try {
      if (kept.length !== all.length) writeAuditFileAtomic(this.file, kept.map(receipt => `${JSON.stringify(receipt)}\n`).join(''))
      this.knownEntries = kept.length
      this.appendedSincePrune = 0
      this.limitsChanged = false
      this.nextExpiryAt = kept.reduce((earliest, receipt) => Math.min(earliest, Date.parse(receipt.finishedAt ?? receipt.startedAt) + this.maxAgeMs + 1), Infinity)
    } catch {
      this.limitsChanged = true
    }
  }

  private readAll(): ActionReceipt[] {
    let raw: string
    try { raw = readFileSync(this.file, 'utf8') } catch { return [] }
    const receipts: ActionReceipt[] = []
    for (const line of raw.replace(/^\uFEFF/, '').split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (validReceipt(parsed)) receipts.push(parsed)
      } catch {
        // Drop a crash-truncated tail without hiding older evidence.
      }
    }
    return receipts
  }
}
