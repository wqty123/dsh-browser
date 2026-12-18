/**
 * The one place that decides which task owns which browser session.
 *
 * Every tool call reaches a session through a task key. The rules that used to be spread over the
 * tool layer live here instead: a session has at most one owner, concurrent first opens share one
 * pending open, a dead session is never handed back, and every way a session ends — reset, owner
 * dispose, replacement, process exit — goes through {@link SessionAuthority.release} /
 * {@link SessionAuthority.close}, which detach first and close second, exactly once.
 * @module dsh-browser/browser/session-authority
 */

import { browserSessionHandle, type BrowserSessionHandle } from './handles.ts'
import { BrowserError, type BrowserSessionId } from './types.ts'

/** What the authority needs from the browser seam. `BrowserRuntime` satisfies it. */
export interface SessionCarrier {
  open(label?: string): Promise<BrowserSessionId>
  exists(session: BrowserSessionId): boolean
  close(session: BrowserSessionId, options?: { readonly releasePages?: boolean }): Promise<void>
}

/** A scope whose disposal ends the sessions it owns (an agent's Cordis context). */
export interface SessionOwnerScope {
  effect(callback: () => () => void): unknown
}

/** Why a session is being detached or closed. */
export type SessionEndReason =
  | 'reset' | 'dispose' | 'replaced' | 'dead' | 'forget' | 'process-exit'
  | 'switch-surface' | 'retry' | 'open-failed'

/** One step of a session's end, in the order the authority performs them. */
export interface SessionLifecycleEvent {
  readonly step: 'detach' | 'close' | 'closed' | 'close-failed'
  readonly reason: SessionEndReason
  readonly session: BrowserSessionId
  readonly key?: string
}

export interface SessionAuthorityOptions {
  /** Observes every lifecycle step; for diagnostics and tests. Must not throw. */
  readonly observe?: (event: SessionLifecycleEvent) => void
}

/**
 * Register a cleanup that runs once when the process exits.
 *
 * A single hook per process, holding a list of callbacks, rather than one listener per
 * session: sessions come and go, listeners do not, and Node warns when a listener count
 * passes ten.
 */
export const exitCleanups = new Set<() => void>()
let exitHookInstalled = false
export function registerExitCleanup(cleanup: () => void): void {
  exitCleanups.add(cleanup)
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.on('exit', () => {
    for (const run of exitCleanups) {
      try { run() } catch { /* exiting; nothing useful to do */ }
    }
  })
}

/** Ownership and lifetime of task browser sessions for one plugin apply. */
export class SessionAuthority {
  readonly #sessions = new Map<string, BrowserSessionId>()
  readonly #pending = new Map<string, Promise<BrowserSessionId>>()
  readonly #panels = new Map<string, string>()
  private readonly owners = new Map<BrowserSessionId, string>()
  private readonly closing = new Map<BrowserSessionId, Promise<void>>()
  private static readonly MAX_RETIRED = 4096
  private readonly retired = new Set<BrowserSessionId>()
  private readonly exitHooks = new Map<BrowserSessionId, () => void>()
  private readonly observe: ((event: SessionLifecycleEvent) => void) | undefined

  constructor(options: SessionAuthorityOptions = {}) {
    this.observe = options.observe
  }

  /** The session currently mapped to a task, without checking whether the carrier still has it. */
  sessionFor(key: string): BrowserSessionId | undefined {
    return this.#sessions.get(key)
  }

  /** The shared in-flight first open for a task, when one exists. */
  pendingOpenFor(key: string): Promise<BrowserSessionId> | undefined {
    return this.#pending.get(key)
  }

  /** The URL currently placed in the task's sidebar panel. */
  panelFor(key: string): string | undefined {
    return this.#panels.get(key)
  }

