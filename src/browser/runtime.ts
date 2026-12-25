/**
 * Service Definition for the browser capability seam (`ctx.browser`): the
 * provider registry and provider-selecting execution for browser sessions.
 * Duplicate ids are rejected. At execution time, a configured provider must
 * exist and be usable; without one, exactly one usable provider is required,
 * so selection never depends on registration order.
 * @module dsh-browser/browser
 */

import { carrierTakeoverTarget, hasCarrierTakeover } from './takeover-target.ts'
import { a11yPage, backPage, checkPageControl, clearPageField, clickPage, clickPageSequence, contentPage, forwardPage, detectPageChallenge, fillPageForm, readPageEpoch, readPageValue, navigatePage, pressPageKey, reloadPage, scrapePage, scrollPage, selectPageOption, setPageValue, snapshotPage, typePageText, waitForPage } from './page-operations.ts'
import type { PageEpoch } from './invocation.ts'
import { resolveSessionHandle, resolveTabHandle, tabWireId, type BrowserTabWireId } from './handles.ts'
import { sameSessionOwner } from './session-owner.ts'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {
  BrowserA11yRequest,
  BrowserA11yResult,
  BrowserCheckRequest,
  BrowserClearRequest,
  BrowserClearResult,
  BrowserClickRequest,
  BrowserClickSequenceRequest,
  BrowserClickSequenceResult,
  BrowserContentRequest,
  BrowserContentResult,
  BrowserDownloadRequest,
  BrowserDownloadResult,
  BrowserElementTarget,
  BrowserExecuteRequest,
  BrowserPageOperationRequest,
  BrowserExecuteResult,
  BrowserFillRequest,
  BrowserFillResult,
  BrowserGetValueRequest,
  BrowserGetValueResult,
  BrowserHistoryEntry,
  BrowserNavigateRequest,
  BrowserOpenRequest,
  BrowserOperationJournal,
  BrowserVisitedHistoryReader,
  BrowserPreviewFrame,
  BrowserProvider,
  BrowserScreenshotRequest,
  BrowserScreenshotResult,
  BrowserScrapeRequest,
  BrowserScrapeResult,
  BrowserSelectRequest,
  BrowserSelectResult,
  BrowserSessionId,
  BrowserSetValueRequest,
  BrowserSetValueResult,
  BrowserSnapshotResult,
  BrowserTab,
  BrowserTypeRequest,
  BrowserTypeResult,
  BrowserWaitRequest,
  BrowserWaitResult,
  BrowserScrollRequest,
  BrowserKeyRequest,
  BrowserChallenge,
  ExportedCookie,
  VisitedPage,
} from './types.ts'
import { BrowserError } from './types.ts'

export { browserSessionHandle, resolveTabHandle, scopedTabs, sessionWireId, tabWireId } from './handles.ts'
export type { BrowserOwnerHandle, BrowserSessionHandle, BrowserTabHandle, BrowserSessionWireId, BrowserTabWireId } from './handles.ts'

export {
  BrowserError,
} from './types.ts'
export type {
  BrowserA11yNode,
  BrowserA11yRequest,
  BrowserA11yResult,
  BrowserChallenge,
  BrowserCheckRequest,
  BrowserClearRequest,
  BrowserClickRequest,
  BrowserClickSequenceRequest,
  BrowserClickSequenceResult,
  BrowserContentFormat,
  BrowserElementTarget,
  BrowserGetValueRequest,
  BrowserGetValueResult,
  BrowserScrapeField,
  BrowserScrapeRequest,
  BrowserScrapeResult,
  BrowserSelectRequest,
  BrowserSelectResult,
  BrowserSetValueRequest,
  BrowserSetValueResult,
  BrowserWaitRequest,
  BrowserWaitResult,
  BrowserScrollRequest,
  BrowserKeyRequest,
  BrowserDownloadRequest,
  BrowserExecuteRequest,
  BrowserExecuteResult,
  BrowserFillField,
  BrowserFillRequest,
  BrowserFillResult,
  BrowserHistoryEntry,
  BrowserNavigateRequest,
  BrowserOpenRequest,
  BrowserPreviewFrame,
  BrowserProvider,
  BrowserScreenshotRequest,
  BrowserScreenshotResult,
  BrowserSessionId,
  BrowserSnapshotElement,
  BrowserSnapshotResult,
  BrowserTab,
  BrowserTypeRequest,
  BrowserTypeResult,
  BrowserVisitedHistoryReader,
  ExportedCookie,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    browser: BrowserRuntime
  }
}

