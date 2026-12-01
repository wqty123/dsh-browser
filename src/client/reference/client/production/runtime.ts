/**
 * Production runtime: the object the assembly builds and the unit tests drive.
 *
 * It ties together the injected HTTP client, the per-session draft store, the
 * durable asset store, the additive pending-delivery queue (tombstone +
 * idempotent intents), the cancellable poller, the ordered submission seam and
 * the production revealer. Every dependency is injected; NO host module is
 * imported at runtime, so this file compiles and runs standalone.
 *
 * ACK rule (§12.1): a final `phase: 'acknowledged'` is sent ONLY after
 *   1. every required image asset is durably bound (real bytes + optional host
 *      attachment receipt), and
 *   2. the ordered group is durably saved with the user's question/caret intact.
 * Otherwise the delivery stays visible on the server and is retried next poll.
 * The runtime NEVER auto-submits: the user sends the message themselves.
 *
 * @module dsh-browser-reference/production/runtime
 */
import type { KeyValueStorage, OrderedReferenceGroup } from '../types.ts'
import { referenceOwnerKey } from '../../../../reference-owner.ts'
import type { ReferenceSourcePage } from '../../../browser/iframe-reference.ts'
import { createDeliveryQueue, type DeliveryQueue } from '../pending-delivery.ts'
import type { TextPosition } from '../ordered-submission.ts'
import {
  capturePreservation,
  createSessionDraftStore,
  preservationIntact,
  preserveAndAppend,
  reflectionFromDelivery,
  type HostInputFace,
  type SessionDraftStore,
  type StoredReflection,
} from './draft-adapter.ts'
import { createAssetStore, type AssetStore } from './asset-store.ts'
import { requiredAssetKeys, toOrderedGroup } from './snapshot-adapter.ts'
import {
  buildCardViewModel,
  type CardViewModel,
} from './reference-card.ts'
import { encodeBrowserRefUri, parseBrowserRefUri } from '../scheme.ts'
import type { RevealStatus } from '../types.ts'
import { composerReference } from './production-submission.ts'
import {
  createProductionRevealer,
  type ProductionRevealer,
  type RevealOwner,
} from './reveal.ts'
import {
  createCancellationSource,
  createDeliveryPoller,
  type CancellationSource,
  type DeliveryPoller,
  type PollerScheduler,
} from './delivery-client.ts'
import type {
  AssetResponse,
  DeliveriesResponse,
  DeliveryAckPhase,
  DeliveryRecord,
  ExportFormat,
} from './protocol.ts'
import type { ReferenceHttpClient } from './http-transport.ts'
import { availabilityOf, type AvailabilityState } from './availability.ts'

import {
  DELIVERY_ISSUES,
  errorMessage,
  MAX_INSERT_ATTEMPTS,
  REVEAL_MESSAGES,
} from './runtime-contracts.ts'
import type {
  ApplyOutcome,
  DockSnapshot,
  PollReport,
  ProductionRuntime,
  ProductionRuntimeOptions,
} from './runtime-contracts.ts'
export type {
  AdmitAssetResult,
  ApplyOutcome,
  DockSnapshot,
  PollReport,
  ProductionRuntime,
  ProductionRuntimeOptions,
} from './runtime-contracts.ts'