  /** A copy of current task/session mappings for diagnostics and test hooks. */
  sessionEntries(): readonly (readonly [string, BrowserSessionId])[] {
    return [...this.#sessions.entries()]
  }

  /** The task key that owns a session, if any. */
  ownerOf(session: BrowserSessionId): string | undefined {
    return this.owners.get(session)
  }

  /**
   * Refuse a session the task does not own: one mapped to a different session for this key, or
   * one claimed by another task.
   */
  assertOwned(key: string, session: BrowserSessionId): void {
    const owner = this.owners.get(session)
    if (this.#sessions.get(key) !== session || (owner !== undefined && owner !== key)) {
      throw new BrowserError(`browser: session is not owned by task "${key}"`, 'BROWSER_SESSION_OWNER_MISMATCH')
    }
  }

  /** The canonical handle for a session, after asserting the task owns it. */
  handle(key: string, session: BrowserSessionId): BrowserSessionHandle {
    this.assertOwned(key, session)
    return browserSessionHandle(key, session)
  }

  /** The task's session if it is still live; a dead one is detached and never returned. */
  live(carrier: SessionCarrier, key: string): BrowserSessionId | undefined {
    const session = this.#sessions.get(key)
    if (session === undefined) return undefined
    // The human closing a browser window ends that session, so a cached id can be stale.
    if (carrier.exists(session)) return session
    this.detach(key, 'dead', false)
    return undefined
  }

  /**
   * Resolve the task's session, opening one through `carrier` when nothing live is mapped.
   * Concurrent first calls share a single open. `admit` runs before any open and may throw to
   * refuse (capability checks, read-only callers).
   */
  async ensure(carrier: SessionCarrier, key: string, owner: SessionOwnerScope | undefined, admit?: () => void): Promise<BrowserSessionId> {
    const existing = this.live(carrier, key)
    if (existing !== undefined) return existing
    const pending = this.#pending.get(key)
    if (pending !== undefined) return pending
    admit?.()
    const settle = (): void => { if (this.#pending.get(key) === opening) this.#pending.delete(key) }
    // The task key rides along as the session label so the window title shows which task's page
    // is currently visible to the human.
    const opening: Promise<BrowserSessionId> = carrier.open(key).then(
      session => {
        settle()
        try {
          this.remember(carrier, key, owner, session)
        } catch (error) {
          void this.discard(carrier, key, session, 'open-failed').catch(() => {})
          throw error
        }
        return session
      },
      error => { settle(); throw error },
    )
    this.#pending.set(key, opening)
    return opening
  }

  /**
   * Replace the task's session only after a new one opened successfully.
   *
   * Unlike {@link ensure}, this never reuses the live mapping. That matters when the carrier
   * itself changes: a sidebar panel session can remain technically alive while no longer being
   * the carrier the caller just selected. The replacement is bound through {@link remember},
   * so the old session closes only after the new one exists; a failed open leaves the old page
   * usable.
   */
  async replace(carrier: SessionCarrier, key: string, owner: SessionOwnerScope | undefined, admit?: () => void): Promise<BrowserSessionId> {
    const prior = this.#pending.get(key)
    const opening: Promise<BrowserSessionId> = (prior ?? Promise.resolve(undefined)).catch(() => undefined).then(async () => {
      admit?.()
      const session = await carrier.open(key)
      try {
        this.remember(carrier, key, owner, session)
      } catch (error) {
        void this.discard(carrier, key, session, 'open-failed').catch(() => {})
        throw error
      }
      return session
    })
    this.#pending.set(key, opening)
    try {
      return await opening
    } finally {
      if (this.#pending.get(key) === opening) this.#pending.delete(key)
    }
  }

  /**
   * Bind (or unbind) the task's session and panel placement, tying its lifetime to `owner`.
   *
   * With an owner scope, the session closes when that scope is disposed. The shared default key
   * without one closes at process exit. A replaced session is closed. A session already owned by
   * another task is refused before anything changes.
   */
  remember(carrier: SessionCarrier, key: string, owner: SessionOwnerScope | undefined, session: BrowserSessionId | undefined, panelUrl?: string): void {
    if (session !== undefined) this.assertClaimable(key, session)
    const previous = this.#sessions.get(key)
    const previousPanelUrl = this.#panels.get(key)
    const placed = panelUrl !== undefined
    if (session === undefined) this.unbind(key)
    else this.bind(key, session)
    if (placed) this.#panels.set(key, panelUrl)
    else this.#panels.delete(key)
    if (previous === session && (previousPanelUrl !== undefined) === placed) return
    const cleanup = (): void => {
      if (this.#sessions.get(key) !== session || this.#panels.has(key) !== placed) return
      void this.release(carrier, key, 'dispose').catch(() => {})
    }
    try {
      if (owner !== undefined) owner.effect(() => cleanup)
      else if (key === 'default' && session !== undefined) this.closeAtExit(carrier, session)
    } catch (error) {
      if (this.#sessions.get(key) === session && this.#panels.has(key) === placed) {
        void this.release(carrier, key, 'open-failed').catch(() => {})
      }
      if (previous !== undefined) this.bind(key, previous)
      if (previousPanelUrl !== undefined) this.#panels.set(key, previousPanelUrl)
      throw error
    }
    if (previous !== undefined && previous !== session) void this.close(carrier, previous, 'replaced').catch(() => {})
  }

  /**
   * End the task's session: detach it (and its panel placement) first, so no caller can obtain it
   * again, then close it. Idempotent; a task with nothing mapped is a no-op.
   */
  async release(carrier: SessionCarrier, key: string, reason: SessionEndReason, options?: { readonly releasePages?: boolean }): Promise<void> {
    const session = this.detach(key, reason, true)
    if (session !== undefined) await this.close(carrier, session, reason, options)
  }

  /** Close a session this task opened but never bound; a session another task owns is left alone. */
  async discard(carrier: SessionCarrier, key: string, session: BrowserSessionId, reason: SessionEndReason): Promise<void> {
    const owner = this.owners.get(session)
    if (owner !== undefined && owner !== key) return
    if (this.#sessions.get(key) === session) return this.release(carrier, key, reason)
    return this.close(carrier, session, reason)
  }

  /**
   * Close a session through the carrier, exactly once. Concurrent callers share the same close; a
   * session already closed by this authority is not closed again until it is bound anew. The
   * carrier's `close` is invoked synchronously, so a process-exit cleanup still reaches it.
   */
  close(carrier: SessionCarrier, session: BrowserSessionId, reason: SessionEndReason, options?: { readonly releasePages?: boolean }): Promise<void> {
    const inflight = this.closing.get(session)
    if (inflight !== undefined) return inflight
    if (this.retired.has(session)) return Promise.resolve()
    this.dropExitHook(session)
    this.emit({ step: 'close', reason, session })
    const run = (async (): Promise<void> => {
      try {
        await carrier.close(session, options)
        if (!this.retired.has(session) && this.retired.size >= SessionAuthority.MAX_RETIRED) {
          const oldest = this.retired.values().next().value
          if (oldest !== undefined) this.retired.delete(oldest)
        }
        this.retired.add(session)
        this.emit({ step: 'closed', reason, session })
      } catch (error) {
        this.emit({ step: 'close-failed', reason, session })
        throw error
      } finally {
        this.closing.delete(session)
      }
    })()
    this.closing.set(session, run)
    return run
  }

  /** Drop the task's mapping without closing the session (test hook, dead sessions). */
  forget(key: string): BrowserSessionId | undefined {
    return this.detach(key, 'forget', false)
  }

  private detach(key: string, reason: SessionEndReason, placement: boolean): BrowserSessionId | undefined {
    const session = this.unbind(key)
    if (placement) this.#panels.delete(key)
    if (session !== undefined) this.emit({ step: 'detach', reason, session, key })
    return session
  }

  private assertClaimable(key: string, session: BrowserSessionId): void {
    const owner = this.owners.get(session)
    if (owner !== undefined && owner !== key) {
      throw new BrowserError(`browser: session already belongs to task "${owner}"`, 'BROWSER_SESSION_OWNER_MISMATCH')
    }
  }

  private bind(key: string, session: BrowserSessionId): void {
    this.assertClaimable(key, session)
    const previous = this.#sessions.get(key)
    if (previous !== undefined && previous !== session && this.owners.get(previous) === key) this.owners.delete(previous)
    this.#sessions.set(key, session)
    this.owners.set(session, key)
    this.retired.delete(session)
  }

  private unbind(key: string): BrowserSessionId | undefined {
    const session = this.#sessions.get(key)
    if (session === undefined) return undefined
    this.#sessions.delete(key)
    if (this.owners.get(session) === key) this.owners.delete(session)
    return session
  }

  private closeAtExit(carrier: SessionCarrier, session: BrowserSessionId): void {
    if (this.exitHooks.has(session)) return
    const hook = (): void => { void this.close(carrier, session, 'process-exit').catch(() => {}) }
    this.exitHooks.set(session, hook)
    registerExitCleanup(hook)
  }

  private dropExitHook(session: BrowserSessionId): void {
    const hook = this.exitHooks.get(session)
    if (hook === undefined) return
    this.exitHooks.delete(session)
    exitCleanups.delete(hook)
  }

  private emit(event: SessionLifecycleEvent): void {
    try { this.observe?.(event) } catch { /* observers never break cleanup */ }
  }
}
