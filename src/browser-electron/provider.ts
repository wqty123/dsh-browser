/**
 * Electron-backed browser provider: `WebContentsView` sessions driven over
 * `webContents.debugger` (CDP). The provider itself does not import Electron — it operates through the {@link ElectronBrowserViewHost} seam, which the
 * desktop shell implements with real Electron objects. That keeps this
 * package testable under plain Node and leaves the Electron dependency to the
 * shell that owns the `BrowserWindow`.
 * @module dsh-browser/browser-electron
 */

import { hostMessages } from '../../assets/browser-messages.mjs'
import { dispatchReferenceCaptureAction } from '../browser-reference/service.ts'
import { MAX_REFERENCE_COMMENT, REFERENCE_INTENT_CHANNEL, overlayScript, standaloneScript } from '../browser-reference/entry.ts'
import { noticeScript, validateFrozenCapture } from '../browser-reference/page-script.ts'
import { randomUUID } from 'node:crypto'
import type { BrowserElementTarget, BrowserHistoryEntry, BrowserProvider, BrowserSessionId, BrowserScrollRequest, VisitedPage } from '../browser/types.ts'
import { BrowserError, CDP_CARRIER_CAPABILITIES } from '../browser/types.ts'
import { browserSessionHandle, resolveSessionHandle, resolveTabHandle, sessionWireId, tabWireId, type BrowserTabWireId } from '../browser/handles.ts'
import { PROVIDER_TIMEOUTS, withTimeout, handleSendEvaluate, type BrowserUserAction, type ElectronViewHandle, type Tab, type Session, type ElectronBrowserProviderConfig } from './provider-core.ts'
import { ProviderMedia } from './provider-media.ts'

export { ELECTRON_BROWSER_PROVIDER_ID, CDP_PAGE_CAPTURE_SCREENSHOT, layoutCssZoom, layoutDeviceScale, layoutSize, toExportedCookies, toCdpCookie, CDP_RUNTIME_EVALUATE, CDP_PAGE_NAVIGATE, BROWSER_KEY_NAMES } from './provider-core.ts'
export type { ElectronBrowserViewHost, QuietRevealOptions, BrowserUserAction, ElectronViewHandle, ElectronBrowserProviderConfig, CdpNavigateParams, CdpMouseParams, CdpInsertTextParams, CdpEvaluateParams, PresentOptions, CommandOptions, ScreenshotOptions } from './provider-core.ts'

/**
 * Consecutive failed evaluations after which the reference pump forgets an
 * adopted sidebar tab. One or two misses are a navigation; five (≈6 s at the
 * pump's 1.2 s tick) mean the page the human had is gone.
 */
const DEAD_REFERENCE_TAB_MISSES = 5

/** How long a tab that stopped answering waits before the pump tries it again. */
const DEAD_REFERENCE_TAB_RETRY_MS = 15_000

/** Minimum viewport that the locate script's hit-test can use after a sidebar tab is shown. */
const MIN_USABLE_VIEWPORT_WIDTH = 200
const VIEWPORT_SETTLE_POLL_MS = 100
const VIEWPORT_SETTLE_TIMEOUT_MS = 20_000

function layoutViewportBox(metrics: unknown): { width: number; height: number } | undefined {
  if (metrics === null || typeof metrics !== 'object') return undefined
  const raw = metrics as Record<string, unknown>
  for (const key of ['cssLayoutViewport', 'layoutViewport', 'cssVisualViewport', 'visualViewport']) {
    const box = raw[key]
    if (box === null || typeof box !== 'object') continue
    const candidate = box as Record<string, unknown>
    const width = typeof candidate.clientWidth === 'number' ? candidate.clientWidth : candidate.width
    const height = typeof candidate.clientHeight === 'number' ? candidate.clientHeight : candidate.height
    if (typeof width === 'number' && Number.isFinite(width) && typeof height === 'number' && Number.isFinite(height)) {
      return { width, height }
    }
  }
  return undefined
}

