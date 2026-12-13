/**
 * Electron event wiring for the built-in host's stability recovery.
 *
 * The module is dependency-injected rather than importing Electron directly:
 * the host supplies the real `dialog` and `shell` implementations, while unit
 * tests can drive the exact same object with fakes.
 */
import {
  certificateTrustKey,
  externalProtocolKind,
  externalProtocolScheme,
  isCertificateFailure,
  isPrivateIntranetUrl,
  isStabilityPageUrl,
  routePopupOpen,
  stabilityActionFromUrl,
  stabilityPageDataUrl,
  type PopupOpenDetails,
} from './host-stability.ts'

type Listener = (...args: unknown[]) => void

export interface StabilityEvent {
  preventDefault(): void
}

export interface StabilityWebContents {
  readonly id: number
  getURL(): string
  loadURL(url: string): Promise<void>
  close(options?: { waitForBeforeUnload?: boolean }): void
  isDestroyed(): boolean
  executeJavaScript(code: string): Promise<unknown>
  forcefullyCrashRenderer?(): void
  setWindowOpenHandler(handler: (details: PopupOpenDetails) => unknown): void
  on(event: string, listener: Listener): unknown
}

export interface StabilityBrowserWindow {
  readonly webContents: StabilityWebContents
  close(): void
  on(event: 'closed', listener: () => void): unknown
}

export interface StabilityHostWindow {
  readonly windowId: string
  readonly window: StabilityBrowserWindow
  readonly views: ReadonlyMap<string, { readonly webContentsView: { readonly webContents: StabilityWebContents } }>
}

export interface StabilityDialog {
  showMessageBoxSync(parentWindow: unknown, options: Record<string, unknown>): number
  showMessageBox(parentWindow: unknown, options: Record<string, unknown>): Promise<{ response: number }>
}

export interface StabilityShell {
  openExternal(url: string): Promise<void>
}

export interface StabilityContext {
  readonly contents: StabilityWebContents
  readonly parentWindow: StabilityBrowserWindow
  readonly windowId: string
  readonly sharedWindow: boolean
}

interface RuntimeDeps {
  readonly dialog: StabilityDialog
  readonly shell: StabilityShell
  readonly sendUserAction: (action: Record<string, unknown>) => void
  readonly interactiveTabClosed?: (windowId: string, viewId: string, url: string) => void
  readonly log?: (line: string) => void
}

interface ContentsState {
  readonly attached: boolean
  readonly targetUrl?: string
  readonly canProceed: boolean
  readonly unresponsiveAt?: number
  readonly recoveryLoadPending?: boolean
}

interface PendingClose {
  readonly windowId: string
  readonly viewId: string
  readonly url: string
  cancelled: boolean
}

export type WindowOpenResult =
  | { readonly action: 'deny' }
  | {
      readonly action: 'allow'
      readonly outlivesOpener: false
      readonly overrideBrowserWindowOptions: Record<string, unknown>
    }

/**
 * A best-effort, non-destructive probe for beforeunload handlers. Browser-
 * initiated close does not expose "would this page block?" separately from
 * actually destroying the page, so window-close handling needs this signal
 * before it can ask once for the whole window.
 */
export const BEFOREUNLOAD_PROBE = `(() => {
  let requested = false
  const proto = Event.prototype
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'returnValue')
  // Legacy handlers write a string to returnValue. On a synthetic Event that
  // string does not cancel the event by itself, so observe the setter and
  // restore the prototype before the page continues.
  if (descriptor && descriptor.set && descriptor.get) {
    Object.defineProperty(proto, 'returnValue', {
      configurable: true,
      get: descriptor.get,
      set(value) { requested = true; descriptor.set.call(this, value) },
    })
  }
  try {
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    return requested || event.defaultPrevented
  } finally {
    if (descriptor) Object.defineProperty(proto, 'returnValue', descriptor)
  }
})()`

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function numberValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

