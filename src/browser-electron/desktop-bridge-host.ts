import { CARRIER_CALL_TIMEOUT_MS, CARRIER_DOWNLOAD_TIMEOUT_MS, CARRIER_PROBE_TIMEOUT_MS } from '../../assets/browser-policy.mjs'
/** Drive the visible sidebar guest through canonical, bridge-bound handles. */
import { BridgeConnection, type BridgeEndpoint } from './bridge-connection.ts'
import { readFileSync } from 'node:fs'
import { bridgeEndpointPath } from '../host/paths.ts'
import { randomUUID } from 'node:crypto'
import { readTabHandle, resolveSessionHandle, resolveTabHandle, sessionWireId, tabWireId, type BrowserSessionWireId, type BrowserTabWireId } from '../browser/handles.ts'
import type { CommandOptions, ElectronBrowserViewHost, ElectronViewHandle, BrowserUserAction } from './provider.ts'
import type { BrowserDownloadNetworkEvidence, CarrierPage, CarrierLossReason } from '../browser/types.ts'
import { BridgeVersionError, bridgePackageError, isBridgeVersionMismatch } from '../bridge-compatibility.ts'

export { bridgeEndpointPath }

const PANEL_NOT_DISPLAYED = 'panel-not-displayed'
const PANEL_INITIALIZING = 'panel-initializing'
/** Bridge error codes meaning the whole session was retired or expired on the host. */
const STALE_SESSION_CODES = new Set(['BROWSER_SESSION_UNKNOWN', 'BROWSER_SESSION_EXPIRED'])
/** Time the client leaves for the bridge's own timeout answer after the operation deadline. */
const BRIDGE_REPLY_GRACE_MS = 2_000

export class BrowserPanelNotDisplayedError extends Error {
  readonly code: string
  constructor(detail: string, code = PANEL_NOT_DISPLAYED) {
    super(`dsh-builtin-browser: this conversation's sidebar page did not attach (${detail})`)
    this.name = 'BrowserPanelNotDisplayedError'
    this.code = code
  }
}

interface View {
  readonly scope: BrowserSessionWireId
  bound: boolean
  adopted?: boolean
}

export class DesktopBridgeViewHost implements ElectronBrowserViewHost {
  readonly referenceOverlayOwner = 'client' as const
  readonly carrierName = 'desktop-sidebar'
  private readonly connection: BridgeConnection
  private readonly views = new Map<string, View>()
  private readonly orphaned = new Map<BrowserTabWireId, BrowserSessionWireId>()
  private activeScope: BrowserSessionWireId | undefined
  private readonly retiredSessions = new Set<BrowserSessionWireId>()
  private lostListener: ((reason: CarrierLossReason) => void) | undefined
  private staleSessionListener: ((scope: BrowserSessionWireId) => void) | undefined
  private staleTabListener: ((viewId: string) => void) | undefined
  private static refuseIframe = false
  private static versionError: string | undefined
  private readonly isQuiet: () => boolean
  private constructor(endpoint: BridgeEndpoint, isQuiet: () => boolean = () => false) {
    this.isQuiet = isQuiet
    this.connection = new BridgeConnection(endpoint, bridgeEndpointPath(), () => this.lostListener?.('shell-exited'))
  }

  onLost(listener: (reason: CarrierLossReason) => void): void { this.lostListener = listener }
  onStaleSession(listener: (scope: BrowserSessionWireId) => void): void { this.staleSessionListener = listener }
  onStaleTab(listener: (viewId: string) => void): void { this.staleTabListener = listener }

  private handleStaleAnswer(answer: Record<string, unknown>, handle: BrowserSessionWireId | BrowserTabWireId): void {
    const code = typeof answer.code === 'string' ? answer.code : ''
    // A retired tab handle is per-tab state, not a reason to evict healthy sibling tabs.
    // BROWSER_GUEST_CLOSED is the pre-retirement spelling from the same guest loss path.
    const tabHandle = typeof handle === 'string' && handle.startsWith('dsh-tab:') ? handle as BrowserTabWireId : undefined
    const tabLoss = tabHandle !== undefined && (code === 'BROWSER_HANDLE_STALE' || code === 'BROWSER_GUEST_CLOSED')
    const sessionLoss = STALE_SESSION_CODES.has(code) || (code === 'BROWSER_HANDLE_STALE' && answer.staleSession === true)
    if (!tabLoss && !sessionLoss) return
    let scope: BrowserSessionWireId
    try {
      scope = sessionWireId(readTabHandle(handle as BrowserTabWireId))
    } catch {
      scope = handle as BrowserSessionWireId
    }
    if (tabHandle !== undefined && (tabLoss || sessionLoss)) {
      this.views.delete(tabHandle)
      this.orphaned.delete(tabHandle)
    }
    if (tabLoss && !sessionLoss) {
      if (this.activeScope === scope && ![...this.views.values()].some(entry => entry.scope === scope)) this.activeScope = undefined
      this.staleTabListener?.(tabHandle!)
      return
    }
    for (const [id, entry] of this.views) if (entry.scope === scope) this.views.delete(id)
    for (const [id, held] of this.orphaned) if (held === scope) this.orphaned.delete(id)
    if (this.activeScope === scope) this.activeScope = undefined
    this.retiredSessions.add(scope)
    this.staleSessionListener?.(scope)
  }
  available(): boolean { return true }
  static refusedIframePanel(): boolean { return this.refuseIframe }
  static compatibilityError(): string | undefined { return this.versionError }