/**
 * Best-effort interrupt of a wedged page-script evaluation. `Runtime.evaluate`
 * with `awaitPromise` can hold the renderer (and the target's debugger queue)
 * behind a busy loop or a never-settling promise; terminating kills the
 * running script so subsequent commands are not stuck forever. The promise is
 * returned so recovery can sequence its probe after the interrupt; callers that
 * only need a best-effort interrupt may ignore it. A view shares one in-flight
 * interrupt rather than queueing duplicates.
 * @param handle - the view handle to terminate in.
 * @returns settlement of the best-effort termination attempt; interrupt failure is contained.
 */
const pendingTerminations = new WeakMap<ElectronViewHandle, Promise<void>>()

function terminatePage(handle: ElectronViewHandle): Promise<void> {
  const pending = pendingTerminations.get(handle)
  if (pending !== undefined) return pending
  const termination = handle.sendCommand('Runtime.terminateExecution', undefined, { present: false, initialize: false })
    .then(() => undefined, () => undefined)
  pendingTerminations.set(handle, termination)
  void termination.finally(() => {
    if (pendingTerminations.get(handle) === termination) pendingTerminations.delete(handle)
  })
  return termination
}

/**
 * Browser provider over Electron views. Sessions hold an ordered list of
 * tabs; each tab is one view created by the host. The active tab receives
 * every operation; switching tabs calls the host's optional `showView` and
 * never loses state. Navigation is admitted only for HTTP(S) targets unless
 * {@link ElectronBrowserProviderConfig.httpOnly} is disabled.
 */
export const ELECTRON_CARRIER_CAPABILITIES = Object.freeze({
  carrier: CDP_CARRIER_CAPABILITIES,
  features: Object.freeze(['browser.navigate', 'browser.observe', 'browser.screenshot', 'browser.interaction', 'browser.execute', 'browser.auth', 'browser.tabs', 'browser.session', 'reference.capture']),
  limitations: Object.freeze(['carrier-specific-windowing-not-implied', 'host-patch-not-implied', 'operator-policy-gates-not-implied', 'download-handle-not-implied']),
})

export class ElectronBrowserProvider extends ProviderMedia implements BrowserProvider {
  /** CDP-backed execution capabilities shared by every Electron-view carrier. */
  readonly capabilities = ELECTRON_CARRIER_CAPABILITIES
  /** Retire a provider after a carrier swap; its listeners must not act again. */
  dispose(): void {
    this.disposed = true
    this.stopReferenceEntryPump()
  }

  /** Start the page-bar pump; idempotent, unref'd so it never holds the process. */
  protected startReferenceEntryPump(): void {
    if (this.host.referenceOverlayOwner === 'client' || this.referencePump !== undefined) return
    this.referencePump = setInterval(() => { void this.pumpReferenceEntry() }, 1200)
    this.referencePump.unref?.()
  }

  /** Stop the pump (session teardown / tests). */
  stopReferenceEntryPump(): void {
    if (this.referencePump === undefined) return
    clearInterval(this.referencePump)
    this.referencePump = undefined
  }

  /**
   * Install the bar where it is missing and forward one confirmed intent.
   *
   * Re-injection is what makes this survive navigation: a new document has no
   * `__dshRefOverlayInstalled`, so the next tick installs the bar again.
   *
   * One run at a time: `setInterval` fires again whether or not the previous
   * run finished, and a page that stopped answering would otherwise stack CDP
   * commands behind the wedged renderer on every tick.
   */
  private async pumpReferenceEntry(): Promise<void> {
    if (this.referencePumping) return
    this.referencePumping = true
    try {
      await this.adoptSidebarPageForReference().catch(() => undefined)
      for (const session of [...this.sessions.values()]) {
        if (this.host.referenceOverlayOwnerFor?.(session.id) === 'client') continue
        for (const tab of [...session.tabs]) {
          await this.pumpOneTab(session, tab)
          // A tab is never dropped for being unreachable: the page is the
          // person's own sidebar page, and the host excludes every page it
          // adopted from later listings, so letting go of the handle would
          // close our only route back to it.
        }
      }
    } finally {
      this.referencePumping = false
    }
  }