/** Owns per-contents recovery state and the privileged actions behind its links. */
export class ElectronStabilityRuntime {
  private readonly deps: RuntimeDeps
  private readonly states = new Map<number, ContentsState>()
  private readonly contexts = new Map<number, StabilityContext>()
  private readonly trustedCertificates = new Set<string>()
  private readonly protocolDecisions = new Map<string, boolean>()
  private readonly pendingProtocolPrompts = new Set<string>()
  private readonly interactiveCloses = new Map<number, PendingClose>()
  private readonly popupsByOpener = new Map<number, Set<StabilityBrowserWindow>>()
  private readonly approvedWindowCloses = new Set<string>()
  private readonly windowCloseInProgress = new Set<string>()

  constructor(deps: RuntimeDeps) {
    this.deps = deps
  }

  private log(line: string): void {
    this.deps.log?.(line)
  }

  private state(id: number): ContentsState {
    return this.states.get(id) ?? { attached: false, canProceed: false }
  }

  private writeState(id: number, patch: Partial<ContentsState>): void {
    this.states.set(id, { ...this.state(id), ...patch })
  }

  /** Attach every recovery listener once. Works for both tab views and allowed popup windows. */
  attach(contents: StabilityWebContents, context: StabilityContext): void {
    if (this.state(contents.id).attached) return
    this.writeState(contents.id, { attached: true })
    this.contexts.set(contents.id, context)
    contents.on('did-fail-load', (_event, ...args) => {
      this.didFailLoad(contents, numberValue(args[0]), text(args[1]), text(args[2]), booleanValue(args[3], true))
    })
    contents.on('did-start-loading', () => this.didStartLoading(contents))
    contents.on('did-navigate', (_event, ...args) => {
      this.didCommitNavigation(contents, text(args[0]))
    })
    contents.on('did-navigate-in-page', (_event, ...args) => {
      this.didNavigateInPage(contents, text(args[0]), booleanValue(args[1], true))
    })
    contents.on('render-process-gone', (_event, details) => {
      const reason = typeof details === 'object' && details !== null && 'reason' in details
        ? text((details as { reason?: unknown }).reason)
        : ''
      this.renderProcessGone(contents, reason)
    })
    contents.on('unresponsive', () => this.unresponsive(contents))
    contents.on('will-prevent-unload', event => this.willPreventUnload(contents, event as StabilityEvent))
    contents.on('destroyed', () => this.destroyed(contents))
    contents.on('will-navigate', (event, ...args) => this.willNavigate(contents, event, args))
    contents.on('did-create-window', createdWindow => {
      this.attachCreatedPopup(createdWindow as StabilityBrowserWindow, contents, context)
    })
  }

  /** Implement one view's window-open policy. */
  handleWindowOpen(details: PopupOpenDetails, context: StabilityContext): WindowOpenResult {
    const route = routePopupOpen(details)
    if (route.kind === 'external') {
      this.openExternalWithPrompt(details.url, context.parentWindow)
      return { action: 'deny' }
    }
    if (route.kind === 'popup') {
      return {
        action: 'allow',
        outlivesOpener: false,
        overrideBrowserWindowOptions: {
          width: route.width,
          height: route.height,
          minWidth: 320,
          minHeight: 240,
          maxWidth: 1400,
          maxHeight: 1000,
          autoHideMenuBar: true,
          parent: context.parentWindow,
        },
      }
    }
    if (route.kind === 'tab') {
      if (context.sharedWindow) {
        void context.contents.loadURL(details.url).catch(error => {
          this.log(`popup fallback navigation failed: ${String(error)}`)
        })
      } else {
        this.deps.sendUserAction({ type: 'newTab', windowId: context.windowId, url: details.url })
      }
    }
    return { action: 'deny' }
  }

  /** Trust only origins the user explicitly approved from the intranet warning page. */
  handleCertificateError(
    event: StabilityEvent,
    contents: StabilityWebContents,
    url: string,
    error: string,
    callback: (trusted: boolean) => void,
    isMainFrame: boolean,
  ): void {
    const key = certificateTrustKey(url)
    if (isMainFrame && key !== undefined && this.trustedCertificates.has(key)) {
      event.preventDefault()
      callback(true)
      return
    }
    callback(false)
    // The certificate event is the first point that knows why Chromium is
    // about to strand the page. Show the intranet recovery screen directly;
    // did-fail-load may repeat the same render, which is idempotent.
    if (isMainFrame) {
      const canProceed = isPrivateIntranetUrl(url)
      queueMicrotask(() => {
        if (!contents.isDestroyed()) {
          this.showRecoveryPage(contents, {
            kind: canProceed ? 'certificate-warning' : 'load-error',
            targetUrl: url,
            detail: error,
            canProceed,
          })
        }
      })
    }
  }