  static async discover(_owner?: string, isQuiet?: () => boolean): Promise<DesktopBridgeViewHost | undefined> {
    this.refuseIframe = false
    this.versionError = undefined
    let endpoint: BridgeEndpoint
    try {
      const raw = JSON.parse(readFileSync(bridgeEndpointPath(), 'utf8')) as Partial<BridgeEndpoint>
      if (typeof raw.port !== 'number' || typeof raw.token !== 'string' || typeof raw.pid !== 'number') return undefined
      endpoint = { port: raw.port, token: raw.token, pid: raw.pid, ...raw.updatedAt === undefined ? {} : { updatedAt: raw.updatedAt } }
    } catch { return undefined }
    const probe = new BridgeConnection(endpoint, bridgeEndpointPath())
    try {
      const answer = await probe.call({ op: 'list' }, CARRIER_PROBE_TIMEOUT_MS)
      if (isBridgeVersionMismatch(answer)) throw new BridgeVersionError()
      if (answer.ok !== true) return undefined
      if (typeof answer.protocol !== 'number' || !Number.isInteger(answer.protocol)) throw new BridgeVersionError()
      if (answer.frame === 'iframe') { this.refuseIframe = true; return undefined }
      return new DesktopBridgeViewHost(endpoint, isQuiet)
    } catch (error) {
      const versionError = bridgePackageError(error) ?? (error instanceof BridgeVersionError ? error : undefined)
      if (versionError !== undefined) {
        this.versionError = versionError.message
        throw versionError
      }
      return undefined
    }
    finally { probe.close() }
  }

  async listPages(scope: BrowserSessionWireId, _options: { readonly requireRunning?: boolean } = {}): Promise<readonly CarrierPage[]> {
    resolveSessionHandle(scope)
    const answer = await this.connection.call({ op: 'list', handle: scope }, CARRIER_PROBE_TIMEOUT_MS)
    if (answer.ok !== true) { this.handleStaleAnswer(answer, scope); throw Object.assign(new Error(String(answer.error ?? 'sidebar page listing failed')), { code: answer.code }) }
    if (!Array.isArray(answer.sidebar)) throw new Error('invalid sidebar page listing')
    const pages: CarrierPage[] = []
    for (const page of answer.sidebar) {
      if (typeof page?.id !== 'string') throw new Error('invalid sidebar page handle')
      resolveTabHandle(resolveSessionHandle(scope), page.id)
      if (!this.views.has(page.id)) pages.push({ id: page.id, url: String(page.url ?? ''), title: String(page.title ?? '') })
    }
    return pages
  }

  async adoptPage(id: BrowserTabWireId, scope = sessionWireId(readTabHandle(id))): Promise<ElectronViewHandle> {
    const identity = tabWireId(resolveTabHandle(resolveSessionHandle(scope), id))
    const answer = await this.connection.call({ op: 'adoptPage', handle: identity })
    if (answer.ok !== true || answer.id !== id) { this.handleStaleAnswer(answer, identity); throw Object.assign(new Error(String(answer.error ?? 'sidebar page adoption failed')), { code: answer.code }) }
    const handle = this.createView(identity)
    const entry = this.views.get(handle.id)!
    entry.bound = true
    entry.adopted = true
    return handle
  }

  async closePage(id: BrowserTabWireId, scope = sessionWireId(readTabHandle(id))): Promise<void> {
    const identity = tabWireId(resolveTabHandle(resolveSessionHandle(scope), id))
    const blank = this.views.get(id)?.bound === false
    const answer = await this.connection.call({ op: blank ? 'releaseTab' : 'closePage', handle: identity }, 10_000)
    if (answer.ok !== true || (!blank && answer.closed !== 1)) { this.handleStaleAnswer(answer, identity); throw Object.assign(new Error(`dsh-builtin-browser: could not close sidebar page: ${String(answer.error ?? 'close not acknowledged')}`), { code: answer.code }) }
    this.views.delete(id)
    this.orphaned.delete(id)
  }