  /**
   * Install or collect on one tab.
   * @returns false when the page failed enough consecutive times to be gone.
   */
  private async pumpOneTab(session: Session, tab: Tab): Promise<boolean> {
    if (tab.failure !== undefined) return false
    // A page that stopped answering is retried on a slow timer instead of being
    // dropped: navigations and renderer swaps both look like death for a moment.
    if (tab.retryAt !== undefined && Date.now() < tab.retryAt) return true
    try {
      // One round-trip per tab: a missing bar answers "install"; otherwise the
      // same evaluation hands back a confirmed intent.
      const probe = await this.evaluateInTab(tab, [
        'window.__dshRefOverlayInstalled !== true ? "install"',
        ': (window.__dshRefTake ? window.__dshRefTake() : null)',
      ].join(''), PROVIDER_TIMEOUTS.evaluation)
      tab.misses = 0
      tab.retryAt = undefined
      if (probe === 'install') {
        await this.evaluateInTab(tab, standaloneScript(overlayScript(), {}), PROVIDER_TIMEOUTS.interaction)
        return true
      }
      if (probe === null || probe === undefined) return true
      try {
        if (typeof probe !== 'object') throw new Error('reference intent is invalid')
        const record = probe as Record<string, unknown>
        if (record.type !== REFERENCE_INTENT_CHANNEL) throw new Error('reference intent channel is invalid')
        const rawComment = typeof record.comment === 'string' ? record.comment.trim() : ''
        const rawSelection = typeof record.selectionText === 'string' ? record.selectionText.trim() : ''
        const capture = validateFrozenCapture(record.capture)
        if (capture === undefined) throw new Error('reference intent has no captured content')
        await this.handleUserAction({
          type: 'capture-reference',
          windowId: session.id,
          entry: 'page-overlay',
          ...rawComment !== '' ? { comment: rawComment.slice(0, MAX_REFERENCE_COMMENT) } : {},
          ...rawSelection !== '' ? { selectionText: rawSelection } : {},
          capture,
        }, true)
      } catch (error) {
        this.referenceScan.lastError = 'capture refused: ' + (error instanceof Error ? error.message : String(error))
        process.stderr.write(`[dsh-browser] ${this.referenceScan.lastError}\n`)
        try {
          await this.evaluateInTab(tab, standaloneScript(noticeScript(hostMessages.zh.referenceFailed)), PROVIDER_TIMEOUTS.evaluation)
        } catch { /* The failure remains in host diagnostics when the guest disappears. */ }
      }
      return true
    } catch {
      // A tab mid-navigation has no execution context yet; the next tick retries.
      // A page that keeps failing backs off instead of being forgotten: the
      // handle is the only way back to a page this host adopted, and dropping it
      // made the bar stop delivering for the rest of the conversation.
      tab.misses = (tab.misses ?? 0) + 1
      if (tab.misses >= DEAD_REFERENCE_TAB_MISSES) {
        tab.misses = 0
        tab.retryAt = Date.now() + DEAD_REFERENCE_TAB_RETRY_MS
      }
      return true
    }
  }

  /** Forget one dead adopted tab; the conversation's next page starts a fresh session. */

  /**
   * What the sidebar reference entry is doing right now.
   *
   * Served on the reference route so "there is no selection bar on my page" has an
   * answer that is not a guess: which conversation this process thinks it serves,
   * whether a page was adopted, how many the shell reported, and the last refusal.
   */
  referenceStatus(): { readonly label?: string; readonly session?: string; readonly pages: number; readonly lastError?: string } {
    return {
      ...this.referenceScan.label === undefined ? {} : { label: this.referenceScan.label },
      ...this.referenceSession === undefined ? {} : { session: this.referenceSession },
      pages: this.referenceScan.pages,
      ...this.referenceScan.lastError === undefined ? {} : { lastError: this.referenceScan.lastError },
    }
  }

  /**
   * Usable when the host says it can back views (the self-hosted host probes
   * for a usable Electron binary; the desktop shell is assumed usable).
   */
  available(): boolean {
    return this.host.available?.() ?? true
  }

