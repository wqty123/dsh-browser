import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import { statSync } from 'node:fs'
import { WEB_SOURCE_ROUTE } from '../reference-source.ts'
import type { DeliveryQueue } from '../browser-reference/delivery.ts'
import type { BrowserReferenceService } from '../browser-reference/service.ts'
import type { BrowserReferenceCarrier } from '../browser-reference/types.ts'
import {
  createReferenceRouteHandlers,
  CLIENT_VERSION_ROUTE,
  REFERENCE_ASSET_ROUTE,
  REFERENCE_CAPTURE_ROUTE,
  REFERENCE_DELIVERIES_ROUTE,
  REFERENCE_DELIVERY_ACK_ROUTE,
  REFERENCE_DELIVERY_REMOVE_ROUTE,
  REFERENCE_EXPORT_ROUTE,
  REFERENCE_GET_ROUTE,
  REFERENCE_IMPORT_ROUTE,
  REFERENCE_INSERT_ROUTE,
  REFERENCE_LIST_ROUTE,
  REFERENCE_REVEAL_ROUTE,
  REFERENCE_STATUS_ROUTE,
} from '../browser-reference/reference-route.ts'
import { authenticated } from './entry-settings-routes.ts'
import type { WebServerHost } from './entry-settings-routes.ts'
import { replyJson } from '../host/json-reply.ts'

/**
 * Expose browser-reference capture, listing and reveal on the host's web server.
 *
 * The panel needs no browser session of its own: list and reveal act on the
 * session recorded inside each reference, and capture takes the pair of ids
 * from the caller. Skipped on a surface with no web server, exactly like the
 * sibling routes.
 * @param ctx - the plugin context.
 * @param service - the shared reference service.
 * @param carrier - the carrier recorded for captures that do not name one.
 * @param queue - durable capture-to-draft hand-off.
 */
export function installReferenceRoutes(
  ctx: Context,
  service: BrowserReferenceService,
  carrier: () => BrowserReferenceCarrier,
  queue: DeliveryQueue,
  referenceStatus: () => unknown,
): void {
  const injectRoutes = (ctx as unknown as {
    inject?: (deps: readonly string[], callback: (host: WebServerHost) => void) => void
  }).inject
  if (typeof injectRoutes !== 'function') return
  try {
    injectRoutes(['webServer'], (host) => {
      const handlers = createReferenceRouteHandlers({ service, carrier, queue })
      const routes: readonly (readonly [string, (request: IncomingMessage, response: ServerResponse) => void | Promise<void>, string])[] = [
        [CLIENT_VERSION_ROUTE, (_request, response) => {
          // Client bundle fingerprint: when the contents change, the browser picks up the new bundle.
          const candidates = [
            fileURLToPath(new URL('../client.js', import.meta.url)),
            fileURLToPath(new URL('../../lib/client.js', import.meta.url)),
          ]
          let version = "unknown"
          for (const clientPath of candidates) {
            try {
              const stat = statSync(clientPath)
              version = `${Math.round(stat.mtimeMs)}-${stat.size}`
              break
            } catch { /* try the next candidate path */ }
          }
          response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
          response.end(JSON.stringify({ ok: true, version }))
        }, 'dsh-builtin-browser: client version'],
        [REFERENCE_LIST_ROUTE, handlers.list, 'dsh-builtin-browser: reference list'],
        [REFERENCE_GET_ROUTE, handlers.get, 'dsh-builtin-browser: reference detail'],
        [REFERENCE_CAPTURE_ROUTE, handlers.capture, 'dsh-builtin-browser: reference capture'],
        [REFERENCE_REVEAL_ROUTE, handlers.reveal, 'dsh-builtin-browser: reference reveal'],
        [WEB_SOURCE_ROUTE, handlers.source, 'dsh-builtin-browser: web reference source'],
        [REFERENCE_INSERT_ROUTE, handlers.insert, 'dsh-builtin-browser: reference draft insert'],
        [REFERENCE_EXPORT_ROUTE, handlers.export, 'dsh-builtin-browser: reference export'],
        [REFERENCE_IMPORT_ROUTE, handlers.importBundle, 'dsh-builtin-browser: reference import'],
        [REFERENCE_DELIVERIES_ROUTE, handlers.deliveries, 'dsh-builtin-browser: reference deliveries'],
        [REFERENCE_DELIVERY_ACK_ROUTE, handlers.ack, 'dsh-builtin-browser: reference delivery ack'],
        [REFERENCE_DELIVERY_REMOVE_ROUTE, handlers.removeDelivery, 'dsh-builtin-browser: reference delivery remove'],
        [REFERENCE_ASSET_ROUTE, handlers.asset, 'dsh-builtin-browser: reference asset bytes'],
      ]
      for (const [path, handler, label] of routes) {
        host.effect(() => host.webServer.register({
          kind: 'exact',
          path,
          auth: 'required',
          handler: authenticated(ctx, handler),
        }, label))
      }
      host.effect(() => host.webServer.register({
        kind: 'exact',
        path: REFERENCE_STATUS_ROUTE,
        auth: 'required',
        handler: authenticated(ctx, (request, response) => {
          if (request.method !== 'GET') { replyJson(response, 405, { ok: false, error: 'method-not-allowed' }); return }
          replyJson(response, 200, { ok: true, entry: referenceStatus() })
        }),
      }, 'dsh-builtin-browser: reference entry status'))
    })
  } catch {
    // No web server: capture stays available through the agent tools.
  }
}