  private async guestFor(id: BrowserTabWireId, url?: string, options?: CommandOptions, checkNavigation?: () => void): Promise<Record<string, unknown> | undefined> {
    const entry = this.views.get(id)
    if (entry === undefined) throw new Error('dsh-builtin-browser: sidebar view was released')
    const check = (): void => {
      options?.signal?.throwIfAborted()
      checkNavigation?.()
      if (this.views.get(id) !== entry) throw new Error('dsh-builtin-browser: sidebar view was released')
    }
    check()
    if (entry.bound) return undefined
    if (options?.initialize === false || options?.present === false) {
      throw new BrowserPanelNotDisplayedError('this view has no attached guest yet', PANEL_INITIALIZING)
    }
    if (entry.adopted) throw new Error('dsh-builtin-browser: the sidebar page this view was adopted from is gone')
    const deadline = options?.deadline ?? Date.now() + CARRIER_CALL_TIMEOUT_MS
    const transactionId = randomUUID()
    const cancel = (): void => { void this.connection.call({ op: 'cancelSidebar', handle: id, transactionId }, 2_000).catch(() => {}) }
    options?.signal?.addEventListener('abort', cancel, { once: true })
    let answer: Record<string, unknown>
    try {
      answer = await this.connection.call({ op: 'ensureSidebar', handle: id, deadline, transactionId,
        ...url ? { url, attachOnly: true } : {} }, Math.max(1, deadline - Date.now()))
    } finally { options?.signal?.removeEventListener('abort', cancel) }
    check()
    if (answer.ok !== true) {
      this.handleStaleAnswer(answer, id)
      const code = String(answer.code ?? 'panel-initialization-failed')
      const detail = String(answer.error ?? 'sidebar unavailable')
      if (code === PANEL_NOT_DISPLAYED || code === PANEL_INITIALIZING) throw new BrowserPanelNotDisplayedError(detail, code)
      if (code === 'panel-unusable') this.lostListener?.('panel-unusable')
      throw Object.assign(new Error(`dsh-builtin-browser: sidebar unavailable (${detail})`), { code, initialization: answer.initialization })
    }
    if (answer.id !== id) throw new Error('dsh-builtin-browser: sidebar returned a different tab handle')
    entry.bound = true
    return answer.navigation && typeof answer.navigation === 'object' ? answer.navigation as Record<string, unknown> : undefined
  }

  createView(identity: BrowserTabWireId): ElectronViewHandle {
    const scope = sessionWireId(readTabHandle(identity))
    if (this.retiredSessions.has(scope)) throw new Error('dsh-builtin-browser: sidebar session was released')
    const id = identity
    this.activeScope = scope
    if (this.views.has(id)) throw new Error('dsh-builtin-browser: sidebar view is already bound')
    this.views.set(id, { scope, bound: false })
    let latestNavigation = 0
    return {
      id,
      download: async (url, savePath) => {
        await this.guestFor(id)
        const answer = await this.connection.call({ op: 'download', handle: id, url, savePath }, CARRIER_DOWNLOAD_TIMEOUT_MS)
        if (answer.ok !== true) { this.handleStaleAnswer(answer, id); throw Object.assign(new Error(`dsh-builtin-browser: sidebar download failed: ${String(answer.error)}`), { code: answer.code }) }
        return answer.transfer as BrowserDownloadNetworkEvidence | undefined
      },
      sendCommand: async (method, params, options) => {
        const url = method === 'Page.navigate' ? String(params?.url ?? '') : undefined
        const sequence = url === undefined ? latestNavigation : ++latestNavigation
        const check = (): void => {
          if (sequence !== latestNavigation) throw Object.assign(new Error('a newer navigation was requested for this sidebar view'), { code: 'panel-navigation-superseded' })
        }
        const navigation = await this.guestFor(id, url, options, check)
        check()
        if (navigation !== undefined) return navigation
        const operationMs = options?.deadline === undefined ? CARRIER_CALL_TIMEOUT_MS : Math.max(1, options.deadline - Date.now())
        const answer = await this.connection.call({
          op: 'cdp',
          handle: id,
          method,
          params,
          ...options?.deadline === undefined ? {} : { deadline: options.deadline },
          ...options?.sessionId !== undefined ? { sessionId: options.sessionId } : {},
        }, operationMs + BRIDGE_REPLY_GRACE_MS)
        if (answer.ok !== true) {
          this.handleStaleAnswer(answer, id)
          const message = `dsh-builtin-browser: sidebar command failed: ${String(answer.error)}`
          const error = new Error(message)
          // Newer bridges mark command expiry as a code. The text fallback keeps an older installed
          // bridge compatible: without it the provider sees a generic failure and skips quarantine.
          if (answer.code === 'BROWSER_CDP_TIMEOUT' || /did not answer within \d+ms/u.test(String(answer.error ?? ''))) error.name = 'TimeoutError'
          throw Object.assign(error, { code: answer.code })
        }
        return (answer.result ?? {}) as Record<string, unknown>
      },
    }
  }