  /**
   * Open a NEW browser session with its own view. Every call mints a fresh
   * session id and backing view; per-task reuse is owned by the caller (the
   * tool layer caches one session per DSH task). Sessions are isolated from
   * each other: each keeps its own tabs, active tab, and history, and only
   * the active tab of a session is made visible.
   * @param label - optional human-readable label (e.g. the DSH task id) shown
   * in the window title so a human can tell which task's page is visible.
   */
  open(label?: string): Promise<BrowserSessionId> {
    // The label is the calling DSH task, and it is handed to the view as its owner: a host shared
    // by several conversations (the desktop's) keeps one conversation's page out of another's on
    // the strength of it, so it is not decoration.
    const id = sessionWireId(browserSessionHandle(label || 'default', randomUUID()))
    const tabId = tabWireId({ ...resolveSessionHandle(id), tab: randomUUID() })
    const handle = this.host.createView(tabId)
    // Group the session's views under its own window (one window per
    // session), carrying the label for the window title. Hosts without
    // groupView keep the shared-window behavior.
    this.host.groupView?.(handle, id, label)
    this.sessions.set(id, { id, label, tabs: [{ id: tabId, handle, url: '' }], activeIndex: 0 })
    return Promise.resolve(id)
  }

  protected async prepareCarrier(signal?: AbortSignal, scope?: BrowserSessionId): Promise<void> {
    if (this.host.prepare === undefined) return
    signal?.throwIfAborted()
    try {
      await withTimeout(this.host.prepare(scope), PROVIDER_TIMEOUTS.prepare, signal, 'browser: carrier launch timed out before navigating a guest')
      this.carrierLaunchError = undefined
    } catch (error) {
      if (!signal?.aborted) this.carrierLaunchError = error
      throw error
    }
  }

  async bindPage(session: BrowserSessionId, pageId: BrowserTabWireId): Promise<void> {
    const s = this.session(session)
    if (this.host.adoptPage === undefined || !s.label) throw new Error('sidebar page binding unsupported')
    if (s.tabs.some(tab => tab.url !== '')) throw new Error('source binding requires a fresh browser session')
    const id = tabWireId(resolveTabHandle(resolveSessionHandle(s.id), pageId))
    const handle = await this.host.adoptPage(id, this.carrierScope(s))
    const previous = [...s.tabs]
    s.tabs.splice(0, s.tabs.length, { id: this.carrierTab(s, id), handle, url: '' })
    s.activeIndex = 0
    for (const tab of previous) this.destroyTab(tab)
  }

  /**
   * The most recent open request, for the Web sidebar.
   *
   * On the desktop shell the host half tells the shell to place a tab (`__dshBuiltinBrowser.openPanel`)
   * through the bridge. The Web shell has no such channel, so a tool-opened page lived only in the
   * plugin's own browser while the panel stayed empty — and "open it in the sidebar" took several manual
   * steps. The client polls this one slot and places the tab itself.
   * @returns the last request and when it arrived, or undefined when nothing was opened yet.
   */
  lastOpenRequest(): { readonly url: string; readonly at: number } | undefined {
    return this.lastOpen
  }