/**
 * Config for the browser seam. `browserProvider` pins which provider wins;
 * it is optional (a single registered usable provider auto-selects).
 */
export interface BrowserRuntimeConfig {
  /** Explicit browser provider id. Omitted = auto-select when exactly one usable. */
  readonly browserProvider?: string
}

/**
 * The browser access service. Registered as `ctx.browser` (one instance per
 * context).
 *
 * Selection semantics (resolved at execution time, never order-dependent):
 * - A configured id that is registered and `available()` → that provider.
 * - A configured id not registered → `BROWSER_PROVIDER_CONFIGURED_MISSING`.
 * - A configured id registered but unavailable → `BROWSER_PROVIDER_CONFIGURED_UNAVAILABLE`.
 * - No id configured, exactly one registered usable provider → that provider.
 * - No id configured, multiple usable providers → `BROWSER_PROVIDER_AMBIGUOUS`.
 * - No id configured, no usable provider → `BROWSER_PROVIDER_UNAVAILABLE`.
 */
export class BrowserRuntime extends Service {
  /** Provider selection config. */
  static Config: z<BrowserRuntimeConfig> = z.object({
    browserProvider: z.string(),
  })

  private providers = new Map<string, BrowserProvider>()
  private readonly providerId: string | undefined
  private visitedHistoryReader: BrowserVisitedHistoryReader | undefined
  private panelProvider: { create: (label?: string) => Promise<BrowserProvider | undefined> } | undefined
  private readonly panelSessions = new Map<BrowserSessionId, BrowserProvider>()
  private readonly panelPages = new Map<string, Promise<BrowserSessionId>>()

  constructor(ctx: Context, config: BrowserRuntimeConfig = {}) {
    super(ctx, 'browser')
    this.providerId = config.browserProvider
    // Optionally claim the DSH >= 0.2.3 exclusive `ctx.browserUse` registry when present
    // so co-installed browser automation plugins cannot silently collide.
    const surface = ctx as unknown as {
      inject?: (deps: readonly string[], callback: (scope: {
        readonly browserUse: { register(name: string): () => void }
        effect(callback: () => (() => void) | void, label?: string): void
      }) => void) => void
    }
    if (typeof surface.inject === 'function') {
      try {
        surface.inject(['browserUse'], (scope) => {
          if (typeof scope.browserUse?.register !== 'function') return
          scope.effect(() => scope.browserUse.register('dsh-builtin-browser'), 'dsh-builtin-browser: browserUse registration')
        })
      } catch {
        // Optional host service: ignore when unavailable in minimal or legacy contexts.
      }
    }
  }

  /**
   * Register a browser provider. Throws {@link BrowserError}
   * `BROWSER_DUPLICATE_PROVIDER` if its id is already registered. Returns a
   * disposer; disposed with the calling fiber.
   * @param provider - the provider; its `id` is the registry key.
   * @returns the disposer that unregisters the provider.
   */
  registerBrowserProvider(provider: BrowserProvider): () => void {
    if (this.providers.has(provider.id)) {
      throw new BrowserError(`a browser provider with id "${provider.id}" is already registered`, 'BROWSER_DUPLICATE_PROVIDER')
    }
    // Bind the generator to this instance instead of aliasing `this` to a
    // local (no-this-alias): the effect body mutates the instance registry.
    const dispose = this.ctx.effect(function* (this: BrowserRuntime) {
      this.providers.set(provider.id, provider)
      yield () => this.providers.delete(provider.id)
    }.bind(this), 'browser.registerProvider()')
    // ctx.effect's disposer returns Promise<void>; our disposer API is
    // synchronous fire-and-forget — discard the (always-resolved) promise.
    return () => void dispose()
  }