  /**
   * Close a tab the human clicked in the strip. The contents itself waits for
   * beforeunload; only its actual destruction is forwarded into the provider's
   * tab model, so choosing Stay leaves every piece of state intact.
   */
  closeInteractively(contents: StabilityWebContents, windowId: string, viewId: string): boolean {
    if (contents.isDestroyed()) return false
    this.interactiveCloses.set(contents.id, { windowId, viewId, url: contents.getURL(), cancelled: false })
    try {
      contents.close({ waitForBeforeUnload: true })
    } catch (error) {
      this.interactiveCloses.delete(contents.id)
      this.log(`interactive tab close failed: ${String(error)}`)
      return false
    }
    const pending = this.interactiveCloses.get(contents.id)
    if (pending?.cancelled === true) this.interactiveCloses.delete(contents.id)
    return true
  }

  /**
   * Intercept a BrowserWindow close before Chromium destroys its child views.
   * A clean window closes immediately. If any page reports a beforeunload
   * block, ask once for the window; only Leave re-enters close with approval.
   */
  handleWindowClose(hostWindow: StabilityHostWindow, event: StabilityEvent): boolean {
    if (this.approvedWindowCloses.has(hostWindow.windowId)) return false
    event.preventDefault()
    if (!this.windowCloseInProgress.has(hostWindow.windowId)) {
      this.windowCloseInProgress.add(hostWindow.windowId)
      void this.confirmWindowClose(hostWindow).finally(() => {
        this.windowCloseInProgress.delete(hostWindow.windowId)
      })
    }
    return true
  }

  private async confirmWindowClose(hostWindow: StabilityHostWindow): Promise<void> {
    const contentsToProbe = new Set<StabilityWebContents>()
    for (const view of hostWindow.views.values()) contentsToProbe.add(view.webContentsView.webContents)
    for (const popups of this.popupsByOpener.values()) {
      for (const popup of popups) {
        if (popup.webContents !== hostWindow.window.webContents) {
          const popupContext = this.contexts.get(popup.webContents.id)
          if (popupContext?.windowId === hostWindow.windowId) contentsToProbe.add(popup.webContents)
        }
      }
    }
    const probes = [...contentsToProbe]
      .filter(contents => !contents.isDestroyed())
      .map(contents => this.probeBeforeUnload(contents))
    const dirty = (await Promise.all(probes)).some(result => result)
    if (dirty) {
      let response = 1
      try {
        const choice = await this.deps.dialog.showMessageBox(hostWindow.window, {
          type: 'question',
          buttons: ['Leave', 'Stay'],
          title: 'Leave site?',
          message: 'Leave site?',
          detail: 'Changes you made may not be saved.',
          defaultId: 1,
          cancelId: 1,
          noLink: true,
        })
        response = choice.response
      } catch (error) {
        this.log(`window close confirmation failed: ${String(error)}`)
      }
      if (response !== 0) return
    }
    this.approvedWindowCloses.add(hostWindow.windowId)
    hostWindow.window.on('closed', () => {
      this.approvedWindowCloses.delete(hostWindow.windowId)
    })
    try { hostWindow.window.close() } catch { /* already closing */ }
  }

