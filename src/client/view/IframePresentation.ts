/// <reference path="../css-modules.d.ts" />
import { GUEST_ACCESS_GLOBAL, GUEST_ACCESS_PARAM, GUEST_DOCUMENT_ROUTE, GUEST_ROUTE, RELAXED_BROWSER_SANDBOX, WEB_BROWSER_SANDBOX } from '../../../assets/browser-policy.mjs'
/** Iframe DOM and revision-tagged load observations. */
import type { BrowserTarget } from '../browser/url.ts'
import type { BrowserPresentation } from './BrowserPresentation.ts'
import css from './Browser.module.css'
import { GuestFrameHistory } from '../browser/frame-history.ts'
import { registerIframePage, registerIframeReference, type GuestReferenceCommand } from '../browser/iframe-reference.ts'
import { connectWebReferenceSource } from '../browser/web-reference-source.ts'
import { connectWebPanelAutomation } from '../browser/web-panel-automation.ts'
import { registerTakeoverSummary } from '../browser/takeover-channel.ts'
import type { TakeoverSummary } from '../../takeover-protocol.ts'
import { sameReferenceDocument } from '../../reference-page.ts'
import { childTabTargetUrl, dispatchChildTab } from '../browser/child-tabs.ts'
import { discardCredentialCandidates, publishCredentialCandidate } from '../browser/credential-candidates.ts'
import { handleAutofillMessage } from '../browser/autofill-controller.ts'
import { reportReferenceCaptureFailure } from '../reference-intents.ts'
import type { BrowserChildTabRequest } from '../../types.ts'
import { isGuestProxyUrl } from '../browser/guest-proxy-url.ts'
import { originDisplayPreference } from '../browser/display-preferences.ts'
import { clampZoom } from '../../browser/zoom-range.ts'
import { announceBrowserShortcut } from '../browser/chrome-events.ts'
import { IframeDragSuppression } from './iframe-drag-suppression.ts'

/** Route Web pages through the opaque-origin proxy. */
function guestAccessToken(): string {
  const access = (globalThis as Record<string, unknown>)[GUEST_ACCESS_GLOBAL]
  if (access !== null && typeof access === 'object' && typeof (access as { token?: unknown }).token === 'string') return (access as { token: string }).token
  return ''
}

