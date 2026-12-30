/** Main-owned native presentation; a DOM viewport is an address, never a guest. */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { DesktopNativeViews, DesktopNativeLease, DesktopNativeState, DesktopBrowserPluginBridge, SidebarNativeSlot } from '../../types.ts'
import { tabWireId } from '../../browser/handles.ts'
import type { BrowserPageOptions, BrowserPage } from '../browser/BrowserPage.ts'
import { emptyBrowserFrame, type BrowserFrame, type BrowserFrameState, type BrowserCarrierState } from '../browser/BrowserFrame.ts'
import type { BrowserPresentation } from '../view/BrowserPresentation.ts'
import type { BrowserTarget } from '../browser/url.ts'
import { parseBrowserAddress } from '../browser/url.ts'
import { clampZoom } from '../../browser/zoom-range.ts'
import { announceBrowserShortcut } from '../browser/chrome-events.ts'
import { browserAddressCheckpoint } from '../browser/BrowserPersistence.ts'
import { installReferenceOverlay } from './reference-overlay.ts'
import type { NativeChildPresentation } from './NativeChildPresentation.ts'

export type NativeSlotRegistrar = (tab: TabId, scope: string, viewportId: string, signal: AbortSignal) => Promise<SidebarNativeSlot>

function failure(code: string): Error { return Object.assign(new Error(code), { code }) }

/** How long a handle-stale retry may wait for superseded attempts to settle. */
const STALE_ATTEMPT_GRACE_MS = 5_000

/** Native leases share one attachment lifetime and never create a webview or another carrier. */
export class NativeViewPage implements BrowserFrame, BrowserPresentation {
  private readonly state = createSnapshotStore<BrowserFrameState>(emptyBrowserFrame())
  private readonly carrier = createSnapshotStore<BrowserCarrierState>({ stage: 'idle' })
  private attachment: { viewport: string; lifetime: AbortController } | undefined
  private mounted: { viewport: string } | undefined
  private lease: DesktopNativeLease | undefined
  private unsubscribe: (() => void) | undefined
  private pending: BrowserTarget | undefined
  private initialization: Promise<void> | undefined
  private initializedWith: { viewport: string; lifetime: AbortController } | undefined
  private staleRetried = false
  private staleRetry = false
  private readonly releases = new Set<Promise<void>>()
  private readonly attempts = new Set<Promise<void>>()
  private disposed = false
  private revision = 0
  private attached = false
  private disposal: Promise<void> | undefined
  private documentLifetime: AbortController | undefined
  private releaseChildOwner: (() => void) | undefined
  private unsubscribeChildren: (() => void) | undefined
  private zoomFactor = 1
  private zoomPinned = false
  private lastFindQuery = ''
  /** Revision of the navigation whose user clicked Stop; its late abort is not a page error. */
  private stoppedRevision: number | undefined
  private unsubscribeShortcut: (() => void) | undefined
  private readonly options: BrowserPageOptions
  private readonly native: DesktopNativeViews
  private readonly register: NativeSlotRegistrar
  private readonly workspace: (signal: AbortSignal) => Promise<string>
  private readonly owner: string
  private readonly capture?: (intent: object, owner?: string) => Promise<void>
  private readonly children?: NativeChildPresentation
  constructor(options: BrowserPageOptions, native: DesktopNativeViews,
    register: NativeSlotRegistrar, workspace: (signal: AbortSignal) => Promise<string>,
    owner: string, capture?: (intent: object, owner?: string) => Promise<void>,
    children?: NativeChildPresentation, pluginBridge?: DesktopBrowserPluginBridge) {
    this.options = options
    this.native = native
    this.register = register
    this.workspace = workspace
    this.owner = owner
    this.capture = capture
    this.children = children
    const tabId = options.tabId
    if (pluginBridge !== undefined && tabId !== undefined) {
      this.unsubscribeShortcut = pluginBridge.on('dsh-browser:browser-chrome-shortcut', payload => {
        if (typeof payload !== 'object' || payload === null) return
        const request = payload as { lease?: unknown; shortcut?: unknown }
        if (request.lease !== this.lease) return
        const shortcut = request.shortcut
        if (shortcut !== 'find' && shortcut !== 'zoom-in' && shortcut !== 'zoom-out' && shortcut !== 'zoom-reset') return
        announceBrowserShortcut({ tabId, shortcut, ...this.lease === undefined ? {} : { sourcePageId: this.lease } })
      })
    }
  }