  /** Register the host-owned visited-history projection; it is not a carrier capability. */
  registerVisitedHistory(reader: BrowserVisitedHistoryReader): () => void {
    if (this.visitedHistoryReader !== undefined) throw new BrowserError('browser: persistent visited history is already registered', 'BROWSER_DUPLICATE_VISITED_HISTORY')
    const registration = reader
    const dispose = this.ctx.effect(() => {
      this.visitedHistoryReader = registration
      return () => {
        if (this.visitedHistoryReader === registration) this.visitedHistoryReader = undefined
      }
    }, 'browser.registerVisitedHistory()')
    return () => void dispose()
  }

  /** Resolve the selected provider or throw the matching {@link BrowserError}. */
  private resolveProvider(session?: BrowserSessionId): BrowserProvider {
    const panel = session === undefined ? undefined : this.panelSessions.get(session)
    if (panel !== undefined) return panel
    const { providerId, providers } = this
    if (providerId !== undefined) {
      const provider = providers.get(providerId)
      if (!provider) {
        throw new BrowserError(`configured browser provider "${providerId}" is not registered`, 'BROWSER_PROVIDER_CONFIGURED_MISSING')
      }
      if (!provider.available()) {
        throw new BrowserError(`configured browser provider "${providerId}" is registered but unavailable`, 'BROWSER_PROVIDER_CONFIGURED_UNAVAILABLE')
      }
      return provider
    }
    const usable = [...providers.values()].filter(provider => provider.available())
    const [single] = usable
    if (single === undefined) {
      // Two very different causes used to read identically here — nothing is
      // registered, or something is registered but cannot run — and only the
      // second one has a fix the user can apply without reinstalling.
      const registered = [...providers.values()].map(provider => provider.id)
      if (registered.length === 0) {
        throw new BrowserError(
          'no browser provider is registered — install a browser plugin (e.g. dsh-builtin-browser) and enable it in this profile',
          'BROWSER_PROVIDER_UNAVAILABLE',
        )
      }
      throw new BrowserError(
        `browser provider(s) ${registered.join(', ')} are registered but report themselves unavailable — `
        + 'for dsh-builtin-browser this means no spawnable Electron binary was found; the standalone Electron '
        + 'channel downloads it automatically after selection, and Settings → Browser → Readiness shows progress '
        + 'and retry. Alternatively run `npx --no dsh-browser-install-electron` or set ELECTRON_PATH',
        'BROWSER_PROVIDER_UNAVAILABLE',
      )
    }
    if (usable.length > 1) {
      const ids = usable.map(provider => provider.id).join(', ')
      throw new BrowserError(`multiple usable browser providers are registered (${ids}); configure one explicitly`, 'BROWSER_PROVIDER_AMBIGUOUS')
    }
    return single
  }

  /** Open a new browser session through the selected provider. */
  async open(label?: string): Promise<BrowserSessionId> {
    return this.resolveProvider().open(label)
  }

  /** Provider backing a session when selection succeeds; undefined instead of throwing for receipts. */
  providerIdForSession(session?: BrowserSessionId): string | undefined {
    try { return this.resolveProvider(session).id } catch { return undefined }
  }

  /** Physical carrier backing a session when selection succeeds; falls back to the implementation id. */
  carrierNameForSession(session?: BrowserSessionId): string | undefined {
    try {
      const provider = this.resolveProvider(session)
      return provider.carrierName ?? provider.id
    } catch { return undefined }
  }

  /** Main-document epoch for correlation, when the selected carrier can read it. */
  async pageEpoch(session: BrowserSessionId, signal?: AbortSignal): Promise<PageEpoch | undefined> {
    return readPageEpoch(this, session, signal)
  }


