import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { BROWSER_PROFILE_DIR, AUTOFILL_PROFILE_ROUTE, COOKIE_STATUS_ROUTE, CREDENTIALS_ROUTE, DISPLAY_PREFERENCES_ROUTE, SETTINGS_ROUTE, TELEMETRY_PREVIEW_ROUTE, TELEMETRY_UPLOAD_ROUTE } from '../../assets/browser-policy.mjs'
import { carrierSettingsKey } from './entry-support.ts'
import type { SettingsStore } from '../host/settings-store.ts'
import { DisplayPreferencesStore } from '../host/display-preferences-store.ts'
import { sameOrigin } from '../host/origin-admission.ts'
import {
  authenticatedRoute,
  isDirectLoopback,
  pairedRoute,
  type BrowserConnection,
  type BrowserHttpHandler,
  type BrowserPairingConnection,
} from '../host/authenticated-route.ts'
import { writeJsonText } from '../host/json-reply.ts'
import { readTextBody } from '../host/http-body.ts'
import { handleCredentialsRequest } from './credential-vault-route.ts'
import { handleAutofillProfileRequest } from './autofill-profile-route.ts'
import { openCredentialVault } from '../host/credential-vault.ts'
import { handleCookieStatusRequest } from './cookie-status-route.ts'
import { handleDisplayPreferencesRequest } from './display-preferences-route.ts'
import { handleTelemetryPreview, handleTelemetryUpload } from './telemetry-route.ts'

export { TELEMETRY_PREVIEW_ROUTE, TELEMETRY_UPLOAD_ROUTE }

/**
 * Move a browser profile left behind by the old layout into the directory the plugin uses now.
 *
 * Before the `?.dsh` component was added here, a desktop launched from a shortcut (no `DSH_HOME`
 * in the environment) put its browser profile in `<homedir>/dsh-builtin-browser-host/` while its
 * settings and history lived in `<homedir>/.dsh/dsh-builtin-browser-host/`. Login state lives
 * INSIDE the browser profile, so leaving the old directory behind silently signs the user out of
 * everything they had signed into — reported after the fix shipped, as a one-time cost of it.
 *
 * That cost does not have to be paid. The move happens only when the new location is absent, so a
 * profile in use is never overwritten, and every failure — a cross-device rename, a permission
 * problem, a profile another process holds — falls through to an empty profile, which is exactly
 * what would have happened without this function. The old directory is then left untouched rather
 * than deleted, because a half-moved profile is worse than a stale one.
 *
 * @param profileRoot - the root the plugin resolves today (`<DSH_HOME>/dsh-builtin-browser-host`).
 * @param legacyRoot - the pre-`DSH_HOME` layout's root. Injected so the move can be exercised
 *   without touching the real home directory.
 */
export function adoptLegacyProfileRoot(
  profileRoot: string,
  legacyRoot: string = join(homedir(), BROWSER_PROFILE_DIR),
): void {
  try {
    if (legacyRoot === profileRoot) return
    if (!existsSync(legacyRoot) || existsSync(profileRoot)) return
    // `renameSync` needs the destination's PARENT to exist, and on a fresh install it does not:
    // the old layout never created `.dsh` at all. Creating it is harmless if it is already there.
    mkdirSync(dirname(profileRoot), { recursive: true })
    renameSync(legacyRoot, profileRoot)
  } catch {
    // Nothing here is worth failing an apply over; the fallback is the pre-existing behaviour.
  }
}

/** What the frame route needs from the browser service. */
export interface PreviewBrowser {
  exists(session: string): boolean
  capturePassive(session: string, signal?: AbortSignal): Promise<{ readonly dataUrl: string }>
  watchableSessions?(): readonly string[]
}

/** Bind the host's signed browser-session authentication to a plugin route. */
export function authenticated(ctx: Context, handler: BrowserHttpHandler): BrowserHttpHandler {
  return authenticatedRoute(() => {
    const surface = ctx as unknown as { get(name: string): BrowserConnection | undefined }
    return surface.get('connection')
  }, handler)
}

export function paired(ctx: Context, handler: BrowserHttpHandler): BrowserHttpHandler {
  return pairedRoute(() => {
    const surface = ctx as unknown as { get(name: string): BrowserPairingConnection | undefined }
    return surface.get('connection')
  }, handler)
}

/** The host web-server surface this plugin uses, described structurally. */
export interface WebServerHost {
  readonly webServer: {
    register(
      spec: {
        readonly kind: 'exact'
        readonly path: string
        readonly auth?: 'anonymous' | 'required' | 'deny'
        readonly handler: BrowserHttpHandler
      },
      label?: string,
    ): () => void
  }
  effect(callback: () => (() => void) | void): void
}

/**
 * Expose the settings document over the host's web server, which is how the
 * settings panel reads and writes it. A host without that service (headless /
 * CLI surfaces) simply skips this: the panel is then unreachable and the file
 * stays hand-editable — never a plugin-startup failure.
 * @param ctx - the plugin context.
 * @param settings - the settings document to expose.
 */
