/** Surface declaration and Web open-request routes for the Electron composition root. */
import type { Context } from '@deepseek-ai/cordis'
import { OPEN_REQUEST_ROUTE, SURFACE_DECL_ROUTE } from '../../assets/browser-policy.mjs'
import { getLastOpen, rememberPanelHost } from '../host/open-slot.ts'
import { declareBrowserSurface } from '../host/surface-state.ts'
import { readJsonBody } from '../host/http-body.ts'
import { WEB_PANEL_AUTOMATION_ROUTE, type WebPanelAutomationHub } from '../host/web-panel-automation.ts'
import { replyJson } from '../host/json-reply.ts'
import type { SettingsStore } from '../host/settings-store.ts'
import { authenticated, type WebServerHost } from './entry-settings-routes.ts'
import { isPreferredCarrier, OPEN_REQUEST_TTL_MS, readSurfaceForRoute } from './entry-support.ts'
import { MissingSystemBrowserHost } from './missing-system-browser.ts'
import type { ElectronBrowserViewHost } from './provider.ts'
import { RemoteElectronViewHost } from './remote-host.ts'
import { SystemBrowserViewHost } from './system-browser.ts'

export interface SurfaceRouteOptions {
  readonly settings: SettingsStore
  readonly adoptedCarrier: () => ElectronBrowserViewHost | undefined
}

/** Install the client surface declaration route and the polling slot used by manual Web panels. */
export function installSurfaceCoordinationRoutes(host: WebServerHost, ctx: Context, options: SurfaceRouteOptions): void {
  host.effect(() => host.webServer.register({
    kind: 'exact',
    path: SURFACE_DECL_ROUTE,
    auth: 'required',
    handler: authenticated(ctx, (request, response) => {
      readJsonBody(request).then((body) => {
        const surface = body !== null && typeof body === 'object' && (body as { surface?: unknown }).surface
        if (surface === 'panel' || surface === 'builtin') declareBrowserSurface(surface)
        replyJson(response, 200, { ok: true })
      }).catch(() => { replyJson(response, 200, { ok: false }) })
    }),
  }))

  host.effect(() => host.webServer.register({
    kind: 'exact',
    path: OPEN_REQUEST_ROUTE,
    auth: 'required',
    handler: authenticated(ctx, (request, response) => {
      // Expire by time rather than clearing on first poll: multiple DSH windows may need the same open.
      if ((request.method ?? 'GET').toUpperCase() === 'POST') {
        request.resume()
        request.on('end', () => { replyJson(response, 200, { ok: true, cleared: false }) })
        return
      }
      const owner = new URLSearchParams((request.url ?? '').split('?')[1] ?? '').get('session') ?? undefined
      rememberPanelHost(request.headers.host, owner)
      const last = getLastOpen()
      const fresh = last !== undefined && Date.now() - last.at <= OPEN_REQUEST_TTL_MS ? last : undefined
      const selectedChannel = options.settings.get().browser.channel
      const adoptedCarrier = options.adoptedCarrier()
      const usesExternalBrowser = isPreferredCarrier(adoptedCarrier)
        || adoptedCarrier instanceof SystemBrowserViewHost
        || adoptedCarrier instanceof MissingSystemBrowserHost
        || adoptedCarrier instanceof RemoteElectronViewHost
        || selectedChannel === 'chrome'
        || selectedChannel === 'edge'
        || selectedChannel === 'electron'
      const explicitPanel = fresh?.surface === 'panel'
      const surface = explicitPanel ? 'panel' : usesExternalBrowser ? 'builtin' : readSurfaceForRoute()
      replyJson(response, 200, { ok: true, surface, open: usesExternalBrowser && !explicitPanel ? null : fresh ?? null })
    }),
  }))
}

/** Install the authenticated Web-sidebar automation command poll. */
export function installWebPanelAutomationRoute(host: WebServerHost, ctx: Context, hub: WebPanelAutomationHub): void {
  host.effect(() => host.webServer.register({
    kind: 'exact',
    path: WEB_PANEL_AUTOMATION_ROUTE,
    auth: 'required',
    handler: authenticated(ctx, (request, response, peer) => hub.route(request, response, peer?.signal)),
  }, 'dsh-builtin-browser: web sidebar automation'))
}