  /**
   * Make sure the active tab's view can actually receive synthesized input.
   * Chromium drops `Input.*` events for a view with no display surface, so this
   * runs before click/type/key and fails loudly (BROWSER_VIEW_NOT_PRESENTED)
   * rather than reporting a success the page never saw.
   * @param s - the session whose active view must be presented.
   * @param signal - optional cancellation.
   * @returns the view the session's active tab has AFTER the presentation barrier.
   */
  protected async present(s: Session, signal?: AbortSignal): Promise<ElectronViewHandle> {
    const { handle } = this.activeTab(s)
    const present = this.host.presentView?.bind(this.host)
    if (present === undefined) {
      this.showActive(s)
      const handle = this.activeTab(s).handle
      await this.waitForUsableLayoutViewport(s, handle, signal)
      return handle
    }
    signal?.throwIfAborted()
    const timeoutMs = PROVIDER_TIMEOUTS.lookup
    try {
      await withTimeout(
        present(handle, s.label, { quiet: this.isQuiet() || s.presentation === 'background' }),
        timeoutMs,
        signal,
        `browser: presenting the page view timed out after ${timeoutMs}ms`,
      )
      this.showActive(s)
    } catch (error) {
      if (error instanceof BrowserError) throw error
      const code = error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
      // A panel attachment refusal still means the view is not presented. A carrier/transport
      // code is different: wrapping BROWSER_HANDLE_STALE or BROWSER_GUEST_CLOSED as
      // VIEW_NOT_PRESENTED hid the real cause and sent callers to a resize remedy that cannot work.
      if (typeof code === 'string' && code !== 'panel-not-displayed' && code !== 'panel-initializing') throw error
      throw new BrowserError(
        `browser: the page view is not presented, so synthesized input would be silently dropped (${String(error)})`,
        'BROWSER_VIEW_NOT_PRESENTED',
        { cause: error },
      )
    }
    await this.waitForUsableLayoutViewport(s, handle, signal)
    // Read the active tab AGAIN. `present` is a round-trip that can take up to the budget
    // above, and the human is invited to drive the same window (a toolbar tab switch, a
    // closed window) while the agent waits. Chromium answers `Input.*` with success even
    // for a view that has no display surface, so dispatching to a handle that is no longer
    // the visible one does not fail — it silently lands nowhere, or on the wrong page.
    //
    // Returning the re-read handle was wrong, though: `handle` above is the one that was
    // actually presented, and if the active tab changed during the round trip then the
    // re-read one was never presented at all. Handing it back meant the caller dispatched
    // to a view with no display surface — the exact failure this method exists to prevent,
    // arrived at from the other side. Either the presented view is still the active one, or
    // the caller must be told rather than given something else to aim at.
    const live = this.activeTab(s).handle
    if (live !== handle) {
      throw new BrowserError(
        'browser: the active tab changed while the page view was being presented, so synthesized input would go to an unshown view — retry, and the new page will be presented instead',
        'BROWSER_VIEW_CHANGED',
      )
    }
    return handle
  }

  /**
   * Wait for the layout viewport that the locate script's `elementFromPoint` hit-test actually uses.
   *
   * A `showTab` acknowledgement only means the shell selected the tab; a freshly shown / re-opened
   * sidebar can still expose a zero (or transitionally tiny) viewport for a while. Clicking then fails
   * as `not_visible` even though the page is healthy. Nudge presentation while waiting and fail with a
   * presentation diagnostic instead of the misleading target-not-visible error if the view stays empty.
   */
  protected async waitForUsableLayoutViewport(s: Session, handle: ElectronViewHandle, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + VIEWPORT_SETTLE_TIMEOUT_MS
    let lastNudge = 0, previous, stableReads = 0
    for (;;) {
      signal?.throwIfAborted()
      let measured: { width: number; height: number } | undefined
      try {
        const metrics = await withTimeout(
          handle.sendCommand('Page.getLayoutMetrics', {}, { present: false, initialize: false, deadline: Math.min(deadline, Date.now() + 1000) }),
          1000, signal, 'browser: viewport readiness check timed out',
        )
        measured = layoutViewportBox(metrics)
      } catch (error) {
        if (signal?.aborted === true) throw error
      }
      // Hosts that do not report a CSS layout viewport keep their historical presentation path.
      if (measured === undefined) return
      if (measured.width >= MIN_USABLE_VIEWPORT_WIDTH && measured.height > 0) {
        if (previous !== undefined && Math.abs(measured.width - previous.width) <= 1 && Math.abs(measured.height - previous.height) <= 1) {
          stableReads += 1
          if (stableReads >= 2) return
        } else {
          stableReads = 0
        }
        previous = measured
        if (Date.now() >= deadline) {
          throw new BrowserError(
            `browser: the page view was presented but its layout viewport did not settle at ${measured.width}×${measured.height}; restore or resize the sidebar, then retry`,
            'BROWSER_VIEW_NOT_PRESENTED',
          )
        }
        await new Promise(resolve => setTimeout(resolve, VIEWPORT_SETTLE_POLL_MS))
        continue
      }
      previous = undefined
      if (Date.now() >= deadline) {
        throw new BrowserError(
          `browser: the page view was presented but its layout viewport is still ${measured.width}×${measured.height}; restore or resize the sidebar, then retry`,
          'BROWSER_VIEW_NOT_PRESENTED',
        )
      }
      if (Date.now() - lastNudge >= 400) {
        lastNudge = Date.now()
        this.showActive(s, true)
        try {
          await withTimeout(handle.sendCommand('Page.bringToFront', undefined, { present: false, initialize: false }), 1000, signal, 'browser: page activation timed out')
        } catch (error) {
          if (signal?.aborted === true) throw error
        }
      }
      await new Promise(resolve => setTimeout(resolve, VIEWPORT_SETTLE_POLL_MS))
    }
  }