/** Build the fully-wired production runtime. */
export function createProductionRuntime(options: ProductionRuntimeOptions): ProductionRuntime {
  const http = options.http
  const storage = options.storage
  const now = options.now ?? (() => Date.now())
  const admitAsset = options.admitAsset
  const hostInputFor = options.hostInputFor
  const cancellation = options.cancellation ?? createCancellationSource()
  let current = referenceOwnerKey(options.initialSessionId)
  /** Subscriber for session switches: sidebar pages must receive the id as soon as it exists, not only on the next query. */
  const sessionListeners = new Set<(sessionId: string) => void>()
  /** Per-reference insertion attempt count (within this runtime instance), used for bounded retries. */
  const insertAttempts = new Map<string, number>()
  /** Last draft text seen in each session, used to recognize “draft cleared after send”. */
  const lastDrafts = new Map<string, string>()
  let disposed = false

  // --- declarative dock state -------------------------------------------------
  // The dock is a React component: it reads `snapshot()` through
  // `useSyncExternalStore(runtime.subscribe, runtime.snapshot)`. `dirty` is
  // bumped only when the visible content actually changed, so an idle poll
  // never re-renders the card tree (a re-render would steal focus from the
  // comment editor while the user is typing).
  let dirty = 0
  let published = 0
  const cachedSnapshots = new Map<string, DockSnapshot>()
  const listeners = new Set<() => void>()
  const boundSessions = new Set<string>()
  // `undefined` until the first publish, so startup itself is not a change.
  let lastAvailabilityStatus: string | undefined

  let lastReveal: DockSnapshot['reveal']
  /**
   * Silences the per-attempt hint while `revealReference` retries after opening
   * the source page: only the outcome the person ends up with is reported.
   */
  let mutedReveal = 0
  let sourceOpener: ((url: string, signal: AbortSignal, sessionId?: string) => Promise<ReferenceSourcePage>) | undefined
  let sourceOpening: AbortController | undefined
  let revealIntent = 0
  let pendingReveal: { readonly referenceId: string; readonly partId: string | undefined; readonly intent: number; readonly promise: Promise<RevealStatus> } | undefined
  const issues = new Map<string, string | undefined>()
  const REVEAL_HINT_MS = 5_000
  let revealTimer: ReturnType<typeof setTimeout> | undefined
  const clearRevealHint = (): void => {
    if (revealTimer === undefined) return
    clearTimeout(revealTimer)
    revealTimer = undefined
  }
  const showReveal = (status: string, detail?: string, referenceId?: string): void => {
    clearRevealHint()
    lastReveal = { status, message: [REVEAL_MESSAGES[status] ?? '', detail].filter(Boolean).join(' '), ...(referenceId === undefined ? {} : { referenceId }) }
    markDirty()
    publish()
    if (lastReveal.message === '' || detail?.includes('桥接版本过旧') || detail?.includes('浏览器桥接不可用')) return
    revealTimer = setTimeout(() => {
      revealTimer = undefined
      lastReveal = undefined
      markDirty()
      publish()
    }, REVEAL_HINT_MS)
    const unref = (revealTimer as unknown as { unref?: () => void }).unref
    if (typeof unref === 'function') unref.call(revealTimer)
  }
  const activateUri = async (uri: string): Promise<RevealStatus> => {
    const parsed = parseBrowserRefUri(uri)
    if (parsed !== undefined) return revealReference(parsed.referenceId, parsed.partId)
    revealIntent += 1
    sourceOpening?.abort()
    showReveal('unknown-reference')
    return 'unknown-reference'
  }

  // --- wake-on-visible --------------------------------------------------------
  // Chromium throttles a hidden renderer's timers to about one per minute. A
  // capture made while the window was in the background used to surface up to
  // 41 s later — the “UI does not update automatically” report. Poll immediately when the window
  // regains focus instead of waiting for the throttled interval.
  let stopWake: (() => void) | undefined

  const markDirty = (): void => { dirty += 1 }

  const publish = (): void => {
    const status = availabilityOf(poller.lastError).status
    // `undefined` means "never published"; treat it as the initial healthy
    // state so the FIRST outage (404 / offline / malformed body) also bumps
    // dirty and notifies the dock, instead of leaving a cached "ok" banner up.
    const previous = lastAvailabilityStatus ?? 'ok'
    if (status !== previous) dirty += 1
    lastAvailabilityStatus = status
    if (dirty === published) return
    published = dirty
    cachedSnapshots.clear()
    for (const listener of [...listeners]) listener()
  }

  const stores = new Map<string, SessionDraftStore>()
  const assets = new Map<string, AssetStore>()

  const draftStoreFor = (sessionId: string): SessionDraftStore => {
    let store = stores.get(sessionId)
    if (store === undefined) {
      store = createSessionDraftStore(storage, sessionId)
      stores.set(sessionId, store)
    }
    return store
  }
  const assetStoreFor = (sessionId: string): AssetStore => {
    let store = assets.get(sessionId)
    if (store === undefined) {
      store = createAssetStore(storage, sessionId)
      assets.set(sessionId, store)
    }
    return store
  }

  // The delivery queue is independent of localStorage: a consumed marker on
  // the Host prevents an old draft from returning after a quota-blocked exit.
  const pendingConsumptions = new Map<string, { readonly sessionId: string; readonly intentId: string }>()
  let consuming: Promise<void> | undefined
  const flushConsumptions = (): Promise<void> => {
    if (http.consume === undefined) return Promise.resolve()
    if (consuming !== undefined) return consuming
    const consume = http.consume.bind(http)
    const task = (async () => {
      for (const [key, pending] of pendingConsumptions) {
        try {
          await consume(pending.sessionId, pending.intentId)
          if (pendingConsumptions.get(key) === pending) pendingConsumptions.delete(key)
        } catch { /* the next poll or accepted send retries the durable marker */ }
      }
    })().finally(() => { if (consuming === task) consuming = undefined })
    consuming = task
    return task
  }

  // Reuse the additive pending-delivery queue: intent-id idempotency +
  // durable tombstone (a removed reference stays removed under late retries).
  const queue: DeliveryQueue = createDeliveryQueue({
    storage,
    ...(options.queueKey === undefined ? {} : { key: options.queueKey }),
    onApply: () => { /* final ACK is awaited explicitly, not fired here */ },
  })

  /**
   * Retry the durable archive of any session whose accepted send left a pending
   * marker (a localStorage quota failure during phase 2). Idempotent: a store
   * with nothing pending returns immediately, and a store whose archive already
   * succeeded has an empty marker. Driven by the poller, by the next commit and
   * by the host's retry hook, so the sent message's provenance is completed as
   * soon as quota recovers — without ever re-sending or re-ACKing anything.
   */
  const flushPendingArchives = (): void => {
    for (const store of stores.values()) {
      try { store.flushPendingArchive() } catch { /* keep the pending marker for the next retry */ }
    }
  }

  const requiredKeys = (delivery: DeliveryRecord): readonly string[] =>
    [...new Set([...delivery.requiredAssets, ...requiredAssetKeys(delivery.snapshot)])]

  /** Bind every required asset, returning the keys still missing. */
  const bindAssets = async (delivery: DeliveryRecord, sessionId: string): Promise<readonly string[]> => {
    const store = assetStoreFor(sessionId)
    const required = requiredKeys(delivery)
    for (const key of required) {
      if (store.get(key) !== undefined) continue
      try {
        const asset = await http.assetBase64(key)
        let receiptId: string | undefined
        if (admitAsset !== undefined) {
          const result = await admitAsset(asset, sessionId)
          receiptId = result?.receiptId
        }
        store.bind(asset, receiptId)
      } catch {
        // A transient asset/admission failure leaves the key unbound; the
        // delivery stays visible server-side and is retried on the next poll.
      }
    }
    return store.missing(required)
  }

  const makeReflection = (delivery: DeliveryRecord, state: StoredReflection['deliveryState']): StoredReflection => {
    const group = toOrderedGroup(delivery.snapshot)
    const base = reflectionFromDelivery(delivery, group, now())
    return { ...base, deliveryState: state }
  }

  /**
   * Reference ids whose durable save THIS process has confirmed. A persisted
   * reflection alone is NOT proof: after a host `persistDraft` failure the card
   * is already in the store, and the old `hasReference` short-circuit ACKed the
   * next poll without ever re-checking the "durably saved with the user's text
   * intact" gate. A restart starts empty and simply re-validates — the already
   * appended card is never deleted.
   */
  const confirmedSaved = new Set<string>()
  const savedKey = (sessionId: string, referenceId: string): string => `${sessionId}\u0000${referenceId}`

  /** Ensure the group + reflection exist; returns the saved CAS revision. */
  const ensureDraft = (
    delivery: DeliveryRecord,
    sessionId: string,
    state: StoredReflection['deliveryState'],
  ): { readonly ok: boolean; readonly draftRev: number; readonly reason?: string } => {
    const store = draftStoreFor(sessionId)
    const key = savedKey(sessionId, delivery.referenceId)
    if (store.hasReference(delivery.referenceId)) {
      store.setDeliveryState(delivery.referenceId, state)
      if (confirmedSaved.has(key)) return { ok: true, draftRev: store.state().draftRev }
      // The card is already appended, but we have no proof this process durably
      // saved it with the question/caret intact. Re-run the persistence +
      // preservation checks before allowing an ACK (never drop the card).
      const host = hostInputFor(sessionId)
      const before = capturePreservation(host)
      let saveSucceeded = false
      try {
        host.persistDraft()
        store.persist()
        saveSucceeded = true
      } catch {
        saveSucceeded = false
      }
      const preserved = preservationIntact(host, before)
      if (saveSucceeded && preserved) {
        confirmedSaved.add(key)
        return { ok: true, draftRev: store.state().draftRev }
      }
      return {
        ok: false,
        draftRev: store.state().draftRev,
        reason: !saveSucceeded ? 'persist failed' : 'user text/caret changed',
      }
    }
    const reflection = makeReflection(delivery, state)
    const result = preserveAndAppend({
      host: hostInputFor(sessionId),
      store,
      makeReflection: () => reflection,
    })
    if (result.ok) {
      confirmedSaved.add(key)
      return { ok: true, draftRev: result.draftRev }
    }
    if (result.status === 'duplicate') {
      store.ensureReflection(reflection)
      confirmedSaved.add(key)
      return { ok: true, draftRev: store.state().draftRev }
    }
    const reason = !result.saveSucceeded ? 'persist failed'
      : !result.preserved ? 'user text/caret changed' : result.status
    return { ok: false, draftRev: result.draftRev, reason }
  }


  /**
   * Insert one delivery as a native reference chip, when the host exposes the editor entry point.
   * @param delivery - the delivery being reflected into the draft.
   * @param sessionId - owning Session.
   */
  const insertChip = (delivery: DeliveryRecord, sessionId: string): boolean => {
    const host = hostInputFor(sessionId)
    const title = delivery.snapshot.source.title
    const index = (draftStoreFor(sessionId).state().reflections ?? []).length
    const reference = composerReference(toOrderedGroup(delivery.snapshot), {
      index: index - 1, assets: assetStoreFor(sessionId), ...title === undefined ? {} : { title },
    })
    // Insertion needs a cursor in the editor: the confirm button is clicked in the sidebar iframe, so focus the editor first.
    try { host.focusEditor?.() } catch { /* If there is no editor, the failure path below handles it. */ }
    const uri = encodeBrowserRefUri({ referenceId: delivery.referenceId })
    let inserted = false
    try {
      inserted = host.insertQuote?.(reference.text) === true
        || host.insertReference?.({
          source: 'browser-reference', ref: uri, label: title || '网页引用',
          appearance: 'session', clipboardText: reference.text,
        }, host.captureInsertion()) === true
    } catch {
      return false
    }
    if (inserted && reference.images.length > 0) {
      try {
        const ids = host.attachImages?.(reference.images) ?? []
        if (ids.length > 0) attachedImages.set(`${sessionId} ${delivery.referenceId}`, ids)
      } catch { /* Image attachments are best effort: the citation already carries placeholder text. */ }
    }
    return inserted
  }

  const processDelivery = async (delivery: DeliveryRecord, sessionId: string): Promise<ApplyOutcome> => {
    if (delivery.sessionId !== sessionId) return { kind: 'skipped', reason: 'wrong-session' }
    const store = draftStoreFor(sessionId)
    if (delivery.state === 'consumed') {
      // The Host already consumed this reference. `retire` clears the in-memory
      // draft even when its durable write fails (see draft-adapter), so the
      // quote cannot leak into the next message. The queue tombstone is the
      // same idempotent call `consumeSubmitted` guards: a full localStorage
      // must NOT make `prepare()` throw and block the user from sending again.
      store.retire([delivery.referenceId], [makeReflection(delivery, 'acknowledged')])
      try { queue.markDeleted(delivery.referenceId) } catch { /* tombstone is idempotent; the poller retries */ }
      try { store.flushPendingArchive() } catch { /* preserve the pending archive for retry */ }
      markDirty()
      return { kind: 'skipped', reason: 'consumed' }
    }
    if (store.isTombstoned(delivery.referenceId)) return { kind: 'skipped', reason: 'tombstoned' }
    const group: OrderedReferenceGroup = toOrderedGroup(delivery.snapshot)
    const capture = queue.capture({ intentId: delivery.intentId, sessionId, group })
    if (capture.status === 'deleted') return { kind: 'skipped', reason: 'queue-deleted' }

    const required = requiredKeys(delivery)
    await bindAssets(delivery, sessionId)
    const assetStore = assetStoreFor(sessionId)

    if (delivery.state === 'acknowledged') {
      // An acknowledged delivery still has to re-fetch any asset that was not
      // durably bound the first time. A transient asset failure used to leave
      // the card rendered with zero images and the projection full of
      // `image unavailable` placeholders, with the cursor already past the
      // delivery so nothing ever retried. `waiting-assets` is RETRYABLE: it
      // pins the cursor below this sequence so the next poll keeps calling
      // bindAssets until every required asset is bound. No ACK, no re-send.
      const missing = assetStore.missing(required)
      if (missing.length > 0) return { kind: 'waiting-assets', missing }
      // Only render the card; recover the full group from the frozen snapshot
      // when a restart left our draft empty. No ACK, no re-send.
      const existed = store.hasReference(delivery.referenceId)
      const draft = ensureDraft(delivery, sessionId, 'acknowledged')
      if (!draft.ok) return { kind: 'save-failed', reason: draft.reason ?? 'recovery failed' }
      // Insert the citation only when this card first appears. Older code ignored `existed`, so every
      // confirmed delivery was inserted again on each polling round: dozens of rounds filled the draft
      // with the same citation (a full screen of quotation marks in the UI), and every insertion
      // changed the draft revision. Recovery paths (rebuilding cards after restart) must restore cards
      // only, not replay insertion.
      // Record completion in the persistent draft store: runtime instances can be rebuilt when the
      // dock remounts, losing in-memory bookkeeping and repeatedly inserting the same delivery into
      // the draft (again a full screen of quotation marks).
      // Record before inserting: if insertion fails (locked editor, changed revision) without a
      // record, every polling cycle retries and the UI visibly adds one citation per second. The
      // record means “this reference has been handled”; further retries belong to a user action.
      // Bounded retry: insertion may fail because the editor is not focused yet or the revision just
      // changed, but it must never retry every round — that would add one citation per second. After
      // three failures, record it as handled and leave retries to a user action.
      if (!store.hasInserted(delivery.referenceId)) {
        const attempts = insertAttempts.get(delivery.referenceId) ?? 0
        if (attempts >= MAX_INSERT_ATTEMPTS) {
          store.markInserted(delivery.referenceId)
          insertAttempts.delete(delivery.referenceId)
        } else {
          insertAttempts.set(delivery.referenceId, attempts + 1)
          if (insertChip(delivery, sessionId)) {
            store.markInserted(delivery.referenceId)
            insertAttempts.delete(delivery.referenceId)
          }
        }
      }
      return existed ? { kind: 'rendered' } : { kind: 'recovered', from: 'snapshot' }
    }

    // 'prepared' | 'draft-applied': gate the ACK on assets + a durable draft.
    const missing = assetStore.missing(required)
    if (missing.length > 0) return { kind: 'waiting-assets', missing }

    const draft = ensureDraft(delivery, sessionId, delivery.state)
    if (!draft.ok) return { kind: 'save-failed', reason: draft.reason ?? 'draft not saved' }
    if (draft.draftRev < 1) return { kind: 'save-failed', reason: 'no saved draft revision' }

    const phases: DeliveryAckPhase[] = []
    try {
      if (delivery.state === 'prepared') {
        await http.ack({
          intentId: delivery.intentId,
          draftRev: draft.draftRev,
          assetKeys: required,
          phase: 'draft-applied',
        })
        phases.push('draft-applied')
      }
      await http.ack({
        intentId: delivery.intentId,
        draftRev: draft.draftRev,
        assetKeys: required,
        phase: 'acknowledged',
      })
      phases.push('acknowledged')
    } catch (error: unknown) {
      return { kind: 'ack-pending', reason: errorMessage(error) }
    }
    store.setDeliveryState(delivery.referenceId, 'acknowledged')
    queue.acknowledge(delivery.intentId)
    return { kind: 'acknowledged', draftRev: draft.draftRev, assetKeys: required, phases }
  }

  /**
   * Outcomes that must be retried. The server returns `sequence > since`, so a
   * cursor that advanced past them would strand the reference forever: the
   * card would never appear even after the network recovered.
   */
  const RETRYABLE: ReadonlySet<ApplyOutcome['kind']> = new Set(['waiting-assets', 'save-failed', 'ack-pending'])

  const runCycle = async (
    response: DeliveriesResponse,
    sessionId: string,
    isActive?: () => boolean,
  ): Promise<PollReport> => {
    // Recover any archive an accepted send left pending when storage was at
    // quota. Idempotent and write-free when nothing is pending.
    flushPendingArchives()
    await flushConsumptions()
    const outcomes: { intentId: string; outcome: ApplyOutcome }[] = []
    let since = draftStoreFor(sessionId).state().since
    // Lowest sequence that still has unfinished work. The cursor may not pass it.
    let blockedAt = Number.POSITIVE_INFINITY
    // A record belonging to another session is not ours to skip past: advancing
    // the cursor for it would drop a delivery of OUR own that shares the range.
    let foreign = false
    // True while every record seen so far belongs to another session.
    let foreignOnly = true
    let issue: string | undefined
    // Processing errors are recorded here, NEVER written into the transport's
    // lastError (that would make availabilityOf misreport "plugin not started").
    const internalErrors: string[] = []
    for (const delivery of response.deliveries) {
      // A session switch can land while a previous cycle is still awaiting a
      // delivery. Stop before touching the OLD session again (no ACK, no cursor).
      if (isActive !== undefined && !isActive()) {
        return { sessionId, since, outcomes, ...(internalErrors.length > 0 ? { internalErrors } : {}) }
      }
      let outcome: ApplyOutcome
      try {
        outcome = await processDelivery(delivery, sessionId)
      } catch (error: unknown) {
        // One malformed delivery must not abort the whole batch or strand the
        // cursor. Record it as retryable and keep processing the rest.
        const lastCycleError = errorMessage(error)
        internalErrors.push(lastCycleError)
        outcome = { kind: 'ack-pending', reason: lastCycleError }
      }
      outcomes.push({ intentId: delivery.intentId, outcome })
      if (outcome.kind === 'skipped' && outcome.reason === 'wrong-session') { foreign = true; continue }
      foreignOnly = false
      if (outcome.kind !== 'skipped') markDirty()
      if (RETRYABLE.has(outcome.kind)) {
        if (delivery.sequence < blockedAt) blockedAt = delivery.sequence
        if (issue === undefined) issue = DELIVERY_ISSUES[outcome.kind]
      } else if (delivery.sequence > since) {
        since = delivery.sequence
      }
    }
    // Temporary diagnostics: expose this round's per-delivery disposition on window to locate “deliveries exist but no card appears”.
    // The banner follows the newest cycle: it appears while work is stuck and
    // clears by itself as soon as that work lands.
    if (issues.get(sessionId) !== issue) { issues.set(sessionId, issue); markDirty() }
    // A batch made only of OTHER sessions' deliveries used to pin the cursor at
    // `since` forever, replaying the same records every 1.5 s. With no own
    // unfinished work it is safe to jump to the queue's global high-water mark.
    const noRetryable = blockedAt === Number.POSITIVE_INFINITY
    const highest = foreignOnly && foreign && noRetryable
      ? Math.max(since, response.sequence)
      : foreign ? since : Math.max(since, response.sequence)
    // Retryable work pins the cursor below itself; the next poll asks for it again.
    const next = noRetryable ? highest : Math.min(highest, blockedAt - 1)
    // setSince short-circuits when the value is unchanged (no needless
    // JSON.stringify + localStorage write on a steady-state poll).
    draftStoreFor(sessionId).setSince(next)
    return { sessionId, since: next, outcomes, ...(internalErrors.length > 0 ? { internalErrors } : {}) }
  }

  const bindSession = (sessionId: string): void => {
    const key = referenceOwnerKey(sessionId)
    if (key === '' || boundSessions.has(key)) return
    boundSessions.add(key)
    // Materialize the stores once. Only the host-selected conversation is polled;
    // hidden docks keep isolated state without competing for insertion into an unavailable editor.
    draftStoreFor(key)
    assetStoreFor(key)
  }
  if (current !== '') bindSession(current)

  let lastReport: PollReport | undefined
  /** Only after an explicit start() does session binding automatically restart polling (tests drive pollOnce manually). */
  let pollingRequested = false
  const poller = createDeliveryPoller({
    http,
    getSessionId: () => current,
    getSince: () => draftStoreFor(current).state().since,
    onCycle: async (response, sessionId, isActive) => {
      const report = await runCycle(response, sessionId, isActive)
      // A switch mid-cycle invalidates this (OLD session) report.
      if (isActive !== undefined && !isActive()) return
      lastReport = report
      // Publish from the poll path too: the interval is what delivers a card
      // while the user is not touching the UI.
      publish()
    },
    // A settled poll must publish even when onCycle never ran (network failure
    // / 404 / plugin not running), otherwise useSyncExternalStore keeps the
    // cached "ok" banner on screen forever.
    onSettled: () => { publish() },
    ...(options.pollIntervalMs === undefined ? {} : { intervalMs: options.pollIntervalMs }),
    ...(options.scheduler === undefined ? {} : { scheduler: options.scheduler }),
    cancellation,
  })

  /**
   * Retire the references a just-accepted send carried, in TWO phases.
   *
   * They are now message content, not draft state: leaving them in the store
   * made the next send attach the same quote again. The old single-step archive
   * copied the full FrozenSnapshot into `sent` and persisted BEFORE removing it
   * — at a tight localStorage quota that copy threw, so the removal never ran,
   * the card stayed, the next message repeated
   * the reference, and the throw bubbled out of the send as a false failure
   * even though the Host had already accepted the prompt.
   *
   * Phase 1 (`retire`) is a light, atomic MOVE out of the draft groups into a
   * `pendingArchive` marker: it never copies the full snapshot, so it succeeds
   * even at that quota. This is the step that MUST leave no draft residue.
   * Phase 2 (`flushPendingArchive`) writes the archive into `sent`, deduplicated
   * by referenceId; it may fail on quota and is then retried, with the pending
   * marker surviving until it succeeds. Neither phase can turn an accepted send
   * into a failure: the whole operation is best-effort and never throws.
   *
   * Only `referenceIds` — the set frozen when the content was projected — are
   * consumed. A reference added while the send was in flight stays in the draft.
   * @param sessionId - the session whose references were submitted.
   * @param referenceIds - exactly the references that send carried.
   */
  const consumeSubmitted = (sessionId: string, referenceIds: readonly string[]): Promise<void> => {
    const store = draftStoreFor(sessionId)
    for (const reflection of store.state().reflections) {
      if (referenceIds.includes(reflection.referenceId)) {
        pendingConsumptions.set(JSON.stringify([sessionId, reflection.intentId]), { sessionId, intentId: reflection.intentId })
      }
    }
    try {
      // Phase 1: atomically retire (no full-snapshot copy; always clears the draft).
      const retired = store.retire(referenceIds)
      for (const referenceId of retired) {
        try { queue.markDeleted(referenceId) } catch { /* tombstone is idempotent; the poller retries */ }
      }
      // Phase 2: durable archive, deduplicated by referenceId. A quota failure
      // keeps the pending marker for the next commit / poll / retrySubmitted.
      store.flushPendingArchive()
    } catch {
      // Never let a LOCAL cleanup error bubble out: the Host already accepted
      // the message. Any pending marker is flushed by the poller / next commit.
    }
    markDirty()
    publish()
    return flushConsumptions()
  }

  const referenceDetail = (referenceId: string): (StoredReflection & { readonly sessionId: string; readonly card: CardViewModel }) | undefined => {
    draftStoreFor(current)
    for (const [sessionId, store] of stores) {
      // A reference carried by a sent message lives in the archive, not in the
      // draft: its source link must keep working after the card clears. It may
      // also sit in `pendingArchive` between an accepted send's retire and the
      // durable archive (quota failure), so resolve that window too — otherwise
      // the sent message's link would read "source unavailable" until quota recovers.
      const reflection = store.state().reflections.find(entry => entry.referenceId === referenceId)
        ?? store.sentReflection(referenceId)
        ?? store.pendingReflection(referenceId)
      if (reflection === undefined) continue
      const index = store.state().reflections.indexOf(reflection) + 1
      return { ...reflection, sessionId, card: buildCardViewModel(reflection, assetStoreFor(sessionId), index || 1) }
    }
    return undefined
  }

  const ownerFor = (referenceId: string): RevealOwner | undefined => {
    const detail = referenceDetail(referenceId)
    if (detail === undefined) return undefined
    const { snapshot } = detail
    return {
      sessionId: referenceOwnerKey(snapshot.owner.sessionId ?? detail.sessionId),
      browserSessionId: detail.browserSessionId,
      label: snapshot.source.title,
      ...(snapshot.source.frameRoute === undefined ? {} : { frameRoute: snapshot.source.frameRoute }),
      ...(snapshot.source.frameSelector === undefined ? {} : { frameSelector: snapshot.source.frameSelector }),
    }
  }

  const revealer = createProductionRevealer({
    http,
    resolveOwner: ownerFor,
    currentSessionId: () => current,
    onActivate: activateUri,
    // A failed reply-side source link (linkSpec.onActivate) now surfaces the
    // same dock hint as the document-level bridge (B6). A retry in progress
    // stays quiet: intermediate "still on the wrong page" hints would flash
    // while the source page is loading.
    report: status => { if (mutedReveal === 0) showReveal(status) },
  })

  const revealReference = (referenceId: string, partId?: string): Promise<RevealStatus> => {
    if (!disposed && pendingReveal?.intent === revealIntent && pendingReveal.referenceId === referenceId && pendingReveal.partId === partId) {
      return pendingReveal.promise
    }
    const promise = performReveal(referenceId, partId)
    const pending = { referenceId, partId, intent: revealIntent, promise }
    pendingReveal = pending
    const clear = (): void => { if (pendingReveal === pending) pendingReveal = undefined }
    void promise.then(clear, clear)
    return promise
  }

  const performReveal = async (referenceId: string, partId?: string): Promise<RevealStatus> => {
    sourceOpening?.abort()
    const opening = new AbortController()
    sourceOpening = opening
    const intent = ++revealIntent
    // Reveal ownership comes from the frozen reference, not from whichever dock mounted last.
    const active = (): boolean => !disposed && intent === revealIntent
    const uri = encodeBrowserRefUri({ referenceId, ...(partId === undefined ? {} : { partId }) })
    const attempt = async (sourcePageId?: string): Promise<RevealStatus> => {
      if (!active()) return 'superseded'
      mutedReveal += 1
      try { return await revealer.activate(uri, { sourcePageId }) }
      finally { mutedReveal -= 1 }
    }
    let status = await attempt()
    const bridgeFailure = (): string | undefined => {
      const reason = revealer.lastReason()
      return reason?.includes('桥接版本过旧') || reason?.includes('浏览器桥接不可用') ? reason : undefined
    }
    let sourceFailure: string | undefined
    try {
      const url = referenceDetail(referenceId)?.snapshot.source.pageUrl
      if (active() && bridgeFailure() === undefined && (status === 'session-unavailable' || status === 'page-mismatch' || status === 'unavailable') && url && sourceOpener !== undefined) {
        const owner = referenceDetail(referenceId)
        const ready = await sourceOpener(url, opening.signal, owner?.sessionId ?? current)
        const detail = referenceDetail(referenceId)
        if (!active()) return 'superseded'
        status = ready.reveal !== undefined && detail !== undefined
          ? await ready.reveal(detail.snapshot, partId, opening.signal)
          : await attempt(ready.pageId)
      }
    } catch (error) {
      status = 'unavailable'
      sourceFailure = errorMessage(error)
    }
    if (!active()) return 'superseded'
    showReveal(status, sourceFailure ?? bridgeFailure(), referenceId)
    return status
  }

  const snapshot = (sessionId = current): DockSnapshot => {
    const key = referenceOwnerKey(sessionId)
    const issue = issues.get(key)
    const availability = availabilityOf(poller.lastError)
    // The availability status is part of the cached view: a transport that went
    // from ok to offline must rebuild the snapshot even when no card changed,
    // otherwise the banner would only appear on the next unrelated repaint.
    const cached = cachedSnapshots.get(key)
    if (cached !== undefined
      && cached.availability.status === availability.status
      && cached.issue === issue) {
      return cached
    }
    const store = draftStoreFor(key)
    const assetStore = assetStoreFor(key)
    const cards = store.state().reflections
      .filter(reflection => !store.isTombstoned(reflection.referenceId))
      .map((reflection, index) => buildCardViewModel(reflection, assetStore, index + 1))
    const next: DockSnapshot = {
      sessionId: key,
      revision: published,
      cards,
      availability,
      ...lastReveal === undefined || lastReveal.message === '' ? {} : { reveal: lastReveal },
      ...issue === undefined ? {} : { issue },
    }
    cachedSnapshots.set(key, next)
    return next
  }

  /**
   * Remove a card's references for good.
   *
   * Removal is final: the card is tombstoned in the draft store, dropped from
   * the delivery queue and removed on the plugin side in one step, so the next
   * send simply does not see it (there is no window in which it can be undone).
   */
  const quotesSeen = new Set<string>()
  const attachedImages = new Map<string, readonly string[]>()

  const removeReferences = (sessionId: string, ids: readonly string[]): void => {
    if (ids.length === 0) return
    const store = draftStoreFor(sessionId)
    for (const referenceId of ids) {
      const reflection = store.state().reflections.find(entry => entry.referenceId === referenceId)
      const intentId = reflection?.intentId ?? findIntentId(queue, referenceId)
      store.remove(referenceId)
      queue.markDeleted(referenceId)
      if (intentId !== undefined) {
        void http.remove(intentId).catch(() => undefined)
      }
    }
    markDirty()
    publish()
  }

  const runtime: ProductionRuntime = {
    currentSessionId: () => current,
    onSessionChange(listener) {
      sessionListeners.add(listener)
      return () => { sessionListeners.delete(listener) }
    },
    noteDraft(sessionId, draft) {
      if (disposed) return
      sessionId = referenceOwnerKey(sessionId)
      const previous = lastDrafts.get(sessionId) ?? ''
      lastDrafts.set(sessionId, draft)
      const store = draftStoreFor(sessionId)
      const ids = store.state().groups.map(group => group.referenceId)
      // After upstream accepts the message it clears the draft: retire all references in this session at that moment, and the input capsules disappear with them.
      if (draft.trim() === '') {
        if (previous.trim() !== '' && ids.length > 0) void consumeSubmitted(sessionId, ids)
        return
      }
      // The host quote is what gets sent, so it is the single source of truth: once a quote has been
      // seen in the draft, the user deleting it removes its card too.
      const removed: string[] = []
      for (const referenceId of ids) {
        const key = `${sessionId} ${referenceId}`
        if (draft.includes(encodeBrowserRefUri({ referenceId }))) quotesSeen.add(key)
        else if (quotesSeen.delete(key)) {
          removed.push(referenceId)
          const images = attachedImages.get(key)
          attachedImages.delete(key)
          if (images !== undefined) {
            try { hostInputFor(sessionId).removeAttachments?.(images) } catch { /* the user can still remove them in the composer */ }
          }
        }
      }
      if (removed.length > 0) removeReferences(sessionId, removed)
    },
    setSession(sessionId) {
      sessionId = referenceOwnerKey(sessionId)
      if (disposed || sessionId === current) return
      sourceOpening?.abort()
      revealIntent += 1
      clearRevealHint()
      lastReveal = undefined
      // A switch must not hand the NEW conversation the OLD session's report.
      lastReport = undefined
      current = sessionId
      // Lazily materialise the new session's stores from persisted state so a
      // switch instantly exposes its recovered cards/assets/cursor.
      draftStoreFor(sessionId)
      assetStoreFor(sessionId)
      bindSession(sessionId)
      poller.setSession(sessionId)
      // Self-healing: in dev the plugin fiber can be hot-replaced and remounted; the old instance's
      // disposer stops polling while the dock remains on the page. That produces “deliveries never
      // appear on cards and sending stays disabled”. Every session bind verifies polling is alive and
      // restarts it when stopped.
      if (pollingRequested && !disposed && !poller.isPolling()) poller.start()
      for (const listener of sessionListeners) listener(sessionId)
      markDirty()
      publish()
    },
    async pollOnce() {
      const response = await poller.pollOnce()
      publish()
      return response === undefined ? undefined : lastReport
    },
    start() {
      pollingRequested = true
      poller.start()
      if (stopWake !== undefined || typeof document === 'undefined' || typeof window === 'undefined') return
      const wake = (): void => {
        if (document.visibilityState === 'hidden') return
        void poller.pollOnce().catch(() => undefined)
      }
      window.addEventListener('focus', wake)
      document.addEventListener('visibilitychange', wake)
      stopWake = () => {
        window.removeEventListener('focus', wake)
        document.removeEventListener('visibilitychange', wake)
      }
    },
    stop() {
      stopWake?.()
      stopWake = undefined
      poller.stop()
    },
    dispose() {
      if (disposed) return
      clearRevealHint()
      stopWake?.()
      stopWake = undefined
      poller.dispose()
      revealer.dispose()
      queue.dispose()
      for (const store of stores.values()) store.dispose()
      for (const assetStore of assets.values()) assetStore.dispose()
      stores.clear()
      assets.clear()
      disposed = true
      sourceOpening?.abort()
    },
    get disposed() { return disposed },
    poller,
    cancellation,
    bindSession,
    cards(sessionId) {
      return snapshot(sessionId).cards
    },
    snapshot,
    subscribe(listener) {
      if (disposed) return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    availability() {
      return availabilityOf(poller.lastError)
    },
    ownerFor,
    setComment(referenceId, comment) {
      if (disposed) return false
      for (const store of stores.values()) {
        if (store.state().reflections.some(entry => entry.referenceId === referenceId)) {
          const changed = store.setComment(referenceId, comment)
          if (changed) { markDirty(); publish() }
          return changed
        }
      }
      // A card that was never materialised in a live store (recovered later).
      return false
    },
    async removeCard(referenceId, sessionId = current) {
      sessionId = referenceOwnerKey(sessionId)
      const store = draftStoreFor(sessionId)
      if (!store.state().reflections.some(entry => entry.referenceId === referenceId)) return
      removeReferences(sessionId, [referenceId])
    },
    revealReference,
    setSourceOpener(opener) { sourceOpener = opener },
    referenceDetail,
    activateUri,
    revealer,
    exportBundle(format, sessionId) {
      return http.exportBundle(format, sessionId ?? current)
    },
    importBundle(zip) { return http.importBundle(zip) },
    draftState(sessionId) { return draftStoreFor(sessionId ?? current).state() },
    assetStore(sessionId) { return assetStoreFor(sessionId ?? current) },
  }

  return runtime
}

/** Recover an intent id from the queue's persisted deliveries by referenceId. */
function findIntentId(queue: DeliveryQueue, referenceId: string): string | undefined {
  return queue.snapshot().find(delivery => delivery.referenceId === referenceId)?.intentId
}
