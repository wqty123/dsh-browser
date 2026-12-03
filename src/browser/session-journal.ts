import type { BrowserHistoryEntry, BrowserSessionId } from './types.ts'

/**
 * Session-scoped operation journal. This is the one authority for chronological operation entries
 * and their monotonic sequence numbers; carriers append through it, while the runtime reads and
 * composes replay through the same boundary. Entries are memory-only and disappear when the owning
 * session is cleared.
 */
export class SessionOperationJournal {
  private readonly entriesBySession = new Map<BrowserSessionId, BrowserHistoryEntry[]>()
  private readonly nextSeqBySession = new Map<BrowserSessionId, number>()

  entries(session: BrowserSessionId): readonly BrowserHistoryEntry[] {
    return [...this.entriesBySession.get(session) ?? []]
  }

  record(
    session: BrowserSessionId,
    action: string,
    params: Record<string, unknown>,
    ok: boolean,
    detail?: { result?: string; error?: string },
  ): BrowserHistoryEntry {
    const seq = this.nextSeqBySession.get(session) ?? 1
    this.nextSeqBySession.set(session, seq + 1)
    const entry: BrowserHistoryEntry = {
      seq,
      action,
      params,
      ok,
      ...detail?.result !== undefined ? { result: detail.result } : {},
      ...detail?.error !== undefined ? { error: detail.error } : {},
      at: Date.now(),
    }
    const entries = this.entriesBySession.get(session) ?? []
    entries.push(entry)
    if (entries.length > 500) entries.splice(0, entries.length - 500)
    this.entriesBySession.set(session, entries)
    return entry
  }

  clear(session: BrowserSessionId): void {
    this.entriesBySession.delete(session)
    this.nextSeqBySession.delete(session)
  }
}
