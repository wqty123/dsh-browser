/**
 * Action receipts and page epochs for browser tool invocations.
 *
 * Receipts deliberately contain identifiers and outcomes only: never tool arguments, page content,
 * cookies, credentials, typed text, or result values. They are correlation records, not a second log
 * of user data.
 * @module dsh-browser/browser/invocation
 */
import { randomUUID } from 'node:crypto'
import { browserAudit } from './audit.ts'

/** CDP identity of one main document. A navigation must change frameId or loaderId. */
export interface PageEpoch {
  readonly frameId: string
  readonly loaderId: string
  readonly url: string
}

/** One model-facing browser action invocation. */
export interface ActionReceipt {
  readonly schema: 'dsh.browser.action-receipt/v1'
  readonly traceId: string
  readonly tool: string
  readonly owner: string
  readonly feature?: readonly string[]
  readonly session?: string
  readonly tab?: string
  readonly carrier?: string
  /** Fixed tool-surface label, useful for metadata-only quality telemetry. */
  readonly surface?: 'dual' | 'core' | 'code' | 'tools'
  readonly policyRevision?: string
  readonly executionRevision?: string
  readonly pageBefore?: PageEpoch
  readonly pageAfter?: PageEpoch
  readonly startedAt: string
  readonly finishedAt?: string
  readonly outcome: 'running' | 'ok' | 'error'
  readonly errorCode?: string
  /** Stable machine class, never an error message or user input. */
  readonly errorClass?: string
  readonly staleRef?: boolean
  readonly repeatedFailure?: boolean
  readonly takeoverTriggered?: boolean
  /** Measured output size only; output content itself is never part of a receipt. */
  readonly outputBytes?: number
  readonly artifactWritten?: boolean
}

/** Bounded in-memory receipt ledger. Oldest receipts are dropped first. */
export class InvocationLedger {
  private readonly receipts: ActionReceipt[] = []
  private dropped = 0
  private readonly capacity: number
  private persist: ((receipt: ActionReceipt) => void) | undefined
  constructor(capacity = 512) {
    this.capacity = capacity
  }

  get droppedCount(): number { return this.dropped }

  /** Attach a best-effort durable sink. Persistence failure must never fail the browser action. */
  setPersistence(persist: ((receipt: ActionReceipt) => void) | undefined): void {
    this.persist = persist
  }

  begin(input: Omit<ActionReceipt, 'schema' | 'traceId' | 'startedAt' | 'outcome'>): ActionReceipt {
    const receipt: ActionReceipt = {
      ...input,
      schema: 'dsh.browser.action-receipt/v1',
      traceId: randomUUID(),
      startedAt: new Date().toISOString(),
      outcome: 'running',
    }
    this.receipts.push(receipt)
    if (this.receipts.length > this.capacity) {
      const count = this.receipts.length - this.capacity
      this.receipts.splice(0, count)
      this.dropped += count
    }
    return receipt
  }

  finish(receipt: ActionReceipt, outcome: 'ok' | 'error', patch: Partial<Pick<ActionReceipt, 'pageBefore' | 'pageAfter' | 'errorCode' | 'errorClass' | 'staleRef' | 'repeatedFailure' | 'takeoverTriggered' | 'outputBytes' | 'artifactWritten' | 'session' | 'tab' | 'carrier'>> = {}): ActionReceipt {
    const finished: ActionReceipt = { ...receipt, ...patch, outcome, finishedAt: new Date().toISOString() }
    const index = this.receipts.indexOf(receipt)
    if (index !== -1) this.receipts[index] = finished
    browserAudit.record(finished)
    try { this.persist?.(finished) } catch { /* audit persistence is best-effort by design */ }
    return finished
  }

  list(): readonly ActionReceipt[] {
    return Object.freeze([...this.receipts])
  }

  clear(): void {
    this.receipts.length = 0
    this.dropped = 0
  }
}

/** Process-local ledger for the tool layer. Persisting/exporting is a separate audit decision. */
export const browserInvocations = new InvocationLedger()

/** Whether two epochs name the same document. */
export function samePageEpoch(a: PageEpoch | undefined, b: PageEpoch | undefined): boolean {
  if (a === undefined || b === undefined) return false
  return a.frameId === b.frameId && a.loaderId === b.loaderId
}

/** Stable error code extraction without recording the error message. */
export function invocationErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | undefined)?.code
  if (typeof code === 'string' && code !== '') return code
  return error instanceof Error ? error.name || 'Error' : 'Error'
}

/** Receipt-safe page locator: scheme and host only, never credentials, path, query, or fragment. */
export function epochUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'about:' ? url : parsed.origin
  } catch {
    return 'unknown'
  }
}
