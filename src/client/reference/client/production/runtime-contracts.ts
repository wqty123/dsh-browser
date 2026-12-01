import type { KeyValueStorage } from '../types.ts'
import type { ReferenceSourcePage } from '../../../browser/iframe-reference.ts'
import type { TextPosition } from '../ordered-submission.ts'
import type { HostInputFace, SessionDraftStore, StoredReflection } from './draft-adapter.ts'
import type { AssetStore } from './asset-store.ts'
import type { CardViewModel } from './reference-card.ts'
import type { RevealStatus } from '../types.ts'
import type { ProductionRevealer, RevealOwner } from './reveal.ts'
import type { CancellationSource, DeliveryPoller, PollerScheduler } from './delivery-client.ts'
import type { AssetResponse, DeliveryAckPhase, ExportFormat } from './protocol.ts'
import type { ReferenceHttpClient } from './http-transport.ts'
import type { AvailabilityState } from './availability.ts'

export interface AdmitAssetResult {
  readonly receiptId?: string
}

export interface ProductionRuntimeOptions {
  readonly http: ReferenceHttpClient
  readonly storage: KeyValueStorage
  readonly initialSessionId: string
  /** Resolve the host input face for one DSH session (inputActions + input snapshot). */
  readonly hostInputFor: (sessionId: string) => HostInputFace
  /**
   * Host image/file attachment admission. Given a fetched asset it returns an
   * optional durable `receiptId`; `{}`/undefined means inline real bytes.
   * Throwing leaves the asset unbound so the next poll retries.
   */
  readonly admitAsset?: (asset: AssetResponse, sessionId: string) => Promise<AdmitAssetResult | undefined>
  readonly now?: () => number
  readonly pollIntervalMs?: number
  readonly scheduler?: PollerScheduler
  readonly textPosition?: TextPosition
  /** Shared abort source; when absent one is created and exposed on the runtime. */
  readonly cancellation?: CancellationSource
  readonly queueKey?: string
}

export type ApplyOutcome =
  | { readonly kind: 'skipped'; readonly reason: 'wrong-session' | 'tombstoned' | 'queue-deleted' | 'consumed' }
  | { readonly kind: 'rendered' }
  | { readonly kind: 'recovered'; readonly from: 'snapshot' }
  | { readonly kind: 'waiting-assets'; readonly missing: readonly string[] }
  | { readonly kind: 'save-failed'; readonly reason: string }
  | { readonly kind: 'ack-pending'; readonly reason: string }
  | {
    readonly kind: 'acknowledged'
    readonly draftRev: number
    readonly assetKeys: readonly string[]
    readonly phases: readonly DeliveryAckPhase[]
  }

export interface PollReport {
  readonly sessionId: string
  readonly since: number
  readonly outcomes: readonly { readonly intentId: string; readonly outcome: ApplyOutcome }[]
  /** Per-delivery processing errors, kept OUT of the transport's lastError. */
  readonly internalErrors?: readonly string[]
}

/** One immutable dock view: stable identity until the runtime actually changes. */
export interface DockSnapshot {
  readonly sessionId: string
  readonly revision: number
  readonly cards: readonly CardViewModel[]
  readonly availability: AvailabilityState
  /** Outcome of the last "return to original text" attempt, so a failure is never silent. */
  readonly reveal?: { readonly status: string; readonly message: string; readonly referenceId?: string }
  /** Why a captured reference has not reached the composer yet, in one sentence. */
  readonly issue?: string
}

/**
 * Human copy for a reveal attempt; only failures are worth interrupting for.
 *
 * Each failure names its own cause. One shared sentence for all of them made a
 * page that merely scrolled away read as "the sidebar browser is broken".
 */
export const REVEAL_MESSAGES: Readonly<Record<string, string>> = {
  revealed: '',
  cancelled: '已取消定位。',
  superseded: '已切换到更新的定位请求。',
  'unknown-reference': '这条引用已不在当前会话中，无法回到原文。',
  'session-mismatch': '这条引用属于另一个会话，无法在当前会话定位。',
  'not-found': '这条引用的原文记录已不存在。',
  'session-unavailable': '侧栏网页已不在原来的标签页里，无法回到原文。',
  'page-mismatch': '侧栏当前打开的是另一个页面，无法定位原文。',
  missing: '侧栏页面里已找不到这段文字，页面内容可能已变化。',
  ambiguous: '这段文字在页面里出现多处，无法确定是哪一处。',
  unavailable: '侧栏网页没有响应，无法定位原文（页面可能正在加载或已关闭）。',
}