  readonly lifecycle = { getSnapshot: (): BrowserCarrierState => this.carrier.getSnapshot(),
    subscribe: (listener: () => void): (() => void) => this.carrier.subscribe(listener) }
  getSnapshot = (): BrowserFrameState => this.state.getSnapshot()
  subscribe = (listener: () => void): (() => void) => this.state.subscribe(listener)
  readonly zoom = { setFactor: (factor: number) => { this.setZoom(factor) } }
  readonly find = {
    find: (query: string, direction: 'forward' | 'backward', restart?: boolean) => this.findInPage(query, direction, restart),
    stop: () => { this.stopFind() },
  }

  acknowledge(requestId: string): void { this.state.set({ ...this.state.getSnapshot(), navigationId: requestId }) }

  mount(viewport: string): () => void {
    this.detach()
    if (this.disposed) return () => {}
    const mounted = { viewport }
    this.mounted = mounted
    const element = document.getElementById(viewport)
    if (element !== null) element.dataset.sidebarBrowserFrame = 'native'
    this.pending ??= this.state.getSnapshot().target
    this.initialize()
    return () => { if (this.mounted === mounted) this.detach() }
  }

  loadUrl(target: BrowserTarget, navigationId?: string): void {
    if (this.disposed) return
    this.documentLifetime?.abort()
    this.revision++
    this.pending = target
    this.state.set({ ...this.state.getSnapshot(), target, navigationId, address: 'requested', loading: true, documentReady: false, error: undefined })
    this.options.persist(browserAddressCheckpoint(target, this.revision))
    if (this.lease !== undefined && this.attached) this.navigatePending()
    else {
      // A carrier attempt that never settles (a hung slot/acquire call, e.g. a
      // session-restored tab attaching while the host is still restarting)
      // would otherwise wedge every later load or reload: initialize() only
      // skips an attempt that still owns the CURRENT attachment, so cancel the
      // superseded one and let a fresh attempt start.
      if (this.initialization !== undefined && this.lease === undefined) this.releaseAttachment()
      this.initialize()
    }
  }