  /** Register an explicit sidebar-only opener, independent of the default carrier. */
  registerPanelProvider(factory: (label?: string) => Promise<BrowserProvider | undefined>): () => void {
    const owned = new Set<BrowserProvider>()
    const tracked = async (label?: string): Promise<BrowserProvider | undefined> => {
      const provider = await factory(label)
      if (provider !== undefined) owned.add(provider)
      return provider
    }
    const registration = { create: tracked }
    const dispose = this.ctx.effect(() => {
      this.panelProvider = registration
      return () => {
        if (this.panelProvider === registration) this.panelProvider = undefined
        for (const [session, provider] of this.panelSessions) {
          if (owned.has(provider)) this.panelSessions.delete(session)
        }
        this.panelPages.clear()
        owned.clear()
      }
    }, 'browser.registerPanelProvider()')
    return () => void dispose()
  }

  /** Undefined means this surface has no controllable sidebar; never use the default carrier. */
  async openPanel(label?: string): Promise<BrowserSessionId | undefined> {
    const factory = this.panelProvider
    const provider = await factory?.create(label)
    if (provider === undefined) return undefined
    const session = await provider.open(label)
    if (this.panelProvider !== factory) {
      await provider.close(session)
      throw new BrowserError('panel surface provider was disposed during open; reconnect the desktop sidebar and retry', 'BROWSER_SURFACE_UNAVAILABLE')
    }
    this.panelSessions.set(session, provider)
    return session
  }

  /** Bind a ready sidebar page without launching or navigating another carrier. */
  async bindPanelPage(owner: string, pageId: string): Promise<BrowserSessionId> {
    const carrier = carrierTakeoverTarget(this, owner, pageId)
    if (carrier && this.exists(carrier.session)) return carrier.session
    if (hasCarrierTakeover(this)) throw new Error('The selected personal-browser source tab is disconnected or foreign; list tabs again. No sidebar fallback.')
    const key = JSON.stringify([owner, pageId])
    const existing = this.panelPages.get(key)
    if (existing !== undefined) {
      const session = await existing
      if (this.panelSessions.has(session) && this.exists(session)) return session
      this.panelPages.delete(key)
    }
    const binding = this.bindNewPanelPage(owner, pageId)
    this.panelPages.set(key, binding)
    try { return await binding }
    catch (error) {
      if (this.panelPages.get(key) === binding) this.panelPages.delete(key)
      throw error
    }
  }

  private async bindNewPanelPage(owner: string, pageId: string): Promise<BrowserSessionId> {
    const session = await this.openPanel(owner)
    if (session === undefined) throw new BrowserError('sidebar page binding unavailable', 'BROWSER_SURFACE_UNAVAILABLE')
    const provider = this.resolveProvider(session)
    try {
      if (provider.bindPage === undefined) throw new BrowserError('sidebar page binding unsupported', 'BROWSER_SURFACE_UNAVAILABLE')
      const scope = resolveSessionHandle(session)
      if (!sameSessionOwner(scope.owner, owner)) throw new Error('browser: source session belongs to another owner')
      const handle = pageId.startsWith('dsh-tab:') ? resolveTabHandle(scope, pageId) : { ...scope, tab: `page:${pageId}` }
      await provider.bindPage(session, tabWireId(handle))
      return session
    } catch (error) {
      this.panelSessions.delete(session)
      await provider.close(session)
      throw error
    }
  }

  /** Mechanism capabilities of the provider backing one session, or the selected default provider. */
  carrierCapabilities(session?: BrowserSessionId): import('./types.ts').CarrierCapabilities {
    return this.resolveProvider(session).capabilities.carrier
  }

  /** Open a URL through the selected provider, optionally in a new tab. */
  async openUrl(session: BrowserSessionId, request: BrowserOpenRequest, signal?: AbortSignal): Promise<void> {
    return this.resolveProvider(session).openUrl(session, request, signal)
  }

  /** List the session's tabs through the selected provider. */
  async listTabs(session: BrowserSessionId): Promise<readonly BrowserTab[]> {
    return this.resolveProvider(session).listTabs(session)
  }