/**
 * Why a captured reference is not on screen yet.
 *
 * The delivery stays on the server and is retried, so the card eventually
 * appears; until then the dock has to say so. A capture that silently produces
 * nothing is the single most confusing state this feature can be in.
 */
export const DELIVERY_ISSUES: Readonly<Record<string, string>> = {
  'waiting-assets': '引用里的图片还在读取，稍后会自动加入。',
  'save-failed': '引用已捕获，但当前输入框暂不可写，恢复后会自动加入。',
  'ack-pending': '引用已加入，正在确认…',
}

/** Maximum quote-insertion attempts; beyond this give up so every polling round does not write again. */
export const MAX_INSERT_ATTEMPTS = 3

export interface ProductionRuntime {
  currentSessionId(): string
  /** Subscribe to session switches (including when the session id changes from empty to known); returns unsubscribe. */
  onSessionChange(listener: (sessionId: string) => void): () => void
  setSession(sessionId: string): void
  /** Hand the current draft to the runtime on every dock render: non-empty → empty means sent, so retire this session's references. */
  noteDraft(sessionId: string, draft: string): void
  /** One poll cycle; also the body of the interval. Returns a content-level report. */
  pollOnce(): Promise<PollReport | undefined>
  start(): void
  stop(): void
  dispose(): void
  readonly disposed: boolean
  readonly poller: DeliveryPoller
  readonly cancellation: CancellationSource
  /** Bind one conversation dock. Binding is idempotent and never switches another dock away. */
  bindSession(sessionId: string): void
  /** Dock cards for one conversation (content-complete view models). */
  cards(sessionId?: string): readonly CardViewModel[]
  /**
   * Stable, declarative view of the dock: the SAME object identity until
   * something actually changed. `subscribe` + this method are what the React
   * dock reads through `useSyncExternalStore`, so a delivery that lands in the
   * background repaints without the user typing.
   */
  snapshot(sessionId?: string): DockSnapshot
  /** Subscribe to dock changes (delivery, comment edit, removal, session switch). */
  subscribe(listener: () => void): () => void
  /**
   * Explicit delivery availability. A 404 -> plugin-too-old, a malformed body
   * -> delivery-unavailable, a network failure -> offline, success -> ok.
   * Never a silent "empty but healthy" state.
   */
  availability(): AvailabilityState
  /** All sessions' reflections, for reveal routing. */
  ownerFor(referenceId: string): RevealOwner | undefined
  /** Remove a card for good: tombstoned locally and dropped on the plugin side. */
  removeCard(referenceId: string, sessionId?: string): Promise<void>
  /** Jump the sidebar browser back to a reference's source text and highlight it. */
  revealReference(referenceId: string, partId?: string): Promise<RevealStatus>
  /**
   * "Open this URL in the sidebar browser", supplied by the client shell.
   *
   * Reveal needs it to actually GO to the source: when the sidebar shows
   * another page (or none at all) the only useful answer is to open the stored
   * URL there and try again, not to explain that it could not.
   */
  setSourceOpener(opener: ((url: string, signal: AbortSignal, sessionId?: string) => Promise<ReferenceSourcePage>) | undefined): void
  /** Displayable details for one reference (used by the message-capsule hover card). */
  referenceDetail(referenceId: string): (StoredReflection & { readonly sessionId: string; readonly card: CardViewModel }) | undefined
  /** Activate a canonical `dsh-browser-ref:` URI (reply-side link bridge). */
  activateUri(uri: string): Promise<RevealStatus>
  /** Edit the draft's own copy of the user's note (§5); never rewrites the snapshot. */
  setComment(referenceId: string, comment: string): boolean
  /** Production revealer (activate a `dsh-browser-ref:` link). */
  readonly revealer: ProductionRevealer
  exportBundle(format: ExportFormat, sessionId?: string): Promise<Uint8Array>
  importBundle(zip: Uint8Array): Promise<unknown>
  /** Introspection for tests/recovery assertions. */
  draftState(sessionId?: string): Readonly<ReturnType<SessionDraftStore['state']>>
  assetStore(sessionId?: string): AssetStore
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