  /** Append one operation to the session's history. */
  protected record(
    s: Session,
    action: string,
    params: Record<string, unknown>,
    ok: boolean,
    detail?: { result?: string; error?: string },
  ): void {
    this.operationJournal.record(s.id, action, params, ok, detail)
  }

  /**
   * Record one page visit in the persistent browsing history. Fire-and-forget by
   * design: a visit must never delay or fail the navigation that produced it,
   * and the title is only worth reading once the document has settled.
   * @param s - the session that drove the visit.
   * @param handle - the view whose document just loaded.
   */
  protected recordVisit(s: Session, handle: ElectronViewHandle): void {
    const store = this.historyStore
    if (store === undefined) return
    // The settings panel can switch recording off at runtime; the static config
    // only supplies the startup default. The RETENTION limits are read here too: they were
    // parsed and stored but never handed to the store, so editing maxEntries or maxAgeDays in
    // the file changed nothing — the switch worked and the numbers beside it did not.
    if (this.executionSource !== undefined) {
      const live = this.executionSource.live().preferences.history
      if (!live.enabled) return
      store.updateLimits({ maxEntries: live.maxEntries, maxAgeDays: live.maxAgeDays })
    }
    void handleSendEvaluate(handle, 'location.href + "\\u0000" + (document.title || "")')
      .then(result => {
        if (!result.ok || typeof result.value !== 'string') return
        const [url = '', title = ''] = result.value.split('\u0000')
        // Internal documents are not visits: an untouched browser is not history.
        if (url === '' || url.startsWith('about:') || url.startsWith('devtools:')) return
        store.append({
          at: Date.now(),
          url,
          ...title.trim() !== '' ? { title: title.trim() } : {},
          ...s.label !== undefined ? { session: s.label } : {},
        })
        store.prune()
      })
      .catch(() => { /* best-effort: history is never worth surfacing an error */ })
  }

  /** Close the session and destroy all its views. Idempotent. `releasePages` asks for the
   *  conversation's pages to go too — the explicit reset's "close it entirely" — instead of
   *  leaving that to the session-end setting. */
  async close(session: BrowserSessionId, options?: { readonly releasePages?: boolean }): Promise<void> {
    const existing = this.sessions.get(session)
    if (existing !== undefined) {
      this.sessions.delete(session)
      this.heldPointers.delete(session)
      this.operationJournal.clear(session)
      const releasePages = options?.releasePages === true
        || this.executionSource?.live().preferences.ui.closeWithSession === true
      for (const tab of existing.tabs) this.destroyTab(tab, { keepPage: !releasePages })
      // Releasing the browser at session end is a setting, not fixed behaviour
      // (requirements §3); an explicit release asks for it directly. A self-hosted carrier
      // already tore its window down with the views above; the desktop's sidebar does not,
      // so it is asked explicitly — and its cookies plus the browsing history outlive the
      // page either way.
      try {
        if (releasePages) {
          // Never release another conversation's pages.
          await this.host.releasePage?.(this.carrierScope(existing))
        }
      } finally {
        await this.host.retireSession?.(session)
      }
    }
  }

  protected interrupt(handle: ElectronViewHandle, timedOut: boolean): void {
    if (timedOut) this.quarantine(handle)
    else terminatePage(handle)
  }

  protected quarantine(handle: ElectronViewHandle): void {
    for (const session of this.sessions.values()) {
      const tab = session.tabs.find(tab => tab.handle === handle)
      if (tab === undefined || tab.failure !== undefined) continue
      const failure = new BrowserError('browser: this guest stopped acknowledging operations and is quarantined while its responsiveness is verified; retry shortly, or close this tab or explicitly reset the session if it persists', 'BROWSER_GUEST_QUARANTINED')
      tab.failure = failure
      void terminatePage(handle)
        .then(() => withTimeout(
          handle.sendCommand('Runtime.evaluate', { expression: '1', returnByValue: true }, { present: false, initialize: false }),
          PROVIDER_TIMEOUTS.evaluation,
          undefined,
          'browser: quarantine recovery probe timed out',
        ))
        .then(() => { if (tab.failure === failure) tab.failure = undefined })
        .catch(() => {})
    }
  }