  private async probeBeforeUnload(contents: StabilityWebContents): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        contents.executeJavaScript(BEFOREUNLOAD_PROBE),
        new Promise(resolve => { timer = setTimeout(() => resolve(false), 700) }),
      ])
      return result === true
    } catch {
      return false
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private didFailLoad(
    contents: StabilityWebContents,
    errorCode: number,
    errorDescription: string,
    validatedURL: string,
    isMainFrame: boolean,
  ): void {
    if (!isMainFrame || errorCode === -3 || isStabilityPageUrl(validatedURL)) return
    const certificate = isCertificateFailure(errorDescription)
    const canProceed = certificate && isPrivateIntranetUrl(validatedURL)
    this.showRecoveryPage(contents, {
      kind: canProceed ? 'certificate-warning' : 'load-error',
      targetUrl: validatedURL,
      detail: errorDescription,
      canProceed,
    })
  }

  private didCommitNavigation(contents: StabilityWebContents, url: string): void {
    if (url === '' || isStabilityPageUrl(url)) return
    this.writeState(contents.id, { targetUrl: url, canProceed: false })
  }

  private didStartLoading(contents: StabilityWebContents): void {
    const current = this.currentUrl(contents)
    if (!isStabilityPageUrl(current)) return
    const state = this.state(contents.id)
    if (state.recoveryLoadPending === true) {
      this.writeState(contents.id, { recoveryLoadPending: false })
      return
    }
    const targetUrl = state.targetUrl
    if (targetUrl === undefined) return
    void contents.loadURL(targetUrl).catch(error => {
      this.log(`stability reload navigation failed: ${String(error)}`)
    })
  }

  private didNavigateInPage(contents: StabilityWebContents, url: string, isMainFrame: boolean): void {
    if (!isMainFrame) return
    const action = stabilityActionFromUrl(url)
    if (action === undefined) {
      this.didCommitNavigation(contents, url)
      return
    }
    const pageTarget = this.recoveryPageTarget(url)
    const state = this.state(contents.id)
    const targetUrl = pageTarget ?? state.targetUrl
    const canProceed = pageTarget !== undefined
      ? state.canProceed && state.targetUrl === pageTarget && url.includes('dsh-stability-proceed')
      : state.canProceed
    if (action === 'proceed') {
      if (!canProceed || targetUrl === undefined) return
      const key = certificateTrustKey(targetUrl)
      if (key === undefined) return
      this.trustedCertificates.add(key)
    }
    if (targetUrl === undefined) return
    void contents.loadURL(targetUrl).catch(error => {
      this.log(`stability recovery navigation failed: ${String(error)}`)
    })
  }

  private recoveryPageTarget(url: string): string | undefined {
    if (!isStabilityPageUrl(url)) return undefined
    try {
      const html = decodeURIComponent(url.slice('data:text/html;charset=utf-8,'.length))
      const match = html.match(/<body data-dsh-target="([^"]+)"/u)
      return match?.[1] === undefined ? undefined : decodeURIComponent(match[1])
    } catch {
      return undefined
    }
  }

  private renderProcessGone(contents: StabilityWebContents, reason: string): void {
    const current = this.currentUrl(contents)
    const existing = this.state(contents.id)
    const targetUrl = isStabilityPageUrl(current)
      ? existing.targetUrl ?? 'about:blank'
      : current === '' ? 'about:blank' : current
    this.showRecoveryPage(contents, {
      kind: 'crash',
      targetUrl,
      detail: reason === '' ? 'The renderer process is gone.' : `Renderer process ended: ${reason}.`,
      canProceed: false,
    })
  }

  private unresponsive(contents: StabilityWebContents): void {
    const now = Date.now()
    const last = this.state(contents.id).unresponsiveAt ?? 0
    if (now - last < 2000) return
    this.writeState(contents.id, { unresponsiveAt: now })
    // A hung renderer cannot paint an inline recovery page. Crashing it is the
    // only reliable way to replace the dead surface; render-process-gone then
    // loads the controlled reload page instead of leaving the window frozen.
    try {
      contents.forcefullyCrashRenderer?.()
      if (contents.forcefullyCrashRenderer !== undefined) return
    } catch {
      // Fall through to a direct recovery navigation below.
    }
    this.renderProcessGone(contents, 'unresponsive')
  }

  private willPreventUnload(contents: StabilityWebContents, event: StabilityEvent): void {
    const context = this.contexts.get(contents.id)
    if (context !== undefined && this.approvedWindowCloses.has(context.windowId)) {
      event.preventDefault()
      return
    }
    let choice = 1
    try {
      choice = this.deps.dialog.showMessageBoxSync(context?.parentWindow, {
        type: 'question',
        buttons: ['Leave', 'Stay'],
        title: 'Leave site?',
        message: 'Leave site?',
        detail: 'Changes you made may not be saved.',
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      })
    } catch (error) {
      this.log(`beforeunload confirmation failed: ${String(error)}`)
    }
    if (choice === 0) {
      event.preventDefault()
      return
    }
    const pending = this.interactiveCloses.get(contents.id)
    if (pending !== undefined) pending.cancelled = true
  }

  private destroyed(contents: StabilityWebContents): void {
    const pending = this.interactiveCloses.get(contents.id)
    if (pending !== undefined) {
      this.interactiveCloses.delete(contents.id)
      this.deps.interactiveTabClosed?.(pending.windowId, pending.viewId, pending.url)
      this.deps.sendUserAction({ type: 'closeTab', windowId: pending.windowId, viewId: pending.viewId })
    }
    const popups = this.popupsByOpener.get(contents.id)
    if (popups !== undefined) {
      this.popupsByOpener.delete(contents.id)
      for (const popup of popups) {
        try { popup.close() } catch { /* already closed */ }
      }
    }
    this.states.delete(contents.id)
    this.contexts.delete(contents.id)
  }

  private willNavigate(contents: StabilityWebContents, event: unknown, args: readonly unknown[]): void {
    const eventRecord = typeof event === 'object' && event !== null ? event as Record<string, unknown> : {}
    const url = text(eventRecord.url) || text(args[0])
    if (url === '') return
    const kind = externalProtocolKind(url)
    if (kind === 'internal' || kind === 'invalid') return
    if (typeof eventRecord.preventDefault === 'function') {
      ;(eventRecord.preventDefault as () => void).call(event)
    }
    if (kind === 'external') {
      const context = this.contexts.get(contents.id)
      this.openExternalWithPrompt(url, context?.parentWindow)
    }
  }


  private openExternalWithPrompt(url: string, parentWindow: StabilityBrowserWindow | undefined): void {
    if (externalProtocolKind(url) !== 'external') return
    const scheme = externalProtocolScheme(url)
    if (scheme === undefined) return
    const decision = this.protocolDecisions.get(scheme)
    if (decision === false) return
    if (decision === true) {
      this.openExternal(url)
      return
    }
    if (this.pendingProtocolPrompts.has(scheme)) return
    this.pendingProtocolPrompts.add(scheme)
    void this.deps.dialog.showMessageBox(parentWindow, {
      type: 'question',
      buttons: ['Open', 'Cancel'],
      title: 'Open external app?',
      message: `Open external app for "${scheme}:"?`,
      detail: url,
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    }).then(choice => {
      const allow = choice.response === 0
      this.protocolDecisions.set(scheme, allow)
      if (allow) this.openExternal(url)
    }).catch(error => {
      this.log(`external protocol prompt failed: ${String(error)}`)
    }).finally(() => {
      this.pendingProtocolPrompts.delete(scheme)
    })
  }

  private openExternal(url: string): void {
    void this.deps.shell.openExternal(url).catch(error => {
      this.log(`external protocol open failed: ${String(error)}`)
    })
  }

  private currentUrl(contents: StabilityWebContents): string {
    try { return contents.getURL() } catch { return '' }
  }

  private showRecoveryPage(
    contents: StabilityWebContents,
    options: {
      readonly kind: 'load-error' | 'certificate-warning' | 'crash'
      readonly targetUrl: string
      readonly detail: string
      readonly canProceed: boolean
    },
  ): void {
    this.writeState(contents.id, {
      targetUrl: options.targetUrl,
      canProceed: options.canProceed,
      recoveryLoadPending: true,
    })
    void contents.loadURL(stabilityPageDataUrl(options)).catch(error => {
      this.log(`stability page failed: ${String(error)}`)
    })
  }

  private attachCreatedPopup(
    createdWindow: StabilityBrowserWindow,
    opener: StabilityWebContents,
    context: StabilityContext,
  ): void {
    const contents = createdWindow.webContents
    const childContext: StabilityContext = {
      contents,
      parentWindow: createdWindow,
      windowId: context.windowId,
      sharedWindow: context.sharedWindow,
    }
    contents.setWindowOpenHandler(details => this.handleWindowOpen(details, childContext))
    this.attach(contents, childContext)
    let popups = this.popupsByOpener.get(opener.id)
    if (popups === undefined) {
      popups = new Set()
      this.popupsByOpener.set(opener.id, popups)
    }
    popups.add(createdWindow)
    createdWindow.on('closed', () => {
      popups.delete(createdWindow)
      this.states.delete(contents.id)
      this.contexts.delete(contents.id)
    })
  }
}
