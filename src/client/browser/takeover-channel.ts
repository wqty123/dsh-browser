import { referenceOwnerKey } from '../../reference-owner.ts'
import { TAKEOVER_ROUTE, type TakeoverNotice, type TakeoverSummary } from '../../takeover-protocol.ts'

/** Poll cadence during an active (or pending) takeover. Must stay below the host's 3 s active window. */
export const TAKEOVER_POLL_MS = 400
/** Idle backoff cap; still within the host's 3 s active window so takeover adoption stays responsive. */
export const TAKEOVER_IDLE_MAX_POLL_MS = 2_000

export interface TakeoverTimers {
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const liveTimers: TakeoverTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/** Visibility seam for pausing the poller while the sidebar is hidden. */
export interface TakeoverVisibility {
  hidden(): boolean
  subscribe(listener: () => void): () => void
}

const liveVisibility: TakeoverVisibility = {
  hidden: () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
  subscribe(listener) {
    if (typeof document === 'undefined') return () => {}
    document.addEventListener('visibilitychange', listener)
    return () => document.removeEventListener('visibilitychange', listener)
  },
}

/** Delay before the next poll after `idlePolls` consecutive polls without a notice. */
export function takeoverPollDelay(idlePolls: number): number {
  if (idlePolls <= 0) return TAKEOVER_POLL_MS
  return Math.min(TAKEOVER_IDLE_MAX_POLL_MS, TAKEOVER_POLL_MS * 2 ** idlePolls)
}

export interface TakeoverState {
  readonly notice?: TakeoverNotice
  readonly error?: boolean
}

function sameNotice(left?: TakeoverNotice, right?: TakeoverNotice): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.id === right.id && left.phase === right.phase && left.reason === right.reason && left.instructions === right.instructions
}

/** Compare normalized takeover UI state so an unchanged poll reuses the previous object. */
export function sameTakeoverState(left: TakeoverState, right: TakeoverState): boolean {
  return (left.error === true) === (right.error === true) && sameNotice(left.notice, right.notice)
}

/** Build the next takeover UI state, reusing `previous`'s identity when nothing changed. */
export function nextTakeoverState(previous: TakeoverState, notice?: TakeoverNotice, error?: boolean): TakeoverState {
  const next: TakeoverState = {
    ...notice === undefined ? {} : { notice },
    ...error === true ? { error: true } : {},
  }
  return sameTakeoverState(previous, next) ? previous : next
}

const readers = new Map<string, { owner: string; read: (signal: AbortSignal) => Promise<TakeoverSummary> }>()

export function registerTakeoverSummary(pageId: string, owner: string, read: (signal: AbortSignal) => Promise<TakeoverSummary>): () => void {
  const reader = { owner: referenceOwnerKey(owner), read }
  readers.set(pageId, reader)
  return () => { if (readers.get(pageId) === reader) readers.delete(pageId) }
}

export async function readTakeoverSummary(pageId: string, owner: string, signal: AbortSignal): Promise<TakeoverSummary> {
  const reader = readers.get(pageId)
  if (!reader || reader.owner !== referenceOwnerKey(owner)) throw new Error('takeover source is unavailable')
  return reader.read(signal)
}