  goBack(): void { void this.history(-1) }
  goForward(): void { void this.history(1) }
  reload(): void {
    if (this.disposed) return
    if (this.lease === undefined) {
      const current = this.state.getSnapshot()
      if (current.target !== undefined) this.loadUrl(current.target, current.navigationId)
      return
    }
    this.stoppedRevision = undefined
    void this.command('Page.reload').catch(error => {
      if (this.stoppedRevision === this.revision) return
      this.fail(error)
    })
  }
  /** Stop the current document load without discarding the committed page. */
  stop(): void {
    if (this.disposed || this.lease === undefined || !this.attached) return
    this.stoppedRevision = this.revision
    void this.command('Page.stopLoading').then(() => {
      if (this.disposed) return
      const current = this.state.getSnapshot()
      if (current.loading) this.state.set({ ...current, loading: false })
    }).catch(error => this.fail(error))
  }

  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal
    this.disposed = true
    this.unsubscribeShortcut?.()
    this.unsubscribeShortcut = undefined
    this.detach()
    this.disposal = (async () => { await this.initialization; await Promise.all(this.releases) })()
    return this.disposal
  }

  private detach(): void {
    this.mounted = undefined
    this.releaseAttachment()
  }

  private releaseAttachment(): void {
    this.releaseChildOwner?.(); this.releaseChildOwner = undefined
    this.unsubscribeChildren?.(); this.unsubscribeChildren = undefined
    this.documentLifetime?.abort()
    this.documentLifetime = undefined
    this.attachment?.lifetime.abort()
    this.attachment = undefined
    this.attached = false
    this.unsubscribe?.(); this.unsubscribe = undefined
    const lease = this.lease; this.lease = undefined
    if (lease !== undefined) this.release(lease)
    this.carrier.set({ stage: 'idle' })
  }

  private release(lease: DesktopNativeLease): void {
    const pending = this.native.release(lease).finally(() => { this.releases.delete(pending) })
    this.releases.add(pending)
    void pending.catch(error => console.error('Native Sidebar release failed', error))
  }

  private initialize(): void {
    const child = this.options.tabId === undefined ? undefined : this.children?.child(this.options.tabId)
    if (this.mounted === undefined || (this.pending === undefined && child === undefined)) return
    const mounted = this.mounted
    this.attachment ??= { viewport: this.mounted.viewport, lifetime: new AbortController() }
    const attachment = this.attachment
    if (attachment === undefined || this.lease !== undefined) return
    // An attempt already running on the current attachment is fine; one running
    // on a superseded attachment is cancelled work, so it must not gate a retry.
    if (this.initialization !== undefined && this.initializedWith === attachment) return
    const attempt = this.initializedWith = attachment
    const init = (async () => {
      await Promise.all(this.releases)
      const signal = attachment.lifetime.signal
      signal.throwIfAborted()
      const tab = this.options.tabId
      if (tab === undefined) throw failure('BROWSER_OWNER_UNKNOWN')
      const scope = tabWireId({ owner: this.owner, session: 'sidebar', tab })
      const slot = await this.register(tab, scope, attachment.viewport, signal)
      const reservation = child === undefined
        ? await (async () => {
          const workspace = await this.workspace(signal)
          return this.native.persistentSession === true ? this.native.acquire(scope, workspace, true) : this.native.acquire(scope, workspace)
        })() : { lease: child.lease }
      const { lease } = reservation
      if (signal.aborted) { this.release(lease); return }
      this.staleRetried = false
      this.lease = lease
      this.unsubscribe = this.native.onState(lease, event => { this.observe(lease, event) })
      if (child === undefined) await this.native.attach(lease, slot)
      else {
        const children = this.children
        if (children === undefined) throw failure('BROWSER_NATIVE_CHILD_UNAVAILABLE')
        const adopted = await children.api.adopt(child.request, slot)
        if (adopted.child !== scope || adopted.lease !== lease) throw failure('BROWSER_HANDLE_STALE')
        this.pending = undefined
      }
      signal.throwIfAborted()
      this.attached = true
      this.applyZoom()
      if (this.children !== undefined) {
        this.unsubscribeChildren = this.children.listen(scope)
        const release = await this.children.api.registerOwner(scope, slot)
        if (signal.aborted) { release(); return }
        this.releaseChildOwner = release
      }
      this.navigatePending()
    })().catch(async error => {
      if (attachment.lifetime.signal.aborted) return
      // A superseded attempt can still hold a view of this scope while its
      // release settles, so a retry can race it and get HANDLE_STALE. Retry
      // once after the pending releases drain instead of failing the load.
      if (error instanceof Error && (error as { code?: unknown }).code === 'BROWSER_HANDLE_STALE' && !this.staleRetried) {
        this.staleRetried = true
        // A superseded attempt's own host calls can still be in flight — a
        // register/acquire that claims the scope before it notices the abort and
        // releases it. Waiting only on `releases` lets the retry lose that race,
        // so give those attempts a bounded window to settle too. The bound keeps
        // a genuinely hung attempt from wedging this retry the way it wedged the
        // first one.
        const others = [...this.attempts].filter(candidate => candidate !== init)
        await Promise.race([
          Promise.all(others).then(() => undefined, () => undefined),
          new Promise(resolve => setTimeout(resolve, STALE_ATTEMPT_GRACE_MS)),
        ])
        await Promise.all(this.releases)
        // Re-enter from this attempt's .finally once the attempt markers are
        // cleared; calling initialize() here would see this attempt as still
        // running on the current attachment and return early.
        if (!attachment.lifetime.signal.aborted) this.staleRetry = true
        return
      }
      this.fail(error)
    }).finally(() => {
      if (this.initialization === init) this.initialization = undefined
      if (this.initializedWith === attempt) this.initializedWith = undefined
      // Delete before any early return: a settled attempt left behind would
      // keep later stale retries waiting on it and grow the set unboundedly.
      this.attempts.delete(init)
      if (this.staleRetry) {
        this.staleRetry = false
        if (this.mounted !== undefined && !attachment.lifetime.signal.aborted) { this.initialize(); return }
      }
      if (this.mounted !== undefined && this.mounted !== mounted && (this.pending !== undefined || (this.options.tabId !== undefined && this.children?.child(this.options.tabId) !== undefined))) this.initialize()
    })
    this.initialization = init
    this.attempts.add(init)
  }

  private navigatePending(): void {
    const target = this.pending
    if (target === undefined) return
    this.pending = undefined
    void this.command('Page.navigate', { url: target.url }).catch(error => {
      // A user Stop aborts the outstanding Page.navigate; Chromium reports that as
      // an aborted navigation. The Stop path owns the resulting loading state, so
      // do not turn the expected cancellation into a page error or drop the view.
      if (this.stoppedRevision === this.revision) return
      this.fail(error)
    })
  }

  private observe(lease: DesktopNativeLease, event: DesktopNativeState): void {
    if (this.lease !== lease || this.disposed) return
    this.lastFindQuery = ''
    this.documentLifetime?.abort()
    if (event.stage === 'failed' || event.stage === 'closed') { this.fail(failure(event.code ?? 'BROWSER_GUEST_CLOSED')); return }
    this.carrier.set({ stage: 'guest', guestId: lease, generation: event.generation })
    this.state.set({ ...this.state.getSnapshot(), loading: true, documentReady: false })
    if (event.stage !== 'document' || !event.frameId || !event.loaderId) return
    const revision = this.revision
    void (async () => {
      const answer = await this.command('Runtime.evaluate', { expression: '({url:location.href,title:document.title})', returnByValue: true }) as { result?: { value?: { url?: string; title?: string } } }
      const history = await this.command('Page.getNavigationHistory') as { currentIndex: number; entries: readonly object[] }
      if (this.lease !== lease || revision !== this.revision || this.carrier.getSnapshot().generation !== event.generation) return
      if (answer.result?.value?.url === 'about:blank' && this.options.tabId !== undefined && this.children?.child(this.options.tabId) !== undefined) {
        this.carrier.set({ stage: 'ready', guestId: lease, generation: event.generation, frameId: event.frameId, loaderId: event.loaderId })
        this.state.set({ ...this.state.getSnapshot(), target: { kind: 'blank', url: 'about:blank', title: answer.result.value.title ?? '' },
          address: 'observed', loading: false, documentReady: true,
          canGoBack: history.currentIndex > 0, canGoForward: history.currentIndex < history.entries.length - 1, error: undefined })
        return
      }
      const observed = parseBrowserAddress(answer.result?.value?.url ?? '', undefined)
      if (!observed.ok) throw failure('BROWSER_DOCUMENT_UNACKNOWLEDGED')
      const target = { ...observed.target, ...typeof answer.result?.value?.title === 'string' ? { title: answer.result.value.title } : {} }
      this.carrier.set({ stage: 'ready', guestId: lease, generation: event.generation, frameId: event.frameId, loaderId: event.loaderId })
      this.state.set({ ...this.state.getSnapshot(), target, address: 'observed', loading: false, documentReady: true,
        canGoBack: history.currentIndex > 0, canGoForward: history.currentIndex < history.entries.length - 1, error: undefined })
      this.options.persist(browserAddressCheckpoint(target, this.revision))
      const capture = this.capture
      const attachment = this.attachment
      if (capture !== undefined && attachment !== undefined) {
        this.documentLifetime = new AbortController()
        const signal = AbortSignal.any([attachment.lifetime.signal, this.documentLifetime.signal])
        installReferenceOverlay(async expression => {
          signal.throwIfAborted()
          const answer = await this.command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }) as {
            result?: { value?: unknown }; exceptionDetails?: object
          }
          if (answer.exceptionDetails !== undefined) throw failure('BROWSER_DOCUMENT_UNACKNOWLEDGED')
          return answer.result?.value
        }, intent => capture(intent, this.owner), signal)
      }
    })().catch(error => {
      if (this.lease === lease && revision === this.revision && this.carrier.getSnapshot().generation === event.generation) this.fail(error)
    })
  }

  private command(method: string, params?: object): Promise<object> {
    if (this.lease === undefined) return Promise.reject(failure('BROWSER_GUEST_CLOSED'))
    return this.native.command(this.lease, method, params)
  }
  private setZoom(factor: number): void {
    if (this.disposed) return
    this.zoomFactor = clampZoom(factor)
    this.zoomPinned = true
    this.applyZoom()
  }
  private applyZoom(): void {
    if (this.disposed || !this.zoomPinned || this.lease === undefined || !this.attached) return
    void this.command('DshBrowser.setZoomFactor', { factor: this.zoomFactor }).catch(() => { /* A replaced guest re-applies zoom on attach. */ })
  }
  private async findInPage(query: string, direction: 'forward' | 'backward', restart = false): Promise<{ matches: number; active: number }> {
    if (this.disposed || this.lease === undefined || !this.attached || query === '') return { matches: 0, active: 0 }
    const findNext = restart === true || this.lastFindQuery !== query
    this.lastFindQuery = query
    try {
      const result = await this.command('DshBrowser.findInPage', { query, forward: direction === 'forward', findNext }) as { matches?: unknown; active?: unknown }
      const matches = typeof result.matches === 'number' && Number.isFinite(result.matches) ? Math.max(0, Math.floor(result.matches)) : 0
      const active = typeof result.active === 'number' && Number.isFinite(result.active) ? Math.min(Math.max(0, Math.floor(result.active)), matches) : 0
      return { matches, active }
    } catch {
      return { matches: 0, active: 0 }
    }
  }
  private stopFind(): void {
    this.lastFindQuery = ''
    if (this.disposed || this.lease === undefined || !this.attached) return
    void this.command('DshBrowser.stopFindInPage').catch(() => {})
  }

  private async history(delta: number): Promise<void> {
    try {
      const history = await this.command('Page.getNavigationHistory') as { currentIndex: number; entries: readonly { id: number }[] }
      const entry = history.entries[history.currentIndex + delta]
      if (entry !== undefined) await this.command('Page.navigateToHistoryEntry', { entryId: entry.id })
    } catch (error) { this.fail(error) }
  }

  private fail(error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error)
    this.releaseAttachment()
    this.pending = undefined
    if (this.disposed) return
    this.carrier.set({ stage: 'failed', reason: 'guest-bootstrap-failed', detail })
    const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'BROWSER_NATIVE_SURFACE_UNAVAILABLE'
    this.state.set({ ...this.state.getSnapshot(), loading: false, documentReady: false, error: { code, description: detail } })
  }
}

export function createNativePage(options: BrowserPageOptions, native: DesktopNativeViews, register: NativeSlotRegistrar,
  workspace: (signal: AbortSignal) => Promise<string>, owner: string,
  capture?: (intent: object, owner?: string) => Promise<void>, children?: NativeChildPresentation): BrowserPage {
  const page = new NativeViewPage(options, native, register, workspace, owner, capture, children)
  const child = options.tabId === undefined ? undefined : children?.child(options.tabId)
  return { frame: page, presentation: page, ...child === undefined ? {} : {
    adoption: { url: child.url, acknowledge: (requestId: string) => { page.acknowledge(requestId) } },
  } }
}
