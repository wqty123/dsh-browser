import { EXTENSION_READY_TIMEOUT_MS } from '../../assets/browser-policy.mjs'
import { ExtensionBrowserViewHost } from './extension-browser.ts'
import type { NativeBrowserClient } from '../../native-host/client.mjs'
import type { ElectronBrowserViewHost, ElectronViewHandle, PresentOptions, QuietRevealOptions } from './provider.ts'
import { readTabHandle, sessionWireId, type BrowserTabWireId } from '../browser/handles.ts'
import { BrowserError, type BrowserSessionId } from '../browser/types.ts'

/** User-facing failure when the personal browser's extension is not connected. */
function personalExtensionUnavailableMessage(browser: 'edge' | 'chrome', state: string): string {
  const product = browser === 'edge' ? 'Microsoft Edge' : 'Google Chrome'
  const reason = state === 'disabled'
    ? 'the DSH Browser Bridge extension is disabled'
    : state === 'not-paired'
      ? 'the DSH Browser Bridge extension is not paired'
      : 'the DSH Browser Bridge extension is not connected'
  return `dsh-builtin-browser: ${product} personal-profile mode is selected, but ${reason}. `
    + `Enable the extension in ${product}, or switch Browser mode to "Use a separate DSH browser profile". `
    + 'No separate DSH browser profile was started.'
}

export async function extensionReady(connect: () => Promise<void>, milliseconds = EXTENSION_READY_TIMEOUT_MS): Promise<boolean> {
  const deadline = Date.now() + milliseconds
  let timer: ReturnType<typeof setTimeout> | undefined
  const attempt = async () => {
    do {
      try { await connect(); return true } catch {}
      await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(0, deadline - Date.now()))))
    } while (Date.now() < deadline)
    return false
  }
  try { return await Promise.race([attempt(), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), milliseconds) })]) }
  finally { clearTimeout(timer) }
}

export class PreferredBrowserViewHost implements ElectronBrowserViewHost {
  private readonly routes = new Map<BrowserSessionId, 'ready' | Promise<ElectronBrowserViewHost>>()
  private readonly mapped = new Map<string, { handle: ElectronViewHandle; real?: Promise<{ host: ElectronBrowserViewHost; handle: ElectronViewHandle }>; ready?: { host: ElectronBrowserViewHost; handle: ElectronViewHandle }; dead: boolean }>()
  private released = false
  private readonly extension: ExtensionBrowserViewHost
  readonly browser: 'edge' | 'chrome'
  private readonly bound = EXTENSION_READY_TIMEOUT_MS
  constructor(browser: 'edge' | 'chrome', client?: NativeBrowserClient, bound = EXTENSION_READY_TIMEOUT_MS) {
    this.browser = browser
    this.bound = bound
    this.extension = new ExtensionBrowserViewHost(browser, client)
  }

  get disposed(): boolean { return this.released }
  connectionStatus() { return this.extension.connectionStatus() }
  async refreshStatus() { await this.extension.refreshStatus() }
  async prepare(scope?: BrowserSessionId) { if (scope) await this.route(scope) }
  referenceOverlayOwnerFor(_scope: BrowserSessionId) { return this.extension.referenceOverlayOwner }
  connectedView(id: string) { return this.extension.connectedView(id) }

  viewMaterialized(handle: ElectronViewHandle): boolean {
    const view = this.mapped.get(handle.id)
    if (view === undefined || view.dead || view.ready === undefined) return false
    return view.ready.host.viewMaterialized?.(view.ready.handle) ?? true
  }

  showView(handle: ElectronViewHandle, label?: string, options?: PresentOptions): void {
    const view = this.mapped.get(handle.id)
    if (view?.real === undefined) return
    void view.real.then(real => {
      if (!view.dead && !this.released) real.host.showView?.(real.handle, label, options)
    }).catch(() => {})
  }

  async presentView(handle: ElectronViewHandle, label?: string, options?: PresentOptions): Promise<void> {
    const view = this.mapped.get(handle.id)
    if (view?.real === undefined) throw new Error('browser view is not materialized')
    const real = await view.real
    if (view.dead || this.released) throw new Error('browser view was released')
    await real.host.presentView?.(real.handle, label, options)
  }

  async revealQuietWindow(handle: ElectronViewHandle, options?: QuietRevealOptions): Promise<boolean> {
    const real = await this.mapped.get(handle.id)?.real?.catch(() => undefined)
    return await real?.host.revealQuietWindow?.(real.handle, options) === true
  }