  destroyView(handle: ElectronViewHandle): void {
    const entry = this.views.get(handle.id)
    if (entry?.bound && !entry.adopted) this.orphaned.set(tabWireId(readTabHandle(handle.id)), entry.scope)
    this.views.delete(handle.id)
  }

  showView(handle: ElectronViewHandle, _label?: string, options?: { readonly quiet?: boolean; readonly select?: boolean }): void {
    if ((options?.quiet ?? this.isQuiet()) && options?.select !== true) return
    if (!this.views.get(handle.id)?.bound) return
    const id = tabWireId(readTabHandle(handle.id))
    void this.connection.call({ op: 'showTab', handle: id }, CARRIER_PROBE_TIMEOUT_MS).then(answer => { if (answer.ok !== true) this.handleStaleAnswer(answer, id) }, () => {})
  }

  onUserAction(_handler: (action: BrowserUserAction) => void): void {}

  async presentView(handle: ElectronViewHandle, _label?: string, options?: { readonly quiet?: boolean; readonly select?: boolean }): Promise<void> {
    if ((options?.quiet ?? this.isQuiet()) && options?.select !== true) return
    const id = tabWireId(readTabHandle(handle.id))
    await this.guestFor(id)
    const answer = await this.connection.call({ op: 'showTab', handle: id })
    if (answer.ok !== true) { this.handleStaleAnswer(answer, id); throw Object.assign(new Error(String(answer.error ?? 'sidebar selection failed')), { code: answer.code }) }
  }

  async retireSession(scope: BrowserSessionWireId): Promise<void> {
    await this.retireScope(scope, false)
  }

  private async retireScope(scope: BrowserSessionWireId, closePages: boolean): Promise<void> {
    resolveSessionHandle(scope)
    if (this.retiredSessions.has(scope)) return
    this.retiredSessions.add(scope)
    const answer = await this.connection.call({ op: 'releaseSession', handle: scope, ...closePages ? { closePages: true } : {} })
    if (answer.ok !== true) { this.handleStaleAnswer(answer, scope); throw Object.assign(new Error(String(answer.error ?? 'sidebar release failed')), { code: answer.code }) }
    for (const [id, held] of this.orphaned) if (held === scope) this.orphaned.delete(id)
  }

  async releasePage(scope?: BrowserSessionWireId): Promise<void> {
    if (scope !== undefined) resolveSessionHandle(scope)
    const mine = new Set<BrowserTabWireId>()
    const scopes = new Set<BrowserSessionWireId>()
    for (const [id, entry] of this.views) {
      if (scope !== undefined && entry.scope !== scope) continue
      scopes.add(entry.scope)
      if (entry.bound && !entry.adopted) mine.add(tabWireId(readTabHandle(id)))
      this.views.delete(id)
    }
    for (const [id, held] of this.orphaned) {
      if (scope !== undefined && held !== scope) continue
      scopes.add(sessionWireId(readTabHandle(id)))
      mine.add(tabWireId(readTabHandle(id)))
      this.orphaned.delete(id)
    }
    if (scope !== undefined) scopes.add(scope)
    try {
      const results = await Promise.allSettled([...mine].map(async id => {
        const answer = await this.connection.call({ op: 'closePage', handle: id }, 10_000)
        if (answer.ok !== true || answer.closed !== 1) throw new Error(String(answer.error ?? 'sidebar close not acknowledged'))
      }))
      const failure = results.find(result => result.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
    } finally {
      await Promise.all([...scopes].map(handle => this.retireScope(handle, true)))
    }
  }

  async collapse(): Promise<void> {
    if (this.activeScope === undefined) return
    await this.connection.call({ op: 'collapseSidebar', handle: this.activeScope }, 10_000).catch(() => {})
  }

  dispose(): void {
    this.connection.close()
    this.views.clear()
    this.orphaned.clear()
    this.activeScope = undefined
  }
}
