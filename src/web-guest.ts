/** Register only the CSP-sandboxed opaque-origin guest endpoint. */
import type { Context } from '@deepseek-ai/cordis'
import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { overlayScript } from './browser-reference/entry.ts'
import { GUEST_ACCESS_GLOBAL, GUEST_ACCESS_PARAM } from '../assets/browser-policy.mjs'
import { GUEST_ROUTE, handleGuest } from './browser-electron/guest-route.ts'

/** Live capabilities minted into app documents; each dies with the Peer that owns that document. */
const guestAccessTokens = new Map<string, () => void>()
const MAX_GUEST_ACCESS_TOKENS = 4096

interface GuestInjectionPeer {
  readonly signal?: AbortSignal
}

function issueGuestAccessToken(peer: GuestInjectionPeer | undefined): string {
  const token = randomBytes(24).toString('base64url')
  const signal = peer?.signal
  if (signal === undefined || signal.aborted) return token
  const revoke = (): void => {
    guestAccessTokens.delete(token)
    signal.removeEventListener('abort', revoke)
  }
  guestAccessTokens.set(token, revoke)
  signal.addEventListener('abort', revoke, { once: true })
  if (guestAccessTokens.size > MAX_GUEST_ACCESS_TOKENS) guestAccessTokens.get(guestAccessTokens.keys().next().value!)?.()
  return token
}

function guestAccessToken(request: IncomingMessage): string | undefined {
  const query = request.url?.split('?')[1]
  if (query === undefined) return undefined
  const token = new URLSearchParams(query).get(GUEST_ACCESS_PARAM) ?? undefined
  return token !== undefined && guestAccessTokens.has(token) ? token : undefined
}

function isGuestRequest(request: IncomingMessage): boolean {
  return request.url?.split('?')[0] === GUEST_ROUTE
}


/**
 * 浮条安装脚本；链接和表单由 guest runtime 统一处理。
 * @returns 注入到每个代理 HTML 末尾的 `<script>`。
 */
function overlayTag(): string {
  const source = overlayScript().replace(/<\/script/giu, '<\\/script')
  return `<script data-dsh-ref-overlay-inline="1">(function(){\n${source}\n})()</script>`
}

interface WebGuestHost {
  readonly webServer: { register(route: { kind: string; path: string; auth?: 'anonymous' | 'required' | 'deny'; handler: (request: unknown, response: unknown) => void }, label?: string): () => void }
  effect(callback: () => (() => void) | void, label?: string): void
  on?(name: string, listener: (...args: never[]) => unknown): (() => void) | boolean
}

/**
 * Admit the opaque guest only when it carries a capability minted into the owning app document.
 *
 * DSH 0.2.3 evaluates its DNS-rebinding/fetch-metadata fence before every route, including
 * anonymous ones. `webserver/request` is the host-supported pre-dispatch hook. This listener is
 * deliberately narrow: it owns only the exact guest-proxy path and only after the random
 * per-app-document capability validates. Missing or invalid capabilities fall through to the
 * unchanged Host pipeline, so this does not weaken admission for any other route or request class.
 */
function registerGuestAdmission(host: WebGuestHost): () => void {
  if (typeof host.on !== 'function') return () => {}
  const offInject = host.on('webserver/index-inject', ((table: unknown[], peer: GuestInjectionPeer) => {
    table.push({ kind: 'global', name: GUEST_ACCESS_GLOBAL, value: { token: issueGuestAccessToken(peer) } })
  }) as never)
  const offRequest = host.on('webserver/request', (async (request: IncomingMessage, response: ServerResponse, next: () => Promise<void>) => {
    if (!isGuestRequest(request) || guestAccessToken(request) === undefined) return await next()
    await handleGuest(request, response, overlayTag(), '')
  }) as never)
  return () => {
    if (typeof offInject === 'function') offInject()
    if (typeof offRequest === 'function') offRequest()
  }
}

/**
 * 在宿主侧注册 guest 代理路由（需要 `webServer`；没有该服务的环境安静跳过）。
 * @param ctx - 插件容器。
 */
export function registerWebGuest(ctx: Context): void {
  const inject = (ctx as unknown as {
    inject?: (names: readonly string[], callback: (host: WebGuestHost) => void) => void
  }).inject
  if (typeof inject !== 'function') return
  inject(['webServer'], (host) => {
    host.effect(() => {
      const admission = registerGuestAdmission(host)
      const unregister = host.webServer.register({
        kind: 'exact',
        path: GUEST_ROUTE,
        auth: 'anonymous',
        handler: (request, response) => handleGuest(request as never, response as never, overlayTag(), ''),
      }, 'dsh-builtin-browser: web guest proxy (root row)')
      return () => { admission(); unregister() }
    }, 'dsh-builtin-browser: web guest proxy')
  })
}