function guestProxyUrl(url: string, context: string): string {
  if (!/^https?:\/\//iu.test(url)) return url
  if (isGuestProxyUrl(url, location.origin, GUEST_ROUTE)) return url
  const token = guestAccessToken()
  return `${location.origin}${GUEST_ROUTE}?u=${encodeURIComponent(url)}&runtime=3&storage-context=${encodeURIComponent(context)}`
    + (token === '' ? '' : `&${GUEST_ACCESS_PARAM}=${encodeURIComponent(token)}`)
    + (originDisplayPreference(url).mobileUa ? '&mobile=1' : '')
}

function capturedSourceUrl(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    const proxy = new URL(value)
    if (proxy.origin === location.origin && proxy.pathname === GUEST_ROUTE) {
      const source = proxy.searchParams.get('u')
      if (source !== null && /^https?:\/\//iu.test(source)) return new URL(source).href
    }
  } catch { /* Invalid source URLs remain subject to capture validation. */ }
  return value
}

interface IframeDocument {
  readonly target: BrowserTarget
  readonly revision: number
  readonly sandboxed: boolean
}

/** Reports only what an iframe can observe without inspecting cross-origin content. */
export interface IframePresentationEvents {
  /** @param revision - document generation whose native load completed. */
  readonly loaded: (revision: number) => void
  /** @param revision - document generation. @param observedUrl - URL reported by the owned opaque guest. */
  readonly observed: (revision: number, observedUrl: string) => void
  readonly reference?: (intent: object) => Promise<void>
  readonly childRequested?: (url: string) => void
  readonly popupRequested?: (url: string) => void
  readonly capabilityFailed?: (description: string) => void
  readonly guestReady?: (revision: number, pageId: string) => void
  readonly guestPending?: () => void
  readonly guestFailed?: (revision: number, description: string) => void
  readonly failed: (revision: number) => void
  readonly remounted: () => void
}

/** Owns the iframe element; navigation and history remain in IframeImpl. */
export class IframePresentation implements BrowserPresentation {
  private readonly pageId = `iframe:${crypto.randomUUID()}`
  private readonly unregisterReference: (() => void) | undefined
  private readonly sourceLifetime = new AbortController()
  private sourceConnection: Promise<void> | undefined
  private observedUrl: string | undefined
  /**
   * The upstream URL the proxy server records for this document's minted identity — the only
   * URL allowed to key credential capture and autofill. A guest reports its own URL and can
   * pushState or forge reports to lie about it, but it cannot change what the proxy served,
   * so verifiedUrl can never name another origin unless that origin's document truly loads
   * in this frame (at which point the hostile page is gone).
   */
  private verifiedUrl: string | undefined
  private verifyingDocumentId: string | undefined
  private unregisterPage: (() => void) | undefined
  private nextRequestId = 0
  private readonly pending = new Map<number, { readonly loadId: number; readonly url: string; readonly resolve: (value: Record<string, unknown>) => void; readonly reject: (error: Error) => void }>()
  private host: HTMLElement | undefined
  private element: HTMLIFrameElement | undefined
  private document: IframeDocument | undefined
  private rendered = false
  private readonly frameHistory = new GuestFrameHistory()
  private readonly dragSuppression = new IframeDragSuppression()
  private loadId: number | undefined
  private documentId: string | undefined
  private loadedId: number | undefined
  private nativeLoadId: number | undefined
  private nextLoadId = 0
  private childRequestId = 0
  private identityTimer: ReturnType<typeof setTimeout> | undefined
  private identityRetried = false
  private fillConfirmation: { readonly element: HTMLElement; readonly timer: ReturnType<typeof setTimeout>; readonly settle: (confirmed: boolean) => void } | undefined
  private autofillPort: MessagePort | undefined
  private autofillPortDocument: string | undefined
  private pendingAutofillPort: MessagePort | undefined
  private pendingAutofillPortDocument: string | undefined
  private readonly autofillBootstrapDocuments = new Set<string>()
  private readonly receive = (event: MessageEvent): void => {
    // A sandboxed guest posts from the opaque origin `null`. The source check proves the frame, and
    // any other origin — including this application's own — belongs to a different, trusted frame.
    const ownOrigin = event.origin === 'null'
    if (!ownOrigin || event.source !== this.element?.contentWindow) return
    const data = event.data
    if (data?.type === 'dsh.browser.guest.chrome.shortcut') {
      if (['find', 'zoom-in', 'zoom-out', 'zoom-reset'].includes(data.shortcut)) {
        announceBrowserShortcut({ shortcut: data.shortcut, sourcePageId: this.pageId })
      }
      return
    }
    if (data?.type === 'dsh.browser.guest.child.request') {
      if (this.loadId === undefined || data.loadId !== this.loadId || !Number.isSafeInteger(data.requestId)
        || data.requestId <= this.childRequestId || typeof data.url !== 'string'
        || !['url-only', 'native-opener'].includes(data.mode)) return
      this.childRequestId = data.requestId
      const request = data as BrowserChildTabRequest
      const targetUrl = childTabTargetUrl(request, location.origin)
      if (request.mode === 'native-opener' && targetUrl !== undefined) this.events.popupRequested?.(targetUrl)
      const result = dispatchChildTab(request, location.origin, url => { this.events.childRequested?.(url) })
      if (result.status === 'unsupported' && !(request.mode === 'native-opener' && targetUrl !== undefined)) this.events.capabilityFailed?.(result.code)
      return
    }
    if (data?.type === 'dsh.browser.guest.autofill.channel') {
      // The runtime boots before the navigation handshake assigns loadId. Its server-minted
      // documentId is enough to stage the transferred port; every later autofill message is
      // still held to the chrome-verified loadId/documentId pair before it can act.
      if (this.owner !== undefined && typeof data.documentId === 'string' && data.documentId !== '' && data.token === 'sidebar-proxied') {
        const port = event.ports?.[0]
        if (port !== undefined && data.documentId !== this.documentId && data.documentId !== this.pendingAutofillPortDocument
          && this.noteAutofillBootstrapDocument(data.documentId)) {
          this.pendingAutofillPort?.close()
          this.pendingAutofillPort = port
          this.pendingAutofillPortDocument = data.documentId
          port.start()
        }
      }
      return
    }
    // Legacy window messages are intentionally not an autofill capability: any script in the
    // guest can forge or observe them. The runtime uses its transferred MessagePort instead.
    if (data?.type === 'dsh.browser.guest.autofill') return
    if (data?.type === 'dsh.browser.guest.credentials.candidate') {
      // Never label a save prompt with the guest-supplied URL: a hostile document could otherwise
      // make its credentials look like another site's. Only the proxy-verified record for the exact
      // document identity may label or key the candidate — observedUrl is guest-influenced.
      const url = this.verifiedUrl
      if (this.owner !== undefined && url !== undefined && data.loadId === this.loadId && data.documentId === this.documentId
        && typeof data.username === 'string' && typeof data.password === 'string') {
        publishCredentialCandidate({ owner: this.owner, pageId: this.pageId, url, username: data.username.trim(), password: data.password })
      }
      return
    }
    if (data?.type === 'dsh.browser.guest.reference.ack') {
      const request = this.pending.get(data.requestId)
      if (request === undefined) return
      if (data.loadId !== request.loadId || data.loadId !== this.loadId || data.documentId !== this.documentId
        || typeof data.url !== 'string' || !sameReferenceDocument(data.url, request.url)) {
        request.reject(new Error('GUEST_REFERENCE_IDENTITY_MISMATCH: source iframe acknowledgement belongs to another document'))
        return
      }
      if (data.ok === false) request.reject(new Error(typeof data.reason === 'string' ? data.reason : 'guest reference failed'))
      else if (data.ok === true && data.value !== null && typeof data.value === 'object' && !Array.isArray(data.value)) request.resolve(data.value)
      return
    }
    if (data?.type === 'dsh-browser-ref:intent') {
      void this.capture(data).catch(reportReferenceCaptureFailure)
      return
    }
    if (!data || data.type !== 'dsh.browser.guest.navigation' || typeof data.url !== 'string'
      || !/^https?:\/\//iu.test(data.url) || this.document === undefined) return
    if (this.loadId === undefined) return
    if (typeof data.documentId !== 'string' || !data.documentId || data.documentId.length > 100) {
      this.observedUrl = undefined
      for (const request of [...this.pending.values()]) request.reject(new Error('GUEST_DOCUMENT_IDENTITY_UNAVAILABLE: source iframe identity is missing'))
      this.events.guestPending?.()
      this.awaitIdentity()
      if (!this.identityRetried) { this.identityRetried = true; this.requestNavigation() }
      return
    }
    if (data.loadId !== undefined && data.loadId !== this.loadId) {
      this.awaitIdentity()
      this.requestNavigation()
      return
    }
    if (data.documentId !== this.documentId) {
      const nativeLoaded = this.documentId === undefined && this.nativeLoadId === this.loadId
      this.invalidateGuest()
      this.frameHistory.noteDocumentChange()
      this.loadId = ++this.nextLoadId
      this.documentId = data.documentId
      if (this.pendingAutofillPort !== undefined) {
        if (this.pendingAutofillPortDocument === data.documentId) {
          const port = this.pendingAutofillPort
          this.pendingAutofillPort = undefined
          this.pendingAutofillPortDocument = undefined
          this.autofillPort?.close()
          this.autofillPort = port
          this.autofillPortDocument = data.documentId
          port.addEventListener('message', message => { void this.handleAutofillPortMessage(message.data) })
        } else {
          this.pendingAutofillPort.close()
          this.pendingAutofillPort = undefined
          this.pendingAutofillPortDocument = undefined
        }
      }
      this.verifiedUrl = undefined
      this.verifyingDocumentId = undefined
      if (nativeLoaded) this.nativeLoadId = this.loadId
      this.awaitIdentity()
      this.requestNavigation()
      return
    }
    if (data.loadId !== this.loadId) {
      this.awaitIdentity()
      this.requestNavigation()
      return
    }
    clearTimeout(this.identityTimer)
    this.identityTimer = undefined
    this.identityRetried = false
    this.verifyDocument(this.documentId)
    this.frameHistory.record({
      depth: Number.isSafeInteger(data.depth) && data.depth > 0 ? data.depth : 1,
      reason: typeof data.reason === 'string' ? data.reason : undefined,
      navigationType: typeof data.navigationType === 'string' ? data.navigationType : undefined,
    })
    if (data.ready === true) this.markLoaded()
    this.observedUrl = data.url
    this.events.observed(this.document.revision, data.url)
    if (data.ready === true && this.owner !== undefined && this.host !== undefined) {
      this.unregisterPage?.()
      this.unregisterPage = registerIframePage(this.owner, this.host.id, this.pageId, data.url, this.document.target.url)
    }
    if (data.ready === true) this.events.guestReady?.(this.document.revision, this.pageId)
  }
  private readonly events: IframePresentationEvents
  private readonly owner?: string
  constructor(events: IframePresentationEvents, owner?: string) {
    this.events = events
    this.owner = owner
    if (owner !== undefined) this.sourceLifetime.signal.addEventListener('abort', registerTakeoverSummary(this.pageId, owner, async signal => {
      const result = await this.command('summary', { maxChars: 1500, legacy: false }, signal, this.observedUrl ?? '', this.loadId)
      return result as unknown as TakeoverSummary
    }), { once: true })
    if (owner !== undefined) this.unregisterReference = registerIframeReference(this.pageId, owner, url => {
      const loadId = this.loadId
      return (operation, spec, signal) => this.command(operation, spec, signal, url, loadId)
    })
    if (owner !== undefined) connectWebPanelAutomation({
      owner,
      pageId: this.pageId,
      state: () => ({
        url: this.observedUrl ?? '',
        ...this.documentId === undefined ? {} : { documentId: this.documentId },
        ...this.loadId === undefined ? {} : { loadId: this.loadId },
        ready: this.documentId !== undefined && this.loadId !== undefined && this.loadedId === this.loadId,
      }),
      run: (spec, signal) => this.command('automation', spec, signal, this.observedUrl ?? '', this.loadId),
    }, this.sourceLifetime.signal)
  }

  private command(operation: Parameters<GuestReferenceCommand>[0], spec: object, signal: AbortSignal,
    url: string, loadId: number | undefined): Promise<Record<string, unknown>> {
    signal.throwIfAborted()
    if (loadId === undefined || loadId !== this.loadId || this.documentId === undefined || this.observedUrl === undefined
      || !sameReferenceDocument(url, this.observedUrl) || this.element?.contentWindow == null) {
      return Promise.reject(new Error('source iframe document is not ready'))
    }
    const win = this.element.contentWindow
    const requestId = ++this.nextRequestId
    return new Promise((resolve, reject) => {
      const requestedTimeout = operation === 'automation' && typeof (spec as { timeoutMs?: unknown }).timeoutMs === 'number'
        ? Math.max(1000, Math.min(65_000, (spec as { timeoutMs: number }).timeoutMs + 5_000))
        : operation === 'automation' ? 35_000 : 5000
      const timeoutMs = requestedTimeout
      const timer = setTimeout(() => { finish(undefined, new Error(operation === 'automation' ? 'WEB_PANEL_AUTOMATION_TIMEOUT: source iframe did not acknowledge the command' : 'GUEST_REFERENCE_TIMEOUT: source iframe did not acknowledge the reveal')) }, timeoutMs)
      const finish = (value?: Record<string, unknown>, error?: Error): void => {
        clearTimeout(timer)
        this.pending.delete(requestId)
        signal.removeEventListener('abort', abort)
        if (error !== undefined) reject(error)
        else resolve(value!)
      }
      const abort = (): void => { finish(undefined, new Error('source reveal cancelled')) }
      this.pending.set(requestId, { loadId, url, resolve: value => { finish(value) }, reject: error => { finish(undefined, error) } })
      signal.addEventListener('abort', abort, { once: true })
      try { win.postMessage({ type: 'dsh.browser.guest.reference.request', operation, spec, url, loadId, documentId: this.documentId, requestId }, '*') }
      catch (error) { finish(undefined, error instanceof Error ? error : new Error(String(error))) }
    })
  }

  /**
   * Verify the current document identity against the proxy's own record. The lookup is keyed by
   * the server-minted document id and answered only with what was genuinely served; a missing or
   * unknown record fails closed (no credential decisions) rather than trusting the page.
   */
  private verifyDocument(documentId: string): void {
    if (this.verifyingDocumentId === documentId) return
    this.verifyingDocumentId = documentId
    this.verifiedUrl = undefined
    void fetch(`${GUEST_DOCUMENT_ROUTE}?id=${encodeURIComponent(documentId)}`).then(async response => {
      if (!response.ok) return undefined
      const body = await response.json() as { url?: unknown }
      return typeof body.url === 'string' && /^https?:\/\//iu.test(body.url) ? body.url : undefined
    }).then(url => {
      if (this.verifyingDocumentId !== documentId) return
      this.verifiedUrl = url
    }).catch(() => {
      if (this.verifyingDocumentId === documentId) this.verifyingDocumentId = undefined
    })
  }

  private noteAutofillBootstrapDocument(documentId: string): boolean {
    if (this.autofillBootstrapDocuments.has(documentId)) return false
    this.autofillBootstrapDocuments.add(documentId)
    if (this.autofillBootstrapDocuments.size > 32) {
      for (const candidate of this.autofillBootstrapDocuments) {
        if (candidate === this.autofillPortDocument || candidate === this.pendingAutofillPortDocument) continue
        this.autofillBootstrapDocuments.delete(candidate)
        break
      }
    }
    return true
  }

  private closeAutofillPort(): void {
    this.autofillPort?.close()
    this.pendingAutofillPort?.close()
    this.autofillPort = undefined
    this.autofillPortDocument = undefined
    this.pendingAutofillPort = undefined
    this.pendingAutofillPortDocument = undefined
  }

  private async handleAutofillPortMessage(value: unknown): Promise<void> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return
    const data = value as Record<string, unknown>
    if (this.owner === undefined || this.autofillPort === undefined || this.autofillPortDocument !== this.documentId
      || data.loadId !== this.loadId || data.documentId !== this.documentId || typeof data.kind !== 'string') return
    const owner = this.owner
    const pageId = this.pageId
    const url = this.verifiedUrl
    const port = this.autofillPort
    const loadId = this.loadId
    const documentId = this.documentId
    if (data.kind === 'fill') {
      const confirmed = await this.confirmFillRequest()
      if (!confirmed || this.loadId !== loadId || this.documentId !== documentId || this.autofillPort !== port) return
    }
    await handleAutofillMessage({
      owner,
      pageId,
      url,
      token: 'sidebar-proxied',
      deliver: message => {
        try { port.postMessage({ type: 'dsh.browser.guest.autofill.reply', ...message }) } catch { /* closing port */ }
      },
    }, data)
  }

  /** Chrome-owned confirmation for plaintext fills requested by a proxied guest. */
  private confirmFillRequest(): Promise<boolean> {
    this.settleFillConfirmation(false)
    const host = this.host
    if (host === undefined) return Promise.resolve(false)
    return new Promise(resolve => {
      const element = document.createElement('div')
      element.setAttribute('data-dsh-autofill-confirmation', '')
      element.style.cssText = 'position:absolute;z-index:40;top:12px;left:50%;transform:translateX(-50%);max-width:min(92%,420px);padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1f2328);border:1px solid var(--dsw-alias-line-color-gray,rgba(31,35,40,.18));box-shadow:0 8px 24px rgba(31,35,40,.22);font:13px/1.4 system-ui,sans-serif;display:flex;gap:10px;align-items:center'
      const label = document.createElement('span')
      label.textContent = 'Fill the saved password into this page?'
      label.style.cssText = 'flex:1;min-width:0'
      const confirm = document.createElement('button')
      confirm.type = 'button'
      confirm.textContent = 'Fill password'
      confirm.style.cssText = 'flex:none;font:inherit;padding:4px 8px'
      const cancel = document.createElement('button')
      cancel.type = 'button'
      cancel.textContent = 'Cancel'
      cancel.style.cssText = 'flex:none;font:inherit;padding:4px 8px'
      element.append(label, confirm, cancel)
      const finish = (confirmed: boolean): void => {
        if (this.fillConfirmation?.element !== element) return
        this.settleFillConfirmation(confirmed)
      }
      const timer = setTimeout(() => finish(false), 30_000)
      this.fillConfirmation = { element, timer, settle: resolve }
      confirm.addEventListener('click', () => finish(true))
      cancel.addEventListener('click', () => finish(false))
      host.append(element)
    })
  }

  private settleFillConfirmation(confirmed: boolean): void {
    const current = this.fillConfirmation
    if (current === undefined) return
    this.fillConfirmation = undefined
    clearTimeout(current.timer)
    current.element.remove()
    current.settle(confirmed)
  }

  private invalidateGuest(): void {
    this.settleFillConfirmation(false)
    this.unregisterPage?.()
    this.unregisterPage = undefined
    clearTimeout(this.identityTimer)
    this.identityTimer = undefined
    this.identityRetried = false
    this.childRequestId = 0
    this.loadId = undefined
    this.documentId = undefined
    this.loadedId = undefined
    this.nativeLoadId = undefined
    this.observedUrl = undefined
    this.verifiedUrl = undefined
    this.verifyingDocumentId = undefined
    for (const request of this.pending.values()) request.reject(new Error('source iframe document changed'))
    this.events.guestPending?.()
  }

  private async capture(data: object): Promise<void> {
    if (this.owner !== undefined) {
      this.sourceConnection ??= connectWebReferenceSource(this.owner, this.pageId, () => this.observedUrl ?? this.document?.target.url ?? '', this.sourceLifetime.signal)
      try { await this.sourceConnection }
      catch (error) { this.sourceConnection = undefined; throw error }
      if (this.sourceLifetime.signal.aborted) throw new Error('source iframe was disposed')
    }
    const frozen = (data as { readonly capture?: Record<string, unknown> }).capture
    const intent = frozen !== null && typeof frozen === 'object' && !Array.isArray(frozen)
      ? { ...data, capture: { ...frozen, url: capturedSourceUrl(frozen.url),
        ...typeof frozen.frameUrl === 'string' ? { frameUrl: capturedSourceUrl(frozen.frameUrl) } : {} } }
      : data
    await this.events.reference?.({ ...intent, ...this.owner === undefined ? {} : { sourcePageId: this.pageId } })
  }

  /** Request history movement in the guest without reading its cross-origin window. */
  historyStep(delta: number): boolean {
    if (!this.frameHistory.canStep(delta)) return false
    const win = this.element?.contentWindow
    if (win === undefined || win === null) return false
    try {
      win.postMessage({ type: 'dsh.browser.guest.history', delta: delta < 0 ? -1 : 1 }, '*')
    } catch {
      return false
    }
    return this.frameHistory.step(delta)
  }

  /** Entries this guest iframe itself added, counting the current one; the joint session history is excluded. */
  historyDepth(): number {
    return this.frameHistory.depth()
  }

  /** Whether the guest iframe has a forward entry of its own. */
  canGoForward(): boolean {
    return this.frameHistory.canGoForward()
  }

  /** Apply browser-like zoom by changing the guest viewport inverse-proportionally and scaling its paint. */
  setZoomFactor(factor: number): void {
    const element = this.element
    if (element === undefined) return
    const zoom = clampZoom(factor)
    if (Math.abs(zoom - 1) < 0.001) {
      element.style.width = ''
      element.style.height = ''
      element.style.transform = ''
      element.style.transformOrigin = ''
      return
    }
    element.style.width = `${100 / zoom}%`
    element.style.height = `${100 / zoom}%`
    element.style.transformOrigin = '0 0'
    element.style.transform = `scale(${zoom})`
  }

  /** Ask the guest runtime to stop its current document load. */
  stopLoad(): void {
    try { this.element?.contentWindow?.postMessage({ type: 'dsh.browser.guest.stop' }, '*') } catch { /* An unloading document is already stopped. */ }
  }

  /** Find text inside the proxied guest document through its authenticated runtime channel. */
  async findInPage(query: string, direction: 'forward' | 'backward', signal?: AbortSignal, restart = false): Promise<{ matches: number; active: number }> {
    const url = this.observedUrl ?? this.document?.target.url ?? ''
    const value = await this.command('find', { query, direction, restart }, signal ?? new AbortController().signal, url, this.loadId)
    return { matches: typeof value.matches === 'number' ? value.matches : 0, active: typeof value.active === 'number' ? value.active : 0 }
  }

  /** Clear the guest's current find selection and highlights. */
  stopFind(signal?: AbortSignal): void {
    const url = this.observedUrl ?? this.document?.target.url ?? ''
    void this.command('stopFind', {}, signal ?? new AbortController().signal, url, this.loadId).catch(() => {})
  }

  /** @param viewportId - mounted placeholder. @returns removes only the iframe presentation. */
  mount(viewportId: string): () => void {
    const host = document.getElementById(viewportId)
    if (host === null) throw new Error('iframe presentation: viewport is not mounted')
    this.element?.remove()
    this.closeAutofillPort()
    this.invalidateGuest()
    this.element = undefined
    this.host = host
    this.dragSuppression.start()
    window.addEventListener('message', this.receive)
    if (this.rendered) this.events.remounted()
    else this.render()
    return () => {
      if (this.host !== host) return
      this.dragSuppression.stop()
      window.removeEventListener('message', this.receive)
      this.closeAutofillPort()
      this.invalidateGuest()
      this.element?.remove()
      this.element = undefined
      this.dragSuppression.setFrame(undefined)
      this.host = undefined
    }
  }

  /**
   * Retain the prepared document and render it when a container is mounted.
   * @param value - prepared document and event generation.
   */
  show(value: IframeDocument): void {
    this.document = value
    this.render()
  }

  /** Remove the owned DOM and retained presentation data. */
  dispose(): void {
    if (this.owner !== undefined) discardCredentialCandidates(this.owner, this.pageId)
    this.sourceLifetime.abort()
    this.dragSuppression.stop()
    window.removeEventListener('message', this.receive)
    this.closeAutofillPort()
    this.invalidateGuest()
    this.unregisterReference?.()
    this.element?.remove()
    this.element = undefined
    this.dragSuppression.setFrame(undefined)
    this.host = undefined
    this.document = undefined
  }

  private requestNavigation(): void {
    try {
      this.element?.contentWindow?.postMessage({ type: 'dsh.browser.guest.navigation.request', loadId: this.loadId, documentId: this.documentId }, '*')
    } catch {
      // Native load completion does not depend on a scriptable guest.
    }
  }

  private awaitIdentity(): void {
    // Native iframe load is authoritative for the visible document. Identity is an optional
    // enhancement for HTML guests, so do not keep a timer that can outlive a PDF/native load.
    clearTimeout(this.identityTimer)
    this.identityTimer = undefined
  }

  private markLoaded(): void {
    if (this.document === undefined || this.loadedId === this.loadId) return
    this.loadedId = this.loadId
    this.events.loaded(this.document.revision)
  }

  private render(): void {
    const current = this.document
    const host = this.host
    if (current === undefined || host === undefined) return
    this.closeAutofillPort()
    this.invalidateGuest()
    this.element?.remove()
    const element = document.createElement('iframe')
    element.className = css.frame as string
    element.src = guestProxyUrl(current.target.url, this.pageId)
    element.title = current.target.title
    element.referrerPolicy = 'no-referrer'
    element.dataset.sidebarBrowserFrame = 'iframe'
    element.setAttribute('sandbox', current.sandboxed ? WEB_BROWSER_SANDBOX : RELAXED_BROWSER_SANDBOX)
    element.addEventListener('load', () => {
      if (this.element !== element) return
      if (this.nativeLoadId === this.loadId) {
        this.invalidateGuest()
        this.loadId = ++this.nextLoadId
      }
      this.observedUrl = undefined
      this.events.guestPending?.()
      this.markLoaded()
      this.nativeLoadId = this.loadId
      this.awaitIdentity()
      this.requestNavigation()
    })
    element.addEventListener('error', () => {
      if (this.element === element) { this.invalidateGuest(); this.events.failed(current.revision) }
    })
    this.frameHistory.reset(history.length)
    this.loadId = ++this.nextLoadId
    this.element = element
    this.rendered = true
    host.append(element)
    this.dragSuppression.setFrame(element)
    const zoom = originDisplayPreference(current.target.url).zoom
    if (zoom !== 1) this.setZoomFactor(zoom)
  }
}
