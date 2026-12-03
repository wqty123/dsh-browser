/**
 * Security-sensitive browser audit events.
 *
 * Events are diagnostic correlation records only: they carry ids, carrier/policy context and outcome,
 * never cookie values, credentials, page bodies, typed text, file contents, or reference contents.
 * The ledger is memory-only and bounded; closing it stops future recording without touching the
 * underlying browser state.
 * @module dsh-browser/browser/audit
 */
import type { ActionReceipt } from './invocation.ts'

export type AuditKind = 'download' | 'auth' | 'takeover' | 'reference'

export interface AuditEvent {
  readonly schema: 'dsh.browser.audit-event/v1'
  readonly kind: AuditKind
  readonly traceId: string
  readonly tool: string
  readonly owner: string
  readonly session?: string
  readonly carrier?: string
  readonly policyRevision?: string
  readonly executionRevision?: string
  readonly outcome: 'ok' | 'error'
  readonly errorCode?: string
  readonly at: string
}

export interface AuditExport {
  readonly schema: 'dsh.browser.audit-export/v1'
  readonly enabled: boolean
  readonly events: readonly AuditEvent[]
  readonly receipts: readonly ActionReceipt[]
  readonly dropped: { readonly events: number; readonly receipts: number }
}

function kindForTool(tool: string): AuditKind | undefined {
  if (tool === 'dsh_browser_download') return 'download'
  if (tool === 'dsh_browser_auth') return 'auth'
  if (tool === 'dsh_browser_challenge' || tool === 'dsh_browser_request_takeover') return 'takeover'
  if (tool.startsWith('dsh_browser_reference_')) return 'reference'
  return undefined
}


/** Project a finished receipt into the security-sensitive audit-event subset, when it belongs there. */
export function auditEventFromReceipt(receipt: ActionReceipt): AuditEvent | undefined {
  const kind = kindForTool(receipt.tool)
  if (kind === undefined || receipt.outcome === 'running') return undefined
  return {
    schema: 'dsh.browser.audit-event/v1',
    kind,
    traceId: receipt.traceId,
    tool: receipt.tool,
    owner: receipt.owner,
    session: receipt.session,
    carrier: receipt.carrier,
    policyRevision: receipt.policyRevision,
    executionRevision: receipt.executionRevision,
    outcome: receipt.outcome,
    errorCode: receipt.errorCode,
    at: receipt.finishedAt ?? new Date().toISOString(),
  }
}

/** Bounded memory-only audit ledger. */
export class AuditLedger {
  private readonly events: AuditEvent[] = []
  private dropped = 0
  private enabled = true
  private readonly capacity: number
  constructor(capacity = 512) {
    this.capacity = capacity
  }

  record(receipt: ActionReceipt): void {
    if (!this.enabled || receipt.outcome === 'running') return
    const event = auditEventFromReceipt(receipt)
    if (event === undefined) return
    this.events.push(event)
    if (this.events.length > this.capacity) {
      const count = this.events.length - this.capacity
      this.events.splice(0, count)
      this.dropped += count
    }
  }

  list(): readonly AuditEvent[] {
    return Object.freeze([...this.events])
  }

  isEnabled(): boolean {
    return this.enabled
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled
  }

  clear(): void {
    this.events.length = 0
    this.dropped = 0
  }

  export(receipts: readonly ActionReceipt[], receiptDropped = 0): AuditExport {
    return Object.freeze({
      schema: 'dsh.browser.audit-export/v1',
      enabled: this.enabled,
      events: this.list(),
      receipts: Object.freeze([...receipts]),
      dropped: { events: this.dropped, receipts: receiptDropped },
    })
  }
}

export const browserAudit = new AuditLedger()