  /**
   * The sessions a viewer may watch, which is exactly the sessions that exist.
   *
   * Served so the browser page can build a frame URL without guessing: the provider names its
   * sessions, and an id invented by a client is refused at the route. Ids only — no URL, no title,
   * no target handle — because the point is to let the panel address a session, not to describe
   * what is in it.
   * @returns the live session ids.
   */
  watchableSessions(): readonly BrowserSessionId[] {
    return [...this.sessions.keys()]
  }

  takeoverTargets(owner: string): readonly { session: BrowserSessionId; owner: string; tabId: string; pageId: string; url: string; reveal?: (until?: AbortSignal) => Promise<boolean> }[] {
    const reveal = this.host.revealQuietWindow?.bind(this.host)
    const targets = [...this.sessions.values()].filter(s => (s.label ?? 'default').replace(/^session-/u, '') === owner).flatMap(s => {
      const tab = s.tabs[s.activeIndex]
      return tab && !tab.failure && /^https?:\/\//u.test(tab.url)
        ? [{ session: s.id, owner: s.label ?? 'default', tabId: tab.id, pageId: tab.id, url: tab.url,
          reveal: async (until?: AbortSignal) => {
            if (reveal !== undefined) return reveal(tab.handle, {
              ...until === undefined ? {} : { until },
              ...this.isQuiet() ? {} : { select: true },
            })
            await this.switchTab(s.id, tab.id, { user: true })
            return true
          } }] : []
    })
    const own = targets.filter(target => target.session !== this.referenceSession)
    return own.length > 0 ? own : targets
  }

  /**
   * The human closed a browser window: the session that window showed is over.
   * Ending it here is what makes the next call a clean start rather than a
   * resurrection of an invisible window. Browsing history and login state live
   * on disk, so nothing the human cares about is lost with it.
   * @param windowId - the group key the host reported, which is the session id.
   */
  protected async handleViewClosed(windowId: string): Promise<void> {
    if (typeof windowId !== 'string' || windowId === '') return
    const s = this.sessions.get(windowId as BrowserSessionId)
    if (s === undefined) return
    await this.close(s.id).catch(() => { /* the window is already gone */ })
  }

  /**
   * Route a user-initiated action from the host's UI into the session model.
   * Fire-and-forget by design: a user action failing (e.g. an unreachable
   * URL typed into the address bar) must never crash the host UI loop — it
   * is reported to the host (toolbar) when the host supports it, else logged.
   */
  protected async handleUserAction(action: BrowserUserAction, propagate = false): Promise<void> {
    const s = this.sessions.get(action.windowId as BrowserSessionId)
    if (s === undefined) {
      // The window the human clicked in has no live session here (session
      // closed, or a child restart changed identity). Never swallow the click
      // silently — surface it so the toolbar can tell the human what happened.
      const message = `action ${action.type} failed: no live browser session for window "${action.windowId}"`
      process.stderr.write(`[dsh-browser] ${message}\n`)
      this.notifyUserActionError(action, new Error('no live browser session'))
      if (propagate) throw new Error('no live browser session')
      return
    }
    const activateClickedTab = async (viewId?: string): Promise<void> => {
      if (viewId === undefined) return
      const tab = this.tabByViewId(s, viewId)
      if (tab !== undefined) await this.switchTab(s.id, tab.id, { user: true })
    }
    try {
      switch (action.type) {
        case 'capture-reference':
          // The human clicked a native menu item or the page's floating entry.
          // Delivery is owned by the plugin entry, which holds the reference
          // service; the provider only routes the action to the right session.
          await dispatchReferenceCaptureAction({
            windowId: action.windowId,
            entry: action.entry,
            ...action.frameSelector !== undefined ? { frameSelector: action.frameSelector } : {},
            ...action.target !== undefined ? { target: action.target } : {},
            ...action.comment !== undefined ? { comment: action.comment } : {},
            ...action.selectionText !== undefined ? { selectionText: action.selectionText } : {},
            ...action.capture !== undefined ? { capture: action.capture } : {},
          })
          return
        case 'navigate':
          await this.openUrl(s.id, { url: action.url })
          return
        case 'newTab':
          this.newTab(s)
          if (action.url !== undefined && action.url !== '') {
            await this.navigate(s.id, { url: action.url })
          }
          return
        case 'activateTab': {
          const tab = this.tabByViewId(s, action.viewId)
          if (tab !== undefined) await this.switchTab(s.id, tab.id, { user: true })
          return
        }
        case 'closeTab': {
          const tab = this.tabByViewId(s, action.viewId)
          if (tab !== undefined) await this.closeTab(s.id, tab.id)
          return
        }
        case 'back':
          await activateClickedTab(action.viewId)
          await this.back(s.id)
          return
        case 'forward':
          await activateClickedTab(action.viewId)
          await this.forward(s.id)
          return
        case 'reload':
          await activateClickedTab(action.viewId)
          await this.reload(s.id)
          return
      }
    } catch (error) {
      this.notifyUserActionError(action, error)
      if (propagate) throw error
    }
  }