export function connectBrowserTakeover(options: {
  readonly owner: string
  readonly tabId: string
  readonly pageId: string
  readonly current: () => { url: string; active: boolean; navigationUrl?: string }
  readonly changed: (notice?: TakeoverNotice, error?: boolean) => void
  /** Test seam for deterministic polling; production uses the global timers. */
  readonly timers?: TakeoverTimers
  /** Test seam for hidden-page pausing; production follows document.visibilityState. */
  readonly visibility?: TakeoverVisibility
}, signal: AbortSignal): { answer(outcome: 'done' | 'skipped'): Promise<void> } {
  const timers = options.timers ?? liveTimers
  const visibility = options.visibility ?? liveVisibility
  let lease: string | undefined, notice: TakeoverNotice | undefined, timer: unknown
  let answering = false, stopped = false, checking = false, idlePolls = 0
  let stopVisibility: () => void = () => {}
  let emitted: TakeoverState = {}
  const emit = (activeNotice?: TakeoverNotice, error?: boolean): void => {
    const next: TakeoverState = {
      ...activeNotice === undefined ? {} : { notice: activeNotice },
      ...error === true ? { error: true } : {},
    }
    if (sameTakeoverState(emitted, next)) return
    emitted = next
    options.changed(next.notice, next.error)
  }
  const post = async (body: object): Promise<{ lease?: string; notice?: TakeoverNotice }> => {
    const response = await fetch(TAKEOVER_ROUTE, { method: 'POST', credentials: 'include',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal })
    if (!response.ok) {
      if (response.status === 400) lease = undefined
      throw new Error('browser takeover channel unavailable')
    }
    return response.json()
  }
  const schedule = (delay: number): void => {
    if (stopped || signal.aborted || visibility.hidden()) return
    timer = timers.setTimeout(() => {
      timer = undefined
      if (!stopped && !signal.aborted) void poll()
    }, delay)
  }
  const poll = async (): Promise<void> => {
    if (stopped || signal.aborted || checking || visibility.hidden()) return
    checking = true
    try {
      let returnedNotice: TakeoverNotice | undefined
      try {
        if (!lease) {
          const registered = await post({ operation: 'register', owner: options.owner, tabId: options.tabId, pageId: options.pageId, ...options.current() })
          lease = registered.lease
          if (!lease) throw new Error('browser takeover lease missing')
        }
        const result = await post({ operation: 'poll', lease, ...options.current() })
        if (stopped || signal.aborted) return
        returnedNotice = result.notice
        notice = result.notice
        emit(notice?.phase === 'waiting' && !answering ? notice : undefined)
        if (notice?.phase === 'summary' && options.pageId.startsWith('iframe:')) {
          const summary = await readTakeoverSummary(options.pageId, options.owner, AbortSignal.any([signal, AbortSignal.timeout(5000)]))
          if (stopped || signal.aborted) return
          await post({ operation: 'summary', lease, id: notice.id, summary })
        }
      } catch {
        if (!stopped && !signal.aborted) {
          returnedNotice = undefined
          emit(undefined)
        }
      }
      if (stopped || signal.aborted) return
      idlePolls = returnedNotice === undefined ? Math.min(idlePolls + 1, 8) : 0
      schedule(takeoverPollDelay(idlePolls))
    } finally { checking = false }
  }
  const onVisibilityChange = (): void => {
    if (stopped || signal.aborted) return
    if (visibility.hidden()) {
      if (timer !== undefined) { timers.clearTimeout(timer); timer = undefined }
      return
    }
    if (timer !== undefined) { timers.clearTimeout(timer); timer = undefined }
    if (checking) return
    idlePolls = 0
    void poll()
  }
  const stop = (): void => {
    if (stopped) return
    stopped = true
    stopVisibility()
    if (timer !== undefined) { timers.clearTimeout(timer); timer = undefined }
    emit(undefined)
    if (lease) void fetch(TAKEOVER_ROUTE, { method: 'POST', credentials: 'include', keepalive: true,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operation: 'remove', lease }) }).catch(() => {})
  }
  signal.addEventListener('abort', stop, { once: true })
  stopVisibility = visibility.subscribe(onVisibilityChange)
  if (signal.aborted) stop()
  else void poll()
  return { async answer(outcome) {
    if (!notice || notice.phase !== 'waiting' || answering || signal.aborted) return
    answering = true
    const current = notice
    emit(undefined)
    try { await post({ operation: 'answer', lease, id: current.id, outcome }) }
    catch { if (!signal.aborted && !stopped) emit(current, true) }
    finally { answering = false }
  } }
}