  /** Switch to a tab through the selected provider. */
  async switchTab(session: BrowserSessionId, tabId: BrowserTabWireId, options?: { readonly user?: boolean }): Promise<void> {
    return this.resolveProvider(session).switchTab(session, tabId, options)
  }

  /** Close one tab through the selected provider. */
  async closeTab(session: BrowserSessionId, tabId: BrowserTabWireId): Promise<void> {
    return this.resolveProvider(session).closeTab(session, tabId)
  }

  /** Close every tab and reset the session through the selected provider. */
  async reset(session: BrowserSessionId): Promise<void> {
    return this.resolveProvider(session).reset(session)
  }

  /** Navigate the session's page through the selected provider. */
  async navigate(session: BrowserSessionId, request: BrowserNavigateRequest, signal?: AbortSignal): Promise<void> {
    return navigatePage(this, session, request, signal)
  }

  /** Execute JS in the session's page context through the selected provider. */
  async execute(session: BrowserSessionId, request: BrowserExecuteRequest, signal?: AbortSignal): Promise<BrowserExecuteResult> {
    return this.resolveProvider(session).execute(session, request, signal)
  }

  /** Broker a fixed saved-login fill through the provider; the secret never crosses this seam. */
  async fillSavedLogin(session: BrowserSessionId, request: { readonly credentialId: string; readonly origin: string; readonly expectedEpoch?: unknown }, signal?: AbortSignal): Promise<BrowserExecuteResult> {
    return this.pageOperation(session, { operation: 'fillSavedLogin', ...request }, signal)
  }

  /** Execute one provider-owned page operation with validated operation names. */
  async pageOperation(session: BrowserSessionId, request: BrowserPageOperationRequest, signal?: AbortSignal): Promise<BrowserExecuteResult> {
    const provider = this.resolveProvider(session)
    if (typeof provider.pageOperation !== 'function') {
      throw new BrowserError('browser: carrier cannot execute fixed page operations', 'BROWSER_CARRIER_CAPABILITY_UNAVAILABLE')
    }
    return provider.pageOperation(session, request, signal)
  }

  /** Wait until the session's page is ready (and optional URL/selector match). */
  async waitFor(session: BrowserSessionId, request: BrowserWaitRequest, signal?: AbortSignal): Promise<BrowserWaitResult> {
    return waitForPage(this, session, request, signal)
  }

  /** Produce an AI-friendly snapshot of the session's page. */
  async snapshot(session: BrowserSessionId, requestOrSignal?: import('./types.ts').BrowserSnapshotRequest | AbortSignal, signal?: AbortSignal): Promise<BrowserSnapshotResult> {
    const legacySignal = requestOrSignal !== undefined && typeof requestOrSignal === 'object' && 'aborted' in requestOrSignal
    return snapshotPage(this, session, legacySignal ? {} : requestOrSignal ?? {}, legacySignal ? requestOrSignal as AbortSignal : signal)
  }

  /** Read the session's page accessibility tree through the selected provider. */
  async a11y(session: BrowserSessionId, request: BrowserA11yRequest, signal?: AbortSignal): Promise<BrowserA11yResult> {
    return a11yPage(this, session, request, signal)
  }

  /** Reload the session's active tab through the selected provider. */
  async reload(session: BrowserSessionId, signal?: AbortSignal): Promise<void> {
    return reloadPage(this, session, signal)
  }

  /** Fetch page content by composing the carrier's fixed content operation. */
  async content(session: BrowserSessionId, request: BrowserContentRequest, signal?: AbortSignal): Promise<BrowserContentResult> {
    return contentPage(this, session, request, signal)
  }

  /** Click at viewport coordinates (or a located element) through the selected provider. */
  async click(session: BrowserSessionId, request: BrowserClickRequest | { readonly target: BrowserElementTarget }, signal?: AbortSignal): Promise<void> {
    return clickPage(this, session, request, signal)
  }