  /**
   * Report a failed user action to the host UI (toolbar), when supported.
   *
   * Two properties matter here, because this runs inside the catch of an async
   * handler (issue #16):
   *  - the receiver must be preserved. Reading the method off the host and calling
   *    it unbound runs the host's implementation with `this === undefined`, so its
   *    very first statement (`void this.ready()`) throws, the throw escapes the
   *    async catch as an unhandled rejection, and the whole DSH host exits;
   *  - this method must be incapable of throwing. Reporting a failed action is
   *    diagnostics: it can never be allowed to become the failure.
   */
  private notifyUserActionError(action: BrowserUserAction, error: unknown): void {
    const message = `action ${action.type} failed: ${String(error)}`
    let reported = false
    try {
      const notify = this.host.notifyUserActionError?.bind(this.host)
      if (notify !== undefined) {
        // Bound at the call: an unbound call here kills the host process (issue #16).
        notify(action.windowId, message)
        reported = true
      }
    } catch (notifyError) {
      // Contained on purpose; the log line below still carries the original cause.
      process.stderr.write(`[dsh-browser] host notify failed: ${String(notifyError)}\n`)
    }
    if (!reported) process.stderr.write(`[dsh-browser] user action failed: ${message}\n`)
  }

  /**
   * Whether the operator asked for quiet mode (`ui.quiet`).
   *
   * Read live on every call rather than captured at construction: the panel writes the document
   * and the next operation is expected to honour it, without a restart.
   * @returns true when the carrier must present views without taking the screen over.
   */
  protected isQuiet(): boolean {
    return this.executionSource?.live().preferences.ui.quiet === true
  }

  /**
   * Ask the host to show the active tab's view, carrying the session label.
   *
   * The two halves are sequential, not alternatives. `showView` makes the view the
   * visible one — which is what keeps what the human sees in step with what the agent
   * drives, and what lets `capturePage` return an image at all (a hidden view captures
   * empty) — while `collapse` folds the carrier's own chrome away when the user asked
   * for no auto-expand. Making them exclusive meant that with auto-expand off this
   * method did nothing at all on carriers without `collapse` (the self-hosted one),
   * silently desynchronising the two and failing every screenshot.
   */
  protected showActive(s: Session, select = false, user = false): void {
    const quiet = this.isQuiet() || s.presentation === 'background'
    const active = s.tabs[s.activeIndex]
    if (active !== undefined) this.host.showView?.(active.handle, s.label, { quiet, ...select ? { select: true } : {}, ...user ? { user: true } : {} })
    if (quiet || select) return
    const autoExpand = this.executionSource === undefined || this.executionSource.live().preferences.ui.autoExpandOnce
    if (autoExpand) return
    // Best effort: a carrier that owns no presentation (self-hosted) simply has none.
    void this.host.collapse?.().catch(() => undefined)
  }
}