  private route(scope: BrowserSessionId): Promise<ElectronBrowserViewHost> {
    if (this.released) return Promise.reject(new Error('browser carrier was released'))
    const existing = this.routes.get(scope)
    if (existing === 'ready') {
      if (this.extension.connectionStatus().connected) return Promise.resolve(this.extension)
    } else if (existing) return existing

    // Share one bounded connection attempt per session. Only a successful connection sticks.
    const route = extensionReady(() => this.extension.prepare(), this.bound).then(ready => {
      if (this.released) throw new Error('browser carrier was released')
      if (!ready) {
        const state = this.extension.connectionStatus().state
        throw new BrowserError(personalExtensionUnavailableMessage(this.browser, state), 'BROWSER_PROVIDER_CONFIGURED_UNAVAILABLE')
      }
      this.routes.set(scope, 'ready')
      return this.extension
    })
    this.routes.set(scope, route)
    route.catch(() => { if (this.routes.get(scope) === route) this.routes.delete(scope) })
    return route
  }

  createView(id: BrowserTabWireId): ElectronViewHandle {
    if (this.mapped.has(id)) throw new Error('browser view already exists')
    const view: { handle: ElectronViewHandle; real?: Promise<{ host: ElectronBrowserViewHost; handle: ElectronViewHandle }>; ready?: { host: ElectronBrowserViewHost; handle: ElectronViewHandle }; dead: boolean } = {
      dead: false,
      handle: {
        id,
        supportsCdpJpeg: true,
        sendCommand: async (method, params, options) => (await realHandle()).sendCommand(method, params, options),
        getNetworkHistory: async options => {
          const handle = await realHandle()
          if (handle.getNetworkHistory === undefined) throw new Error('the selected carrier does not expose a CDP Network event stream')
          return await handle.getNetworkHistory(options)
        },
        download: async (url, savePath, options) => {
          const handle = await realHandle()
          if (typeof handle.download !== 'function') throw new BrowserError('browser: the selected carrier does not provide file downloads', 'BROWSER_DOWNLOAD_UNSUPPORTED')
          return await handle.download(url, savePath, options)
        },
      },
    }
    const realHandle = async (): Promise<ElectronViewHandle> => {
      if (view.dead || this.released) throw new Error('browser view was released')
      if (view.real === undefined) {
        const pending = this.route(sessionWireId(readTabHandle(id))).then(host => {
          if (view.dead || this.released) throw new Error('browser view was released')
          const real = { host, handle: host.createView(id) }
          view.ready = real
          return real
        })
        view.real = pending
        // A later explicit operation can retry this same placeholder after setup.
        pending.catch(() => { if (view.real === pending) view.real = undefined })
      }
      return (await view.real).handle
    }
    this.mapped.set(id, view)
    return view.handle
  }

  destroyView(handle: ElectronViewHandle) {
    const view = this.mapped.get(handle.id)
    if (!view) return
    view.dead = true; this.mapped.delete(handle.id)
    void view.real?.then(real => real.host.destroyView(real.handle)).catch(() => {})
  }
  async listPages(scope: BrowserSessionId, options: { requireRunning?: boolean } = {}) {
    if (options.requireRunning && (this.routes.get(scope) !== 'ready' || !this.connectionStatus().connected)) return []
    return (await this.route(scope)).listPages?.(scope, options) ?? []
  }
  async adoptPage(id: BrowserTabWireId, scope = sessionWireId(readTabHandle(id))) {
    const host = await this.route(scope)
    if (!host.adoptPage) throw new Error('carrier does not support page adoption')
    const handle = await host.adoptPage(id, scope)
    this.mapped.set(id, { handle, real: Promise.resolve({ host, handle }), ready: { host, handle }, dead: false })
    return handle
  }
  async closePage(id: BrowserTabWireId, scope = sessionWireId(readTabHandle(id))) {
    const host = await this.route(scope)
    if (!host.closePage) throw new Error('carrier does not support explicit close')
    await host.closePage(id, scope)
    const view = this.mapped.get(id)
    if (view) this.destroyView(view.handle)
  }
  async retireSession(scope: BrowserSessionId) {
    const route = this.routes.get(scope)
    if (route && route !== 'ready') await route.catch(() => {})
    this.routes.delete(scope)
    await this.extension.retireSession(scope)
  }
  private disposal: Promise<void> | undefined

  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal
    this.released = true
    for (const view of [...this.mapped.values()]) this.destroyView(view.handle)
    this.routes.clear()
    this.extension.dispose()
    this.disposal = Promise.resolve()
    return this.disposal
  }
}