  /** Click several points in order through the selected provider. */
  async clickSequence(session: BrowserSessionId, request: BrowserClickSequenceRequest, signal?: AbortSignal): Promise<BrowserClickSequenceResult> {
    return clickPageSequence(this, session, request, signal)
  }
  /** Type into the focused element (or a located one) through the selected provider. */
  async type(session: BrowserSessionId, request: BrowserTypeRequest, signal?: AbortSignal): Promise<BrowserTypeResult> {
    return typePageText(this, session, request, signal)
  }

  /** Scroll the session's page through the selected provider. */
  async scroll(session: BrowserSessionId, request: BrowserScrollRequest, signal?: AbortSignal): Promise<void> {
    return scrollPage(this, session, request, signal)
  }

  /** Go back in the session's page history through the selected provider. */
  async back(session: BrowserSessionId, signal?: AbortSignal): Promise<void> {
    return backPage(this, session, signal)
  }

  /** Go forward in the session's page history through the selected provider. */
  async forward(session: BrowserSessionId, signal?: AbortSignal): Promise<void> {
    return forwardPage(this, session, signal)
  }

  /** Press one named key through the selected provider. */
  async key(session: BrowserSessionId, request: BrowserKeyRequest, signal?: AbortSignal): Promise<void> {
    return pressPageKey(this, session, request, signal)
  }

  /** Fill a form's fields in one batch through the selected provider. */
  async fillForm(session: BrowserSessionId, request: BrowserFillRequest, signal?: AbortSignal): Promise<BrowserFillResult> {
    return fillPageForm(this, session, request, signal)
  }

  /** Set one element's value through the selected provider. */
  async setValue(session: BrowserSessionId, request: BrowserSetValueRequest, signal?: AbortSignal): Promise<BrowserSetValueResult> {
    return setPageValue(this, session, request, signal)
  }

  /** Check or uncheck one checkbox/radio through the selected provider. */
  async check(session: BrowserSessionId, request: BrowserCheckRequest, signal?: AbortSignal): Promise<{ readonly checked: boolean }> {
    return checkPageControl(this, session, request, signal)
  }

  /** Select one option of a `<select>` through the selected provider. */
  async selectOption(session: BrowserSessionId, request: BrowserSelectRequest, signal?: AbortSignal): Promise<BrowserSelectResult> {
    return selectPageOption(this, session, request, signal)
  }

  /** Clear one element through the selected provider. */
  async clearField(session: BrowserSessionId, request: BrowserClearRequest, signal?: AbortSignal): Promise<BrowserClearResult> {
    return clearPageField(this, session, request, signal)
  }

  /** Read one element's value by composing the carrier's fixed value operation. */
  async getValue(session: BrowserSessionId, request: BrowserGetValueRequest, signal?: AbortSignal): Promise<BrowserGetValueResult> {
    return readPageValue(this, session, request, signal)
  }

  /** Extract structured data by composing the carrier's fixed scrape operation. */
  async scrape(session: BrowserSessionId, request: BrowserScrapeRequest, signal?: AbortSignal): Promise<BrowserScrapeResult> {
    return scrapePage(this, session, request, signal)
  }

  /** Capture the current page through the selected provider. */
  async screenshot(session: BrowserSessionId, request?: BrowserScreenshotRequest, signal?: AbortSignal): Promise<BrowserScreenshotResult> {
    return this.resolveProvider(session).screenshot(session, request, signal)
  }

  /**
   * Capture the active page without presenting it, through the selected provider.
   *
   * Optional throughout: a provider that cannot do this keeps working for every other tool, and the
   * caller gets exactly one error code meaning "watching is not available here" — which the viewer
   * renders as paused rather than as a failure of the browser.
   * @param session - the session whose active page to capture.
   * @param signal - cancellation for the wait, never for the capture itself.
   * @returns the encoded frame.
   */
  async capturePassive(session: BrowserSessionId, signal?: AbortSignal): Promise<BrowserPreviewFrame> {
    const provider = this.resolveProvider(session)
    if (typeof provider.capturePassive !== 'function') {
      throw new BrowserError(
        'browser: this carrier cannot provide a passive preview (watching is unavailable here)',
        'BROWSER_PREVIEW_UNAVAILABLE',
      )
    }
    return provider.capturePassive(session, signal)
  }

