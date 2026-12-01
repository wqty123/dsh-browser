import type { Context } from '@deepseek-ai/cordis'
import { referenceCaptureErrors, referenceCaptureMessages } from '../../assets/browser-messages.mjs'
import { resolveReferenceOwner, type DeliveryQueue } from '../browser-reference/delivery.ts'
import { setReferenceCaptureActionHandler, type BrowserReferenceService } from '../browser-reference/service.ts'
import type { BrowserReference, BrowserReferenceCarrier } from '../browser-reference/types.ts'
import { readSessionId } from './entry-support.ts'

export function installReferenceCapture(
  ctx: Context,
  referenceService: BrowserReferenceService,
  referenceCarrier: () => BrowserReferenceCarrier,
  deliveryQueue: DeliveryQueue,
  sessionId: string | undefined,
): void {
/** Short, stable, non-sensitive codes for the page notice when an enqueue fails. */
type PrepareFailure = 'browser-session-id-required' | 'delivery-enqueue-failed'

/** Freeze a captured reference for its owning conversation. */
const prepareCaptured = (
  reference: BrowserReference | undefined,
  failures: readonly { readonly kind: string; readonly reason: string }[],
  onFailure?: (code: PrepareFailure) => void,
): boolean => {
  if (reference === undefined) return false
  // `resolveReferenceOwner` falls back to `browser:<uuid>` when no real DSH
  // conversation id can be read. queue.prepare would "succeed" under that
  // id, but the client polls with the REAL session id and can never match it,
  // so the card silently never appears. Refuse the enqueue instead of
  // reporting a success that cannot be delivered, and let the page ask the
  // human to retry once the session is ready.
  if ((reference.owner.sessionId ?? '').startsWith('browser:')) {
    process.stderr.write('[dsh-browser] reference delivery refused: browser-session-id-required\n')
    onFailure?.('browser-session-id-required')
    return false
  }
  try {
    deliveryQueue.prepare(reference, {
      failures: failures.map(failure => ({
        kind: (failure.kind === 'text' || failure.kind === 'image' || failure.kind === 'table'
          ? failure.kind : 'reference') as 'text' | 'image' | 'table' | 'reference',
        reason: failure.reason,
      })),
    })
    return true
  } catch (error) {
    process.stderr.write(`[dsh-browser] reference delivery prepare failed: ${String(error)}\n`)
    onFailure?.('delivery-enqueue-failed')
    return false
  }
}

// The production draft adapter. `insertIntoDraft` used to answer
// `draft-adapter-unavailable` because nothing ever registered one; now it
// freezes the reference into the durable queue. The CLIENT decides when the
// draft and assets are actually saved — only its ACK marks the delivery
// acknowledged, never this enqueue (§12.1).
//
// NOTE: installReferenceRoutes always receives the queue, so `/reference/insert`
// takes the `queue.prepare` branch and `insertIntoDraft` (hence this adapter)
// is not reached in production. It is kept as the fallback for a caller that
// constructs the routes WITHOUT a queue; removing it would make that path
// silently lose the capture.
referenceService.setDraftAdapter({
  insertReference: async (reference) => {
    const current = deliveryQueue.get(reference.referenceId)
    if (current?.state === 'removed') return { applied: false, reason: 'reference-was-removed' }
    // Only enqueue a capture that has no delivery yet, and HONOUR the result:
    // an unready session or a failed prepare must not report `applied: true`
    // for a card the client can never poll.
    if (current === undefined && !prepareCaptured(reference, [])) {
      return { applied: false, reason: 'delivery-enqueue-failed' }
    }
    return { applied: true }
  },
})

/**
 * The one sentence the page shows when a capture produced no reference.
 *
 * Ordered from most actionable to least: the reader is told what to DO, not
 * which internal step failed.
 */
const captureRefusalText = (failures: readonly { readonly reason: string }[]): string => {
  const copy = referenceCaptureMessages
  for (const failure of failures) {
    const reason = failure.reason
    const exact = copy[reason]
    if (exact !== undefined) return exact
    // Machine-coded reasons carry a detail suffix. A reader still deserves an
    // actionable sentence instead of the generic fallback.
    if (reason.startsWith('capture-failed:')) return referenceCaptureErrors.captureFailed
    if (reason.startsWith('store-refused:')) return referenceCaptureErrors.storeRefused
    if (reason.startsWith('frame-capture-refused:')) return copy['frame-capture-refused']
    if (reason.startsWith('cell-image:')) return referenceCaptureErrors.imageUnreadable
    if (reason.startsWith('image-')) return referenceCaptureErrors.imageFailed
  }
  return copy['capture-refused']
}

// The self-hosted Electron host reports a right-click or a floating-button
// press as a user action. Register the one handler that turns it into a
// capture; the disposer keeps a plugin reload from leaving a stale closure.
//
// R01: `action.windowId` is `browser:<uuid>` — a BROWSER session / view, not a
// DSH conversation. The real conversation id comes from `readSessionId(ctx)`
// above (the same `ctx.get('agents').list()` the desktop host uses). Both are
// recorded separately, and the owner is fixed at capture time, so switching
// to another conversation later cannot move this reference.
const disposeReferenceAction = setReferenceCaptureActionHandler(async action => {
  // Re-read: the agent list is empty while the plugin applies, so the id captured
  // at apply time can be missing exactly when the first capture arrives.
  const owner = resolveReferenceOwner(readSessionId(ctx) ?? sessionId, action.windowId)
  const outcome = await referenceService.capture({
    sessionId: owner.sessionId,
    browserSessionId: owner.browserSessionId,
    origin: 'user-selection',
    entry: action.entry,
    carrier: referenceCarrier(),
    ...action.frameSelector !== undefined ? { frameSelector: action.frameSelector } : {},
    ...action.target !== undefined ? { target: action.target } : {},
    ...action.comment !== undefined ? { comment: action.comment } : {},
    // The bar froze the WHOLE capture before its comment field took focus.
    // Only when that is missing (an older page script, a context-menu entry)
    // do we fall back to locating the frozen wording.
    ...action.capture !== undefined
      ? { frozenCapture: action.capture }
      : action.selectionText !== undefined && action.selectionText !== ''
        ? { excerptText: action.selectionText }
        : {},
  })
  if (outcome.reference === undefined) {
    process.stderr.write(`[dsh-browser] reference capture refused: ${outcome.failures.map(item => item.reason).join(', ')}\n`)
    // A refusal that is only logged looks like a dead button. Say it in the
    // page, where the click happened. `notify` MUST NOT be allowed to reject:
    // the provider's pump treats a thrown notification as an unreachable page
    // and retires the sidebar the human is still looking at after 5 strikes.
    try {
      await referenceService.notify(owner.browserSessionId, captureRefusalText(outcome.failures))
    } catch {
      // Best effort: the capture is already decided; a page that cannot be
      // notified must never escalate into tearing down the live sidebar.
    }
    return
  }
  let prepareFailure: PrepareFailure = 'delivery-enqueue-failed'
  if (!prepareCaptured(outcome.reference, outcome.failures, code => { prepareFailure = code })) {
    // The reference was saved but never entered the delivery queue. Without
    // this notice the button looks successful and no card EVER appears. The
    // code is short, stable and non-sensitive (no stack trace, no path).
    try {
      await referenceService.notify(owner.browserSessionId,
        `当前会话还没准备好，请稍后重新添加这条引用。（错误码：${prepareFailure}）`)
    } catch {
      // Same as above: a failing notice must not reach the provider's pump.
    }
  }
})
ctx.effect(() => disposeReferenceAction, 'dsh-builtin-browser: reference action handler')
ctx.effect(() => () => deliveryQueue.dispose(), 'dsh-builtin-browser: reference delivery queue')
}