export function installSettingsRoute(
  ctx: Context,
  settings: SettingsStore,
  onChannelChange?: () => void,
  inspectCarrierCookies?: (origin: string) => Promise<import('./cookie-inspection.ts').CarrierCookieInspection>,
): void {
  const inject = (ctx as unknown as {
    inject?: (deps: readonly string[], callback: (host: WebServerHost) => void) => void
  }).inject
  if (typeof inject !== 'function') return
  const displayPreferences = new DisplayPreferencesStore()
  try {
    inject(['webServer'], (host) => {
      host.effect(() => host.webServer.register({
        kind: 'exact',
        path: SETTINGS_ROUTE,
        auth: 'required',
        handler: authenticated(ctx, (request, response) => handleSettingsRequest(request, response, settings, onChannelChange)),
      }, 'dsh-builtin-browser: settings'))
      host.effect(() => host.webServer.register({
        kind: 'exact',
        path: CREDENTIALS_ROUTE,
        auth: 'required',
        handler: authenticated(ctx, (request, response) => handleCredentialsRequest(request, response, () => openCredentialVault(undefined, undefined, { keyProtection: settings.get().credentials.keyProtection }))),
      }, 'dsh-builtin-browser: credentials'))
      host.effect(() => host.webServer.register({
        kind: 'exact',
        path: AUTOFILL_PROFILE_ROUTE,
        auth: 'required',
        handler: authenticated(ctx, (request, response) => handleAutofillProfileRequest(request, response)),
      }, 'dsh-builtin-browser: autofill profile'))
      host.effect(() => host.webServer.register({
        kind: 'exact',
        path: COOKIE_STATUS_ROUTE,
        auth: 'required',
        handler: authenticated(ctx, (request, response) => handleCookieStatusRequest(request, response, undefined, inspectCarrierCookies)),
      }, 'dsh-builtin-browser: cookie status'))
      host.effect(() => host.webServer.register({
        kind: 'exact',
        path: DISPLAY_PREFERENCES_ROUTE,
        auth: 'required',
        handler: authenticated(ctx, (request, response) => handleDisplayPreferencesRequest(request, response, displayPreferences)),
      }, 'dsh-builtin-browser: display preferences'))
      host.effect(() => host.webServer.register({
        kind: 'exact',
        path: TELEMETRY_PREVIEW_ROUTE,
        auth: 'required',
        handler: authenticated(ctx, (request, response) => handleTelemetryPreview(request, response, { settings: () => settings.get() })),
      }, 'dsh-builtin-browser: telemetry preview'))
      host.effect(() => host.webServer.register({
        kind: 'exact',
        path: TELEMETRY_UPLOAD_ROUTE,
        auth: 'required',
        handler: authenticated(ctx, (request, response) => handleTelemetryUpload(request, response, { settings: () => settings.get() })),
      }, 'dsh-builtin-browser: telemetry upload'))
    })
  } catch {
    // No web server on this surface: the settings file remains the interface.
  }
}

/**
 * One settings round-trip: `GET` reads the document, `PUT`/`POST` merges a
 * partial patch into it. Admission lives in `settings-route.ts` so it can be tested.
 * @param request - the incoming request.
 * @param response - the response to write.
 * @param settings - the settings document.
 * @param onChannelChange - re-runs the carrier choice when this write changed carrier settings.
 */
export async function handleSettingsRequest(
  request: IncomingMessage,
  response: ServerResponse,
  settings: SettingsStore,
  onChannelChange?: () => void,
): Promise<void> {
  const json = (status: number, body: unknown): void => {
    writeJsonText(response, status, JSON.stringify(body), {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
  }
  const method = request.method ?? 'GET'
  if (!sameOrigin(request, method !== 'GET')) {
    json(403, { ok: false, error: 'cross-origin request refused' })
    return
  }
  if (method === 'GET') {
    json(200, { ok: true, settings: settings.get(), path: settings.path() })
    return
  }
  if (method !== 'PUT' && method !== 'POST') {
    response.writeHead(405, { allow: 'GET, PUT' })
    response.end()
    return
  }
  try {
    const text = await readTextBody(request)
    const patch: unknown = text.trim() === '' ? {} : JSON.parse(text)
    // Retention and persistence of forensic evidence are machine-local security controls. A
    // forwarded operator may change ordinary settings remotely, but must not erase or suppress
    // the audit trail of the machine that actually ran the actions.
    if (typeof patch === 'object' && patch !== null && !isDirectLoopback(request)) {
      if (Object.prototype.hasOwnProperty.call(patch, 'audit')) {
        json(403, { ok: false, error: 'audit-settings-require-local-request' })
        return
      }
      const localSecurityKeys = ['remoteView', 'actions', 'network', 'credentials', 'downloads', 'delivery', 'telemetry']
      if (localSecurityKeys.some(key => Object.prototype.hasOwnProperty.call(patch, key))) {
        json(403, { ok: false, error: 'security-settings-require-local-request' })
        return
      }
    }
    const before = carrierSettingsKey(settings.get())
    const updated = settings.update(patch)
    // Changed carrier settings are a request to switch carriers, not just values to store. The
    // choice is re-run here so the write takes effect now — and the response says so, because a
    // caller that cannot tell "applied" from "stored for later" has no way to know what it got,
    // which is exactly how a write that did nothing read as a success.
    const carrierChanged = carrierSettingsKey(updated) !== before
    if (carrierChanged) onChannelChange?.()
    json(200, {
      ok: true,
      settings: updated,
      ...carrierChanged ? { carrierRechosen: true } : {},
    })
  } catch (error) {
    json(400, { ok: false, error: `invalid settings patch: ${String(error)}` })
  }
}