  /** Check for a human-verification challenge on the active tab. */
  async detectChallenge(session: BrowserSessionId, signal?: AbortSignal): Promise<BrowserChallenge> {
    return detectPageChallenge(this, session, signal)
  }

  /** Return the session's chronological operation log from its journal authority. */
  async history(session: BrowserSessionId): Promise<readonly BrowserHistoryEntry[]> {
    const provider = this.resolveProvider(session)
    if (provider.exists?.(session) === false) {
      throw new BrowserError(`browser: session "${session}" is not open`, 'BROWSER_SESSION_UNKNOWN')
    }
    return provider.operationJournal.entries(session)
  }

  /**
   * Persisted visits, newest first — the record that outlives the browser
   * process, as opposed to {@link history}'s session-scoped operation log.
   * @param options - result cap and an optional hostname filter.
   * @returns the retained visits (empty when recording is disabled); unavailability is explicit.
   */
  visited(options?: { readonly limit?: number; readonly domain?: string }): readonly VisitedPage[] {
    const reader = this.visitedHistoryReader
    if (reader === undefined) throw new BrowserError('browser: persistent visited history is not available on this surface', 'BROWSER_VISITED_HISTORY_UNAVAILABLE')
    return reader.list(options)
  }

  /**
   * Whether a session is still live. Sessions can end outside the tool layer
   * (the human closed its window), so a cached id must be re-checked before
   * reuse; a provider that does not implement the check counts as live.
   * @param session - the session id to test.
   */
  exists(session: BrowserSessionId): boolean {
    const provider = this.resolveProvider(session)
    return provider.exists === undefined ? true : provider.exists(session)
  }

  /**
   * The sessions a viewer may watch, including independently owned sidebar panels.
   *
   * Empty when the provider cannot preview at all: a viewer then has nothing to offer, which is the
   * honest answer rather than an error.
   * @returns the live session ids.
   */
  watchableSessions(): readonly BrowserSessionId[] {
    const sessions = new Set<BrowserSessionId>()
    for (const [session, provider] of this.panelSessions) {
      if (typeof provider.capturePassive === 'function' && (provider.exists?.(session) ?? true)) sessions.add(session)
    }
    let provider: BrowserProvider | undefined
    try { provider = this.resolveProvider() } catch (error) {
      if (!(error instanceof BrowserError)) throw error
    }
    if (typeof provider?.capturePassive === 'function') {
      for (const session of provider.watchableSessions?.() ?? []) sessions.add(session)
    }
    return [...sessions]
  }

  /**
   * Replay one recorded operation through the semantic runtime methods, then append the replay
   * marker to the same journal. The carrier remains responsible for executing primitives; it does
   * not own replay policy or history interpretation.
   */
  async replay(session: BrowserSessionId, seq: number): Promise<void> {
    const provider = this.resolveProvider(session)
    if (provider.exists?.(session) === false) {
      throw new BrowserError(`browser: session "${session}" is not open`, 'BROWSER_SESSION_UNKNOWN')
    }
    const journal = provider.operationJournal
    const entry = journal.entries(session).find(e => e.seq === seq)
    if (entry === undefined) {
      throw new BrowserError(`browser: no history entry with seq ${seq}`, 'BROWSER_HISTORY_UNKNOWN')
    }
    switch (entry.action) {
      case 'navigate': {
        const url = entry.params.url
        if (typeof url !== 'string') throw new BrowserError(`browser: history seq ${seq} navigate has no url`, 'BROWSER_HISTORY_INVALID')
        await this.navigate(session, { url })
        journal.record(session, 'replay', { seq, of: entry.action, url }, true)
        return
      }
      case 'click': {
        const target = entry.params.target as BrowserElementTarget | undefined
        if (target !== undefined) {
          await this.click(session, { target })
          journal.record(session, 'replay', { seq, of: entry.action, target }, true)
          return
        }
        const x = entry.params.x
        const y = entry.params.y
        if (typeof x !== 'number' || typeof y !== 'number') throw new BrowserError(`browser: history seq ${seq} click has no coordinates`, 'BROWSER_HISTORY_INVALID')
        await this.click(session, { x, y })
        journal.record(session, 'replay', { seq, of: entry.action, x, y }, true)
        return
      }
      case 'type': {
        const text = entry.params.text
        if (typeof text !== 'string') throw new BrowserError(`browser: history seq ${seq} type has no text`, 'BROWSER_HISTORY_INVALID')
        const target = entry.params.target as BrowserElementTarget | undefined
        await this.type(session, { text, ...target !== undefined ? { target } : {} })
        journal.record(session, 'replay', { seq, of: entry.action, text, ...target !== undefined ? { target } : {} }, true)
        return
      }
      case 'scroll': {
        await this.scroll(session, entry.params as BrowserScrollRequest)
        journal.record(session, 'replay', { seq, of: entry.action }, true)
        return
      }
      case 'key': {
        const key = entry.params.key
        if (typeof key !== 'string') throw new BrowserError(`browser: history seq ${seq} key has no key`, 'BROWSER_HISTORY_INVALID')
        await this.key(session, { key })
        journal.record(session, 'replay', { seq, of: entry.action, key }, true)
        return
      }
      case 'execute': {
        const script = entry.params.script
        if (typeof script !== 'string') throw new BrowserError(`browser: history seq ${seq} execute has no script`, 'BROWSER_HISTORY_INVALID')
        const recordedArgs = entry.params.args
        const args = Array.isArray(recordedArgs)
          ? recordedArgs.filter((a): a is string | number | boolean => typeof a === 'string' || typeof a === 'number' || typeof a === 'boolean')
          : undefined
        const result = await this.execute(session, { script, ...args !== undefined && args.length > 0 ? { args } : {} })
        journal.record(session, 'replay', { seq, of: entry.action, script, ...args !== undefined && args.length > 0 ? { args } : {} }, result.ok, result.ok ? { result: String(result.value) } : { error: result.exception })
        return
      }
      default:
        throw new BrowserError(`browser: history seq ${seq} action "${entry.action}" is not replayable`, 'BROWSER_HISTORY_NOT_REPLAYABLE')
    }
  }

  /** Download a URL to a local file through the provider. */
  async download(session: BrowserSessionId, request: BrowserDownloadRequest, signal?: AbortSignal): Promise<BrowserDownloadResult> {
    return this.resolveProvider(session).download(session, request, signal)
  }

  /** Export the session's cookies through the provider. */
  async flushAuth(session: BrowserSessionId): Promise<readonly ExportedCookie[]> {
    return this.resolveProvider(session).flushAuth(session)
  }

  /** Import cookies into the session through the provider. */
  async restoreAuth(session: BrowserSessionId, cookies: readonly ExportedCookie[]): Promise<number> {
    return this.resolveProvider(session).restoreAuth(session, cookies)
  }

  /** Close the session through the selected provider. Idempotent; a missing
   *  provider is treated as already-closed so teardown paths stay no-ops. */
  async close(session: BrowserSessionId, options?: { readonly releasePages?: boolean }): Promise<void> {
    try {
      await this.resolveProvider(session).close(session, options)
    } catch (error) {
      const code = error instanceof BrowserError ? (error as { code?: string }).code : undefined
      if (code === 'BROWSER_PROVIDER_UNAVAILABLE'
        || code === 'BROWSER_PROVIDER_CONFIGURED_MISSING'
        || code === 'BROWSER_PROVIDER_CONFIGURED_UNAVAILABLE'
        || code === 'BROWSER_PROVIDER_AMBIGUOUS') {
        return // provider gone; nothing to close
      }
      throw error
    } finally {
      this.panelSessions.delete(session)
    }
  }
}

export default BrowserRuntime
