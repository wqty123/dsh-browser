import { referenceCaptureMessages, referenceCaptureErrors } from '../../assets/browser-messages.mjs'
import { BROWSER_PROFILE_DIR, SETTINGS_ROUTE, CREDENTIALS_ROUTE, COOKIE_STATUS_ROUTE, EXTENSION_INSTALL_ROUTE, OPEN_REQUEST_ROUTE, SURFACE_DECL_ROUTE, BRIDGE_ACTION_ROUTE } from '../../assets/browser-policy.mjs'
/**
 * Electron browser provider plugin entry: registers the Electron-backed
 * `BrowserProvider` with `ctx.browser`. The provider needs a view host (real
 * Electron `WebContentsView` objects). When a desktop shell supplies
 * `ctx.electronViewHost`, that host is used (embedded, human-machine shared
 * view). Otherwise it requires a reconnectable sidebar carrier, or an
 * explicitly selected installed browser / standalone Electron window.
 * @module dsh-browser/browser-electron
 */

import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { accessSync, constants, statSync } from 'node:fs'
import z from '@deepseek-ai/schemastery'
import type { BrowserRuntime } from '../browser/runtime.ts'
import { ElectronBrowserProvider } from './provider.ts'
import { provisionElectronInBackground, provisionSnapshot, hasElectronRuntime } from './electron-provision.ts'
import { RemoteElectronViewHost, defaultHostMainPath } from './remote-host.ts'
import type { ElectronBrowserViewHost } from './provider.ts'
import type { CarrierLossReason } from '../browser/types.ts'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { dshHome } from './paths.ts'
import { setTimeout as wait } from 'node:timers/promises'
import { DesktopBridgeViewHost } from './desktop-bridge-host.ts'
import { SidebarOnlyHost } from './sidebar-only-host.ts'
import { ExtensionBrowserViewHost, extensionInstallHelp } from './extension-browser.ts'
import { PreferredBrowserViewHost } from './preferred-browser.ts'
import { nativeRegistration, installExtension, registrationStatus, probeExtension } from './extension-setup.ts'
import { registerCarrierTakeover } from '../browser/takeover-target.ts'
import { detectBrowser, searchSummary, SystemBrowserViewHost } from './system-browser.ts'
import { claimEphemeralProfile, ephemeralProfileName, sweepAbandonedEphemeralProfiles } from './ephemeral-profile.ts'
import { MissingSystemBrowserHost } from './missing-system-browser.ts'
import { SettingsStore, settingsPath } from './settings-store.ts'
import { sameOrigin } from './settings-route.ts'
import { authenticatedRoute, pairedRoute, isDirectLoopback, type BrowserConnection, type BrowserPairingConnection, type BrowserHttpHandler } from './authenticated-route.ts'
import { overlayScript } from '../browser-reference/entry.ts'
import { getLastOpen, rememberPanelHost } from './open-slot.ts'
import { markWebPanelManualNavigation } from '../tool-browser/state.ts'
import { GUEST_ROUTE, handleGuest } from './guest-route.ts'
import { resolveSessionHandle, sessionWireId, type BrowserTabWireId } from '../browser/handles.ts'
import { handleBridgeStatus, handlePreviewFrame, handlePreviewSessions, BRIDGE_STATUS_ROUTE, PREVIEW_ROUTE, PREVIEW_SESSIONS_ROUTE } from './preview-route.ts'
import { detectDesktopShell, findDesktopInstall, readBridgeStatus } from './bridge-status.ts'
import { publishTauriDesktopMain, runningTauriRuntime } from './tauri-host.ts'
import { readHostExtensionStatus } from './profile-extension.ts'
import { readBridgeEndpoint } from './bridge-endpoint.ts'
import { runBridgeAction } from './bridge-install.ts'
import { prepareBridgeMaintenance } from './bridge-maintenance.ts'
import { automaticMaintenanceSupported, commitAutomaticMaintenance, maintenanceRetryable, readAutomaticMaintenance, startAutomaticMaintenance } from './automatic-maintenance.ts'
import { AUTOMATIC_MAINTENANCE_ROUTE, createAutomaticMaintenanceHandler } from './maintenance-route.ts'
import { HOST_PATCH_ROUTE, createHostPatchMaintenance, servedClientModules, servedSidebarPackage } from './host-patch-maintenance.ts'
import { planMaintenance } from './maintenance-orchestrator.ts'
import { hostProfile } from '../compat/host-profile.ts'
import { runWithManualBridgePreference } from './bridge-auto.ts'
import { replyJson, writeJsonText } from './json-reply.ts'
import { readJsonBody, readTextBody } from './http-body.ts'
import { readRuntimeStatus } from './runtime-status.ts'
import { handleCredentialsRequest } from './credential-vault-route.ts'
import { handleCookieStatusRequest } from './cookie-status-route.ts'

/**
 * The last few carrier decisions, newest last (issue #106). "Which browser did it pick, and why" is
 * the one fact the panel could not show, and the reason a Web user saw the sidebar after choosing
 * Chrome was indistinguishable from the setting not being written at all.
 */
const carrierHistory: { readonly reason: string; readonly at: number }[] = []

const PLUGIN_VERSION: string | undefined = (() => {
  try {
    const manifest = createRequire(import.meta.url)('../../package.json') as { version?: unknown }
    return typeof manifest.version === 'string' ? manifest.version : undefined
  } catch { return undefined }
})()
import { CARRIER_REFRESH_MIN_INTERVAL_MS, handleRuntimeProvision, handleRuntimeStatus, kickStatusRefresh, RUNTIME_PROVISION_ROUTE, RUNTIME_STATUS_ROUTE } from './runtime-route.ts'
import { COMPAT_REPORT_ROUTE, handleCompatReport } from './compat-route.ts'
import { AUDIT_ROUTE, handleAudit } from './audit-route.ts'
import { collectCompatibilityFacts } from '../compat/collect-facts.ts'
import { SettingsExecutionAuthority } from '../compat/execution-authority.ts'
import { compatibilityInventory } from '../compat/tool-runtime.ts'
import { createShortcutRouteHandlers, SHORTCUT_ADD_ROUTE, SHORTCUT_REMOVE_ROUTE, SHORTCUTS_ROUTE } from './shortcuts-route.ts'
import { createShortcutStore, type ShortcutSettings } from './startpage-shortcuts.ts'
import { createReferenceService, setReferenceCaptureActionHandler } from '../browser-reference/service.ts'
import { WEB_SOURCE_ROUTE } from '../reference-source.ts'
import { createDeliveryQueue, resolveReferenceOwner, type DeliveryQueue } from '../browser-reference/delivery.ts'
import type { BrowserReference, BrowserReferenceCarrier } from '../browser-reference/types.ts'
import {
  createReferenceRouteHandlers,
  REFERENCE_CAPTURE_ROUTE,
  REFERENCE_EXPORT_ROUTE,
  REFERENCE_GET_ROUTE,
  REFERENCE_IMPORT_ROUTE,
  REFERENCE_INSERT_ROUTE,
  REFERENCE_LIST_ROUTE,
  REFERENCE_REVEAL_ROUTE,
  REFERENCE_DELIVERIES_ROUTE,
  REFERENCE_DELIVERY_ACK_ROUTE,
  REFERENCE_DELIVERY_REMOVE_ROUTE,
  REFERENCE_ASSET_ROUTE,
  CLIENT_VERSION_ROUTE,
  REFERENCE_STATUS_ROUTE,
} from './reference-route.ts'

function isPreferredCarrier(host: ElectronBrowserViewHost | undefined): host is ExtensionBrowserViewHost | PreferredBrowserViewHost {
  return host instanceof ExtensionBrowserViewHost || host instanceof PreferredBrowserViewHost
}

/**
 * The reference bar as a <script> element, for documents served through the Web guest proxy.
 *
 * The desktop shell evaluates the same source with `executeJavaScript`; a proxied document has no such
 * handle, so it is injected inline. A literal `</script` inside the source would close the element, so
 * it is escaped on the way in.
 * @returns the inline script element.
 */
function overlayTag(): string {
  const source = overlayScript().replace(/<\/script/giu, '<\\/script')
  return `<script data-dsh-ref-overlay-src="guest">(function(){\n${source}\n})()</script>`
}


/** Where the Web sidebar asks "what was just opened?". */

/**
 * The surface this host would use for an open, echoed to the client.
 *
 * The client must not place a tab when the host is in "builtin" mode, or when an installed
 * Chrome/Edge or standalone Electron channel is selected (issue #106): that combination is the double-open.
 * @returns "panel" or "builtin".
 */
function readSurfaceForRoute(): 'panel' | 'builtin' {
  try {
    // `process.getBuiltinModule` avoids adding imports to this file, whose header order is load-bearing
    // for the plugin's own module graph.
    const fs = (process as unknown as { getBuiltinModule?: (id: string) => { readFileSync: (p: string, e: string) => string } }).getBuiltinModule?.('fs')
    if (fs === undefined) return 'panel'
    const parsed = JSON.parse(fs.readFileSync(settingsPath(), 'utf8').replace(/^\uFEFF/u, '')) as { browser?: { surface?: unknown; channel?: unknown } }
    if (parsed.browser?.surface === 'builtin') return 'builtin'
    if (parsed.browser?.surface === 'panel') return 'panel'
    return parsed.browser?.channel === 'chrome' || parsed.browser?.channel === 'edge' || parsed.browser?.channel === 'electron' ? 'builtin' : 'panel'
  } catch { return 'panel' }
}


/** open 记录的有效期：超过就不再重放。这是一次即时事件，客户端 2 秒轮询一次，10 秒足够送达；
 *  留得越久，「关掉侧栏后刷新又被拉起来」的窗口越大（实测复现过）。 */
const OPEN_REQUEST_TTL_MS = 10_000
/** The client declares which surface it can host, so the host needs no file sniffing. */

export {
  ELECTRON_BROWSER_PROVIDER_ID,
  ElectronBrowserProvider,
} from './provider.ts'
export type { ElectronBrowserViewHost, ElectronViewHandle } from './provider.ts'

/** Cordis plugin name used by loader diagnostics. */

function carrierSettingsKey(settings: ReturnType<SettingsStore['get']>): string {
  const usesPluginProfile = settings.browser.channel === 'electron'
    || ((settings.browser.channel === 'chrome' || settings.browser.channel === 'edge') && settings.browser.systemProfile === 'plugin')
  return JSON.stringify([settings.browser.channel, settings.browser.systemProfile, settings.browser.headless,
    usesPluginProfile ? settings.cookies.persist : undefined])
}

export const name = 'browser-electron'

/** The browser seam this provider registers into. */
export const inject = ['browser']

/** Plugin config: an optional externally-supplied view host. */
export interface Config {
  /** View host supplied by a desktop shell; absent -> discover the sidebar. */
  readonly viewHost?: ElectronBrowserViewHost
  /** Allow navigation only to HTTP(S) URLs. Default true. */
  readonly httpOnly?: boolean
  /**
   * Directory `dsh_browser_download` save paths must resolve inside (prevents a
   * prompt-injected agent from writing arbitrary machine paths). Default:
   * the user's Downloads folder; override to confine downloads elsewhere.
   */
  readonly downloadDir?: string
  /** Maximum snapshot elements before truncation. Default 60. */
  readonly snapshotMaxElements?: number
  /** Maximum content characters before truncation when no maxChars is given. No longer read: the cap is per format (html and json 50 000, otherwise 20 000). */
  readonly contentMaxChars?: number
}

export const Config: z<Config> = z.object({
  // Absent on surfaces without a desktop shell; the plugin self-hosts then.
  viewHost: z.any(),
  httpOnly: z.boolean().default(true),
  downloadDir: z.string(),
  snapshotMaxElements: z.number(),
  contentMaxChars: z.number(),
})

/**
 * This process's session id, read the way DSH's own desktop host reads it.
 *
 * `dsh-desktop-host/lib/index.js` does `ctx.get('agents')` then `agents.list()`, and uses
 * `agent.id` directly as a sessionId. One conversation per process, so the list holds this one.
 *
 * Returns undefined rather than throwing when the service is absent — an older host, or a
 * non-desktop composition. The caller falls back to a random id, which is what the bridge used
 * before and is safe: it only means "this process", not "this conversation".
 *
 * @param ctx - the plugin context.
 * @returns the session id, or undefined when it cannot be read.
 */
function readSessionId(ctx: unknown): string | undefined {
  try {
    const surface = ctx as { get?: (name: string) => unknown }
    if (typeof surface.get !== 'function') return undefined
    const agents = surface.get('agents') as { list?: () => unknown } | undefined
    const list = typeof agents?.list === 'function' ? agents.list() : undefined
    if (!Array.isArray(list) || list.length === 0) return undefined
    const first = list[0] as { id?: unknown } | undefined
    return typeof first?.id === 'string' && first.id !== '' ? first.id : undefined
  } catch {
    return undefined
  }
}

/** Register the Electron browser provider with `ctx.browser`. */
export function apply(ctx: Context & { browser: BrowserRuntime }, config: Config): void {
  if (runningTauriRuntime() !== undefined) {
    try { publishTauriDesktopMain() } catch (error) { ctx.logger?.warn?.(`dsh-builtin-browser: cannot name the sidebar bridge to DSH Tauri: ${String(error)}`) }
  }
  // Which session is this process serving?
  //
  // The desktop shell keeps ONE sidebar per conversation — measured: two sidebar tab-strip
  // containers sat in the DOM at once, each carrying its own session id on the React fiber, and
  // the invisible one's webview was unloaded. So the bridge CAN tell which sidebar belongs to
  // whom; what it lacked was the other half, this process's own identity. Without it, the bridge
  // drove "whatever sidebar is on screen" and — measured on the running shell — typed into another
  // conversation's address bar and navigated that page.
  //
  // The identity is available here, and DSH's own desktop host shows how
  // (`dsh-desktop-host/lib/index.js`: `ctx.get('agents').list()`, with `agent.id` used directly as
  // a sessionId). One conversation per process, so the list holds this one.
  const sessionId = readSessionId(ctx)

  // One settings document per plugin instance: the settings panel writes it, the
  // provider reads it live, and both ends agree on the same file. The logger is passed so a
  // discarded value (a mistyped channel, most of all) is reported instead of being silently
  // replaced by the default — "my setting did nothing" and "I misspelled it" must not look alike.
  const settings = new SettingsStore(undefined, message => ctx.logger?.warn?.(message))
  const execution = new SettingsExecutionAuthority({ settings: () => settings.get(), capabilityHash: compatibilityInventory()?.cacheKey ?? 'capability-probe-unavailable' })

  /**
   * The provider currently serving `ctx.browser`, kept for diagnostics only.
   *
   * `referenceStatus` answers "why is there no selection bar on this page" with the
   * conversation id this process believes it serves and what its last sidebar scan
   * saw. A stale entry after a carrier swap is harmless: the status route only reads.
   */
  let referenceProvider: ElectronBrowserProvider | undefined
  const trackProvider = (provider: ElectronBrowserProvider): ElectronBrowserProvider => {
    // A carrier swap builds a NEW provider; the previous one's pump would keep
    // ticking against a view host that no longer serves anything, and its user
    // action listeners would duplicate every capture. Retire it completely.
    if (referenceProvider !== undefined && referenceProvider !== provider) referenceProvider.dispose()
    referenceProvider = provider
    return provider
  }
  const providerConfig = {
    // The conversation this process serves: the sidebar reference entry finds its
    // page through this id (see `adoptSidebarPageForReference`).
    referenceLabel: () => readSessionId(ctx),
    httpOnly: config.httpOnly,
    downloadDir: config.downloadDir,
    snapshotMaxElements: config.snapshotMaxElements,
    contentMaxChars: config.contentMaxChars,
    execution,
  }

  let panelOpening: Promise<{ host: DesktopBridgeViewHost; provider: ElectronBrowserProvider } | undefined> | undefined
  let panelsDisposed = false
  const retirePanel = (panel: { host: DesktopBridgeViewHost; provider: ElectronBrowserProvider }, lost = false): void => {
    panel.provider.dispose()
    void Promise.allSettled(panel.provider.watchableSessions().map(id => panel.provider.close(id)))
      .finally(() => {
        if (lost) setImmediate(() => { panel.host.dispose() })
        else panel.host.dispose()
      })
  }
  const unregisterPanel = ctx.browser.registerPanelProvider(async () => {
    const selected = settings.get().browser
    if ((selected.channel === 'edge' || selected.channel === 'chrome') && selected.systemProfile === 'user') {
      if (!isPreferredCarrier(adoptedCarrier) || !referenceProvider) throw new Error('Selected personal-browser carrier is unavailable; no sidebar fallback.')
      return referenceProvider
    }
    if (panelOpening === undefined) {
      const opening = (async () => {
        const host = await DesktopBridgeViewHost.discover(sessionId, () => execution.current().preferences.ui.quiet)
        if (host === undefined) return undefined
        if (panelsDisposed) { host.dispose(); return undefined }
        const provider = new ElectronBrowserProvider(host, providerConfig)
        const panel = { host, provider }
        host.onLost(() => {
          if (panelOpening === opening) panelOpening = undefined
          retirePanel(panel, true)
        })
        return panel
      })()
      panelOpening = opening
    }
    try {
      const panel = await panelOpening
      if (panel === undefined) panelOpening = undefined
      return panel?.provider
    } catch (error) {
      panelOpening = undefined
      throw error
    }
  })
  ctx.effect(() => () => {
    panelsDisposed = true
    unregisterPanel()
    void panelOpening?.then(panel => {
      if (panel === undefined) return
      retirePanel(panel)
    }).catch(() => {})
  })

  const reportCarrierLoss = (reason: CarrierLossReason): void => {
    const detail = reason === 'shell-exited'
      ? 'the desktop shell backed the sidebar browser and has exited'
      : 'the desktop shell is running, but its sidebar browser panel cannot be driven'
    ctx.logger?.warn?.(`dsh-builtin-browser: ${detail} (${reason}); the next operation requires the DSH sidebar. No standalone fallback will be opened.`)
  }
  const requiredSidebar = (): SidebarOnlyHost => {
    const host = new SidebarOnlyHost(async signal => {
      for (const pause of [0, 1_000, 3_000, 8_000]) {
        signal.throwIfAborted()
        if (pause > 0) await wait(pause, undefined, { signal })
        const sidebar = await DesktopBridgeViewHost.discover(sessionId, () => execution.current().preferences.ui.quiet)
        if (sidebar !== undefined) return sidebar
        if (DesktopBridgeViewHost.refusedIframePanel()) break
      }
      const detail = DesktopBridgeViewHost.refusedIframePanel()
        ? 'the DSH sidebar is an iframe and cannot support CDP tools'
        : 'no controllable DSH sidebar is available'
      // An interrupted maintenance job is the likeliest cause of a missing bridge; name the
      // retry instead of leaving the agent (and the user reading the transcript) guessing.
      const job = readAutomaticMaintenance()
      const retryHint = maintenanceRetryable(job)
        ? ` Bridge maintenance ${job?.phase === 'cancelled' ? 'was cancelled' : 'did not finish'} before the bridge was applied; retry it from Settings → Browser.`
        : ''
      throw Object.assign(new Error(`dsh-builtin-browser: ${detail}. Use a host-provided sidebar/webview carrier or install the DSH native-view host patch, then retry.${retryHint} The Web panel supports manual browsing, not CDP tools. No standalone browser will be opened.`), { code: 'BROWSER_NATIVE_SURFACE_UNAVAILABLE' })
    })
    host.onLost(reportCarrierLoss)
    return host
  }
  const initialHost = requiredSidebar()
  let unregister = ctx.browser.registerBrowserProvider(trackProvider(new ElectronBrowserProvider(initialHost, providerConfig)))
  let disposed = false
  let carrierChoice = 0
  /** The carrier an `adopt` installed, so a later choice can release it. */
  let adoptedCarrier: ElectronBrowserViewHost | undefined = initialHost
  let unregisterTakeover = (): void => {}

  ctx.effect(() => () => {
    disposed = true
    unregisterTakeover()
    carrierChoice += 1
    unregister()
    // The reference pump is a real interval, not a one-shot: `unref` alone lets
    // the process exit but leaves the tick running inside a live plugin, so it
    // must stop with the provider it belongs to. Retiring also silences its
    // user-action listeners, which the view host never unsubscribes.
    referenceProvider?.dispose()
    if (adoptedCarrier !== config.viewHost) adoptedCarrier?.dispose?.()
  })

  /**
   * Require the sidebar after a borrowed carrier is lost; never launch a fallback window.
   * @param adopted - the carrier that reported the loss, disposed once its replacement is in place.
   * @param reason - which failure this was; see {@link CarrierLossReason}.
   */
  const restoreSidebar = (adopted: ElectronBrowserViewHost, reason: CarrierLossReason): void => {
    // A replaced carrier may finish an outstanding request after the new choice is installed.
    if (disposed || adoptedCarrier !== adopted) return
    try {
      const restored = requiredSidebar()
      unregister()
      unregister = ctx.browser.registerBrowserProvider(trackProvider(new ElectronBrowserProvider(restored, providerConfig)))
      adoptedCarrier = restored
      reportCarrierLoss(reason)
    } catch (error) {
      // Nothing better is available: the adopted carrier is gone and a provider that throws is
      // worse than one that explains.
      ctx.logger?.warn?.(`dsh-builtin-browser: could not restore the sidebar carrier: ${String(error)}`)
    } finally {
      // Disposed on a LATER turn of the event loop, deliberately.
      //
      // Disposing synchronously here closes the bridge socket while the request that triggered this
      // fallback is still settling, and the close rejects every call still waiting on that socket —
      // so the caller received "bridge closed" instead of the reason it actually failed for. The
      // fallback is what the user is supposed to be able to understand; replacing its explanation
      // with one about the connection loses exactly the information this path exists to convey.
      setImmediate(() => {
        try {
          adopted.dispose?.()
        } catch {
          // A carrier that cannot be released is not the caller's problem; the swap already happened.
        }
      })
    }
  }

  /**
   * Swap the provider to another carrier, releasing the previous one.
   * @param host - the carrier to adopt.
   * @param note - a one-line description for the log.
   */
  const adopt = (host: ElectronBrowserViewHost, note: string, choice = carrierChoice): void => {
    if (disposed || choice !== carrierChoice) {
      try { host.dispose?.() } catch { /* a stale result must not escape its retry */ }
      return
    }
    // This guard used to make the FIRST choice final, disposing anything that arrived later. That
    // is right against two carriers racing in, and exactly wrong for a user changing the setting:
    // `chooseCarrier` runs again on purpose, and a refusal here is indistinguishable from the
    // write having done nothing. The previous carrier is now released by the replacement instead.
    carrierHistory.push({ reason: note, at: Date.now() })
    if (carrierHistory.length > 8) carrierHistory.shift()
    const previous = adoptedCarrier
    try {
      unregister()
      unregister = ctx.browser.registerBrowserProvider(trackProvider(new ElectronBrowserProvider(host, providerConfig)))
      adoptedCarrier = host
      unregisterTakeover()
      if (isPreferredCarrier(host)) {
        const provider = referenceProvider!
        unregisterTakeover = registerCarrierTakeover(ctx.browser, owner => provider.takeoverTargets(owner).map(target => ({
          ...target, connected: () => adoptedCarrier === host && host.connectedView(target.tabId),
        })))
        void host.refreshStatus()
      } else if (host instanceof SystemBrowserViewHost) {
        const provider = referenceProvider!
        unregisterTakeover = registerCarrierTakeover(ctx.browser, owner => provider.takeoverTargets(owner).map(target => ({
          ...target, connected: () => adoptedCarrier === host && host.connectedView(target.tabId),
          // A headless session is alive but has no window to hand over. Saying why beats falling back:
          // a silent sidebar tab made the person act on an unrelated page (issue #103), and a bare
          // "no target" made the caller retry a takeover that cannot succeed (issue #115).
          unavailableReason: () => adoptedCarrier === host && host.headlessView(target.tabId)
            ? 'Browser takeover needs a visible window, but this Chrome/Edge session is running headless. Launch it with a window (browser.headless = windowed) and retry.'
            : undefined,
        })), { exclusive: false })
      } else if (host instanceof RemoteElectronViewHost) {
        const provider = referenceProvider!
        unregisterTakeover = registerCarrierTakeover(ctx.browser, owner => provider.takeoverTargets(owner).map(target => ({
          ...target,
          connected: () => adoptedCarrier === host && host.available(),
          reveal: async () => {
            await provider.switchTab(target.session, target.tabId as BrowserTabWireId, { user: true }).catch(() => {})
            host.showView({ id: target.tabId, sendCommand: async () => ({}) }, owner, { quiet: false })
            return true
          },
        })), { exclusive: false })
      }
      ctx.logger?.info?.(`dsh-builtin-browser: ${note}`)
      // A borrowed carrier can lose the process behind it, and this is the only notification that
      // will ever arrive. Registering AFTER the swap succeeded means a listener can never fire
      // against a provider that was never installed.
      if (!(host instanceof SidebarOnlyHost)) host.onLost?.(reason => { restoreSidebar(host, reason) })
      // Released AFTER the replacement is installed, so the surface is never without a provider.
      if (previous !== undefined && previous !== host && previous !== config.viewHost) {
        try { previous.dispose?.() } catch { /* the replacement is already serving */ }
      }
    } catch (error) {
      // Never leave the surface without a provider. The half-built host is disposed FIRST: an
      // adopt that got as far as constructing it may already hold a socket, a listener or a child
      // process, and dropping it on the floor is how a failed upgrade becomes a leak that only
      // shows up as a stray Electron in the task manager.
      try { host.dispose?.() } catch { /* the fallback below matters more than this */ }
      if (isPreferredCarrier(host)) {
        ctx.logger?.warn?.(`dsh-builtin-browser: could not adopt the selected personal-browser extension (${String(error)}); no profile fallback`)
        return
      }
      // The fallback registration gets its own guard, because THIS is the path taken when the
      // context is already gone — and then `ctx.browser` throws `cannot get required service
      // "browser" in inactive context`. Unguarded, that second throw escaped the async retry
      // that calls `adopt`, became an unhandled rejection, and killed the host process with
      // exit code 1: a failed upgrade, which should only ever cost a warning, took the whole
      // session down instead. Observed 2026-10-05 (crash-…-host.log, phase: running).
      try {
        const fallback = requiredSidebar()
        unregister = ctx.browser.registerBrowserProvider(trackProvider(new ElectronBrowserProvider(fallback, providerConfig)))
        adoptedCarrier = fallback
        if (previous !== undefined && previous !== host) {
          try { previous.dispose?.() } catch { /* fallback is already serving */ }
        }
        ctx.logger?.warn?.(`dsh-builtin-browser: could not adopt ${note} (${String(error)})`)
      } catch (fallbackError) {
        ctx.logger?.warn?.(
          `dsh-builtin-browser: could not adopt ${note} (${String(error)}), and the fallback `
          + `registration also failed (${String(fallbackError)}) — no browser provider is `
          + 'registered for this context')
      }
    }
  }

  /**
   * Choose and install the carrier that `browser.channel` names RIGHT NOW.
   *
   * A function rather than straight-line code because the setting is read live everywhere else:
   * the settings route writes the file and the provider picks the change up on its next call, so a
   * channel that could only be honoured at apply time was the one setting whose write silently did
   * nothing. Re-entrant by design — changing the channel means replacing the carrier, which is
   * exactly what a second call does.
   */
  let chosenSettingsKey = ''
  const chooseCarrier = (): void => {
  if (disposed) return
  chosenSettingsKey = carrierSettingsKey(settings.get())
  const choice = ++carrierChoice
  // A browser the user explicitly asked for outranks every automatic choice: the
  // whole point of the setting is that they know which browser they want. It is
  // launched with a plugin-owned profile, so their own windows are untouched.
  //
  // Registration is INERT: constructing the host starts nothing. The browser only
  // launches when a command actually needs a page, so merely running DSH never
  // spawns a browser window. (An earlier version launched it here, which meant a
  // browser appeared the moment the plugin loaded — reported and fixed.)
  const channel = settings.get().browser.channel
  if (channel === 'electron') {
    const profileRoot = join(dshHome(), BROWSER_PROFILE_DIR)
    adoptLegacyProfileRoot(profileRoot)
    const persist = settings.get().cookies.persist
    const ephemeralDir = persist ? undefined : join(profileRoot, ephemeralProfileName('electron', randomUUID()))
    if (!persist && ephemeralDir !== undefined) {
      sweepAbandonedEphemeralProfiles(profileRoot, 'electron')
      claimEphemeralProfile(ephemeralDir)
    }
    // Selecting the standalone carrier is the user's explicit opt-in to the one-time runtime
    // download. Start it here rather than inside package installation: install-time scripts are
    // blocked by pnpm and must never decide whether the plugin itself installs (issue #41), but
    // merely registering the carrier must not leave the runtime forever unprepared either (issue
    // #106). The attempt is shared per process and never blocks carrier registration; readiness
    // reports its progress and the panel's prepare button remains the explicit retry path.
    void provisionElectronInBackground(
      message => ctx.logger?.info?.(`dsh-builtin-browser: ${message}`),
    ).then(result => {
      if ((result.status === 'ready' || result.status === 'present') && adoptedCarrier instanceof RemoteElectronViewHost) {
        adoptedCarrier.refreshAvailability()
      }
    })
    ;(globalThis as unknown as Record<string, unknown>).__dshBrowserCarrier = 'standalone-electron'
    adopt(new RemoteElectronViewHost(defaultHostMainPath(), undefined, undefined, ephemeralDir),
      `will drive the standalone Electron browser window (on-demand runtime${persist ? '' : ', ephemeral profile'})`, choice)
    return
  }
  // Naming a browser is a decision about which one to use, so it also decides whether the
  // desktop sidebar may take over. Skipping discovery for an explicit choice is what makes
  // that choice real — otherwise a user who picked Chrome would silently get the sidebar,
  // and a user who picked a browser that is not installed would never see the explanation
  // written for exactly that case, because the sidebar would quietly replace it.
  if (channel !== 'chrome' && channel !== 'edge') {
    if (config.viewHost !== undefined) {
      if (adoptedCarrier !== config.viewHost) adopt(config.viewHost as ElectronBrowserViewHost, 'using the composition-provided sidebar carrier', choice)
    } else if (!(adoptedCarrier instanceof SidebarOnlyHost)) adopt(requiredSidebar(), 'using only the selected DSH sidebar', choice)
    return
  }
    const detected = detectBrowser(channel)
    if (detected === undefined) {
        const missing = new MissingSystemBrowserHost(channel, searchSummary(channel))
        adopt(settings.get().browser.systemProfile === 'user' ? new PreferredBrowserViewHost(channel, missing) : missing,
          `the selected ${channel} is not installed — commands will explain how to fix it`)
    } else {
      // Same profile root as settings-store, history-store and desktop-bridge-host: the
      // `?.dsh` component used to be missing HERE only, so a desktop launched from a
      // shortcut (no DSH_HOME in the environment) put its browser profile in
      // `%USERPROFILE%\dsh-builtin-browser-host\` while its settings and history lived in
      // `~/.dsh/dsh-builtin-browser-host/` — two half-profiles that never met, and a
      // settings panel whose switches appeared not to apply.
      const home = dshHome()
      // Login state lives in the browser profile, so the cookies setting decides where
      // that profile goes: a stable directory keeps the user signed in across restarts
      // (the point of using their own browser), while turning persistence off gets a
      // throwaway directory that is removed when the browser is released.
      const persist = settings.get().cookies.persist
      const profileRoot = join(home, BROWSER_PROFILE_DIR)
      adoptLegacyProfileRoot(profileRoot)
      const profileDir = persist
        ? join(profileRoot, `${detected.kind}-profile`)
        : join(profileRoot, ephemeralProfileName(detected.kind, randomUUID()))
      if (!persist) {
        // A process killed outright never runs its own cleanup (see ephemeral-profile.ts),
        // so the sweep happens HERE — at the only moment that can still act on a profile
        // whose owner is gone — and before this run claims a directory of its own.
        sweepAbandonedEphemeralProfiles(profileRoot, detected.kind)
        claimEphemeralProfile(profileDir)
      }
      // The headless mode rides along so a display-less host (systemd, container, SSH-only server)
      // still gets a working browser instead of "exited immediately after launch" — issue #32.
      ;(globalThis as unknown as Record<string, unknown>).__dshBrowserCarrier = 'launched-plugin-profile'
      const managed = new SystemBrowserViewHost(detected, profileDir, [], !persist ? profileDir : undefined,
        undefined, settings.get().browser.headless, () => execution.current().preferences.ui.quiet,
        undefined, { managed: true })
      adopt(settings.get().browser.systemProfile === 'user' ? new PreferredBrowserViewHost(channel, managed) : managed,
        `will drive the installed ${detected.kind} (${detected.path}${persist ? '' : ', ephemeral profile'})`)
    }
  }

  chooseCarrier()
  void nativeRegistration.ensure().catch(() => {})

  // Wired AFTER the chooser exists, because the handler re-runs it: a settings write that changes
  // `browser.channel` is a request to switch carriers, and answering `ok` without switching is the
  // one thing a caller cannot tell apart from a write that worked.
  /**
   * Expose the live-view frame endpoint on the host's web server (issue #34).
   *
   * Registered exactly like the settings route and skipped the same way when a surface has no web
   * server: a CLI session simply has no viewer, which is not a plugin-startup failure. The endpoint
   * is inert until the host turns `remoteView.enabled` on, and it refuses a request whose session the
   * plugin never handed out.
   * @param ctx - the plugin context.
   * @param settings - the settings document, for the share switch.
   */
  function installPreviewRoute(ctx: Context, settings: SettingsStore): void {
    const injectPreview = (ctx as unknown as {
      inject?: (deps: readonly string[], callback: (host: WebServerHost) => void) => void
    }).inject
    if (typeof injectPreview !== 'function') return
    try {
      injectPreview(['webServer', 'browser'], (host) => {
        markWebPanelManualNavigation(process.versions.electron === undefined)
        const browser = (ctx as unknown as { browser?: PreviewBrowser }).browser
        if (browser === undefined) return
        host.effect(() => host.webServer.register({
          kind: 'exact',
          path: PREVIEW_ROUTE,
          auth: 'required',
          handler: paired(ctx, (request, response) => handlePreviewFrame(request, response, settings, browser)),
        }, 'dsh-builtin-browser: live view frame'))
        // The Web sidebar's iframe has no handle into a cross-origin guest, so the guest is served
  // through this prefix instead: same origin, readable, injectable. See guest-route.ts.
  // The client is the authority on which surface exists in THIS shell: it either has a sidebar or not.
  // Reading settings.json from the host was unreliable (a module instance can hold a stale home), and it
  // needed a restart to take effect. A declaration rides recomposition instead.
  host.effect(() => host.webServer.register({
    kind: 'exact',
    path: SURFACE_DECL_ROUTE,
    auth: 'required',
    handler: authenticated(ctx, (request, response) => {
      readJsonBody(request).then((body) => {
        const surface = body !== null && typeof body === 'object' && (body as { surface?: unknown }).surface
        if (surface === 'panel' || surface === 'builtin') {
          (globalThis as unknown as Record<string, unknown>).__dshBrowserSurface = surface
        }
        replyJson(response, 200, { ok: true })
      }).catch(() => { replyJson(response, 200, { ok: false }) })
    }),
  }, 'dsh-builtin-browser: surface declaration'))
  // One slot the Web sidebar polls: it cannot be told through a bridge, so it asks.
  host.effect(() => host.webServer.register({
    kind: 'exact',
    path: OPEN_REQUEST_ROUTE,
    auth: 'required',
    handler: authenticated(ctx, (request, response) => {
      // 这条记录**不能被第一个轮询到的客户端消费掉**：同一进程里可能有多个 DSH 窗口/标签页
      // （人手一个、自动化又一个），先问的那个把记录清空后，另一个窗口就再也看不到这次 open，
      // 表现成「工具说打开了、我这边没打开」。所以这里不清空，只按时间过期：
      // 每个客户端各自用 sessionStorage 记住「这条处理过了」，既不重放，也不互相抢。
      if ((request.method ?? 'GET').toUpperCase() === 'POST') {
        request.resume()
        request.on('end', () => { replyJson(response, 200, { ok: true, cleared: false }) })
        return
      }
      const owner = new URLSearchParams((request.url ?? '').split('?')[1] ?? '').get('session') ?? undefined
      rememberPanelHost(request.headers.host, owner)
      const last = getLastOpen()
      const fresh = last !== undefined && Date.now() - last.at <= OPEN_REQUEST_TTL_MS ? last : undefined
      const selectedChannel = settings.get().browser.channel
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
  }, 'dsh-builtin-browser: open request slot'))
  // guest 代理由根行注册（见 src/web-guest.ts）：web 上 Electron 行可能被关闭。
  // The list the panel needs before it can build a frame URL at all: session ids only.
        host.effect(() => host.webServer.register({
          kind: 'exact',
          path: PREVIEW_SESSIONS_ROUTE,
          auth: 'required',
          handler: paired(ctx, (request, response) => handlePreviewSessions(request, response, settings, browser)),
        }, 'dsh-builtin-browser: live view sessions'))      })
    } catch {
      // No web server on this surface: watching is simply unavailable, and nothing else changes.
    }
  }

  /**
   * Expose the bridge's install state on the host's web server, for the settings panel.
   *
   * Separate from the live-view routes because it needs no browser service: it reads the install
   * tree, which is on disk and independent of any carrier. A surface without a web server skips it,
   * exactly like the other two.
   * @param ctx - the plugin context.
   */
  /** Where the panel asks to install or remove the bridge (the path is declared in browser-policy). */
  let bridgeActionRunning = false

  /**
   * Prepare external maintenance while Desktop remains open, or execute file maintenance from
   * an independent local host after Desktop has exited.
   * @param request - the incoming request (POST, JSON body `{action, prepare?}`).
   * @param response - the response to write.
   */
  async function handleBridgeAction(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'POST') { replyJson(response, 405, { error: 'method-not-allowed' }); return }
    // Both creating a local launcher and changing installation files require write admission.
    if (!sameOrigin(request, true)) { replyJson(response, 403, { error: 'not-same-origin' }); return }
    if (!isDirectLoopback(request)) { replyJson(response, 403, { error: 'local-request-required' }); return }
    let action: unknown
    let preparationOnly = false
    try {
      const input = await readJsonBody<{ action?: unknown; prepare?: unknown }>(request)
      action = input.action
      if (input.prepare !== undefined && typeof input.prepare !== 'boolean') throw new Error('prepare must be a boolean')
      preparationOnly = input.prepare === true
    } catch (error) {
      replyJson(response, 400, { ok: false, error: `unreadable body: ${String(error)}` })
      return
    }
    if (action !== 'install' && action !== 'uninstall') {
      replyJson(response, 400, { ok: false, error: 'action must be "install" or "uninstall"' })
      return
    }
    const root = findDesktopInstall()
    if (root === undefined) {
      // Nothing to patch: say so instead of running an installer against a guess. A third-party
      // shell is named as such so the refusal is not mistaken for a missing install.
      const shell = detectDesktopShell({ preferredBrowser: settings.get().browser.channel })
      replyJson(response, 409, { ok: false, error: shell.kind === 'none' ? 'no DSH Desktop install was found on this machine' : `not patchable: ${shell.reason}`, shell,
        maintenance: planMaintenance(hostProfile({ shell }), action === 'install' ? 'install' : 'remove') })
      return
    }
    if (bridgeActionRunning) {
      replyJson(response, 409, { ok: false, error: 'bridge-action-in-progress' })
      return
    }
    const active = readAutomaticMaintenance()
    if (!preparationOnly && active !== undefined && !['completed', 'failed', 'cancelled'].includes(active.phase)) {
      replyJson(response, 409, { ok: false, error: 'an automatic bridge maintenance job is in progress' })
      return
    }
    bridgeActionRunning = true
    try {
      if (preparationOnly) {
        const result = await prepareBridgeMaintenance(action, root)
        replyJson(response, 200, { ...result, action })
        return
      }
      const result = await runWithManualBridgePreference(action, patch => settings.update(patch), () => runBridgeAction(action, root))
      replyJson(response, 200, { ...result, action })
    } catch (error) {
      if (preparationOnly) {
        replyJson(response, 500, { ok: false, error: `could not prepare bridge maintenance: ${String(error)}` })
        return
      }
      replyJson(response, 500, { ok: false, error: String(error instanceof Error ? error.message : error) })
    } finally {
      bridgeActionRunning = false
    }
  }

  function installBridgeStatusRoute(ctx: Context): void {
    const injectStatus = (ctx as unknown as {
      inject?: (deps: readonly string[], callback: (host: WebServerHost) => void) => void
    }).inject
    if (typeof injectStatus !== 'function') return
    try {
      injectStatus(['webServer'], (host) => {
        const hostPatchMaintenance = createHostPatchMaintenance({
          modules: () => servedClientModules(ctx.get('clientModules')),
          desktop: () => process.versions.electron !== undefined,
          tauri: () => runningTauriRuntime()?.runtime,
          host: () => hostProfile({
            shell: detectDesktopShell({ preferredBrowser: settings.get().browser.channel }),
            web: process.versions.electron === undefined && runningTauriRuntime() === undefined,
          }),
        })
        host.effect(() => host.webServer.register({
          kind: 'exact', path: HOST_PATCH_ROUTE, auth: 'required',
          handler: authenticated(ctx, hostPatchMaintenance),
        }, 'dsh-builtin-browser: Web host patch maintenance'))
        const automaticMaintenance = createAutomaticMaintenanceHandler({
          supported: () => automaticMaintenanceSupported(),
          // Windows quits through the Desktop's own menu, opened by the panel; macOS through its Quit Apple event.
          quit: () => process.platform === 'win32' ? 'menu' : 'self',
          busy: () => bridgeActionRunning,
          read: () => readAutomaticMaintenance(),
          commit: async id => { await commitAutomaticMaintenance(id) },
          start: async (action, options) => {
            const root = findDesktopInstall()
            if (root === undefined) throw new Error(`no verified DSH Desktop installation was found: ${detectDesktopShell().reason}`)
            return await runWithManualBridgePreference('install', patch => settings.update(patch),
              async () => await startAutomaticMaintenance(action, root, options))
          },
        })
        host.effect(() => host.webServer.register({
          kind: 'exact', path: AUTOMATIC_MAINTENANCE_ROUTE, auth: 'required',
          handler: authenticated(ctx, automaticMaintenance),
        }, 'dsh-builtin-browser: explicit automatic bridge maintenance'))
        host.effect(() => host.webServer.register({
          kind: 'exact',
          path: BRIDGE_STATUS_ROUTE,
          auth: 'required',
          handler: authenticated(ctx, async (request, response) => handleBridgeStatus(request, response, undefined,
            await readHostExtensionStatus(dshHome()), undefined, undefined, settings.get().browser.channel)),
        }, 'dsh-builtin-browser: bridge status'))
        // The panel prepares a launcher without changing the running Desktop. Direct local
        // maintenance remains available once Desktop has exited.
        host.effect(() => host.webServer.register({
          kind: 'exact',
          path: BRIDGE_ACTION_ROUTE,
          auth: 'required',
          handler: authenticated(ctx, (request, response) => handleBridgeAction(request, response)),
        }, 'dsh-builtin-browser: bridge action'))
      })
    } catch {
      // No web server: the panel is unreachable, and the installer stays the interface.
    }
  }

  installSettingsRoute(ctx, settings, () => { chooseCarrier() }, origin => {
    const provider = referenceProvider
    if (provider === undefined) return Promise.resolve({ state: 'carrier-unavailable', detail: 'no browser carrier is registered' })
    return provider.inspectCookiesForOrigin(origin)
  })

  // Bridge maintenance is explicit and requires DSH Desktop to be closed. Loading a provider
  // never starts an installer, including with an older settings file's bridge.autoInstall=true.

  /**
   * Expose readiness — "can the browser serve a call right now" — for the settings panel.
   *
   * The panel had switches for every behaviour and no answer to the one question a new install
   * raises: the bundled runtime is downloaded on first need (issue #41 moved it out of `postinstall`
   * for good reasons), so for the first minute of a fresh install the honest state is "preparing",
   * and until this route existed that state was a log line no panel could read. Both readings are
   * cheap and side-effect free: a path probe for the runtime, an install-tree inspection for the
   * bridge — the same two the launch path and the bridge-status route already use.
   *
   * Skipped, like its siblings, on a surface with no web server: a CLI has no panel to show it to.
   * @param ctx - the plugin context.
   * @param settings - the settings document, for the channel being honoured.
   */
  function installRuntimeStatusRoute(ctx: Context, settings: SettingsStore): void {
    const injectRuntime = (ctx as unknown as {
      inject?: (deps: readonly string[], callback: (host: WebServerHost) => void) => void
    }).inject
    if (typeof injectRuntime !== 'function') return
    let carrierRefresh: Promise<void> | undefined
    let carrierRefreshAt = 0
    const deps = {
      report: async () => {
        const mainExtension = await readHostExtensionStatus(dshHome())
        return { ...await readRuntimeStatus({
          nativeHostRegistration: () => Object.fromEntries(registrationStatus),
          channel: () => settings.get().browser.channel,
          systemProfile: () => settings.get().browser.systemProfile,
          extensionConnection: () => isPreferredCarrier(adoptedCarrier) ? {
            ...adoptedCarrier.connectionStatus(), install: extensionInstallHelp(adoptedCarrier.browser), registration: registrationStatus.get(adoptedCarrier.browser),
          } : undefined,
          carrierHistory: () => carrierHistory.map(entry => entry.reason),
          selectedCarrier: () => adoptedCarrier instanceof DesktopBridgeViewHost || adoptedCarrier instanceof SidebarOnlyHost ? 'sidebar'
            : adoptedCarrier instanceof PreferredBrowserViewHost ? adoptedCarrier.activeCarrier()
            : adoptedCarrier instanceof ExtensionBrowserViewHost ? 'extension'
            : adoptedCarrier instanceof SystemBrowserViewHost ? 'system'
            : adoptedCarrier instanceof RemoteElectronViewHost ? 'bundled'
            : 'bundled',
          fallbackReason: () => adoptedCarrier instanceof PreferredBrowserViewHost ? adoptedCarrier.fallbackReason : undefined,
          systemConnection: () => adoptedCarrier instanceof PreferredBrowserViewHost ? adoptedCarrier.fallback.connectionStatus?.() : adoptedCarrier instanceof SystemBrowserViewHost ? adoptedCarrier.connectionStatus() : undefined,
          hasBinary: hasElectronRuntime,
          provision: provisionSnapshot,
          bridgeError: () => DesktopBridgeViewHost.compatibilityError(),
          shell: () => detectDesktopShell({ preferredBrowser: settings.get().browser.channel }),
          bridge: () => {
            const root = findDesktopInstall()
            return root === undefined ? undefined : readBridgeStatus(root, mainExtension)
          },
          // Installed is not running: the install tree survives a reboot, the endpoint does not. Both
          // readings are cheap and side-effect free — a file read and a signal-0 pid check.
          endpoint: () => readBridgeEndpoint(),
        }), carrierRefreshPending: carrierRefresh !== undefined }
      },
      // `force` is what makes the panel's retry button mean anything: without it the answer would be
      // the settled failure the user is trying to replace. An attempt still running is joined.
      provision: () => {
        void provisionElectronInBackground(
          message => ctx.logger?.info?.(`dsh-builtin-browser: ${message}`),
          undefined,
          { force: true },
        ).then(() => {
          if (adoptedCarrier instanceof RemoteElectronViewHost) adoptedCarrier.refreshAvailability()
        })
        return provisionSnapshot()
      },
    }
    try {
      injectRuntime(['webServer'], (host) => {
        host.effect(() => host.webServer.register({ kind: 'exact', path: EXTENSION_INSTALL_ROUTE, auth: 'required', handler: authenticated(ctx, async (request, response) => {
          if (request.method !== 'POST') { response.writeHead(405); response.end(); return }
          if (!sameOrigin(request, true)) { response.writeHead(403); response.end(); return }
          try {
            const browser = settings.get().browser.channel === 'chrome' ? 'chrome' : 'edge'
            if (isPreferredCarrier(adoptedCarrier)) await adoptedCarrier.refreshStatus()
            const connected = isPreferredCarrier(adoptedCarrier) ? adoptedCarrier.connectionStatus().connected : await probeExtension(browser)
            const result = await installExtension(browser, connected)
            response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(result))
          } catch (error) { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ ok: false, detail: String(error) })) }
        }) }, 'dsh-builtin-browser: install extension'))
        host.effect(() => host.webServer.register({
          kind: 'exact',
          path: RUNTIME_STATUS_ROUTE,
          auth: 'required',
          handler: authenticated(ctx, async (request, response) => {
            if (request.method === 'GET' && isPreferredCarrier(adoptedCarrier)) {
              // Rate-limit the kicks: without a gap a dead relay chains one slow refresh into the
              // next poll forever — the pending flag would never let the panel stop polling. The
              // panel's explicit recheck (`?refresh=1`) asks for a live reading and skips the gap.
              const forced = request.url?.includes('refresh=1') === true
              if (!carrierRefresh && (forced || Date.now() - carrierRefreshAt >= CARRIER_REFRESH_MIN_INTERVAL_MS)) {
                carrierRefreshAt = Date.now()
                carrierRefresh = kickStatusRefresh(adoptedCarrier)?.finally(() => { carrierRefresh = undefined })
              }
            }
            await handleRuntimeStatus(request, response, deps)
          }),
        }, 'dsh-builtin-browser: runtime status'))
        host.effect(() => host.webServer.register({
          kind: 'exact',
          path: RUNTIME_PROVISION_ROUTE,
          auth: 'required',
          handler: authenticated(ctx, (request, response) => handleRuntimeProvision(request, response, deps)),
        }, 'dsh-builtin-browser: runtime provision'))
        host.effect(() => host.webServer.register({
          kind: 'exact',
          path: COMPAT_REPORT_ROUTE,
          auth: 'required',
          handler: authenticated(ctx, (request, response) => handleCompatReport(request, response, {
            pluginVersion: PLUGIN_VERSION,
            collect: options => collectCompatibilityFacts({
              ...options,
              ...process.versions.electron === undefined ? {
                web: true,
                webPanelPresent: true,
                webPatchable: (() => {
                  try {
                    const directory = servedSidebarPackage(servedClientModules(ctx.get('clientModules')))
                    accessSync(join(directory, 'lib/client.js'), constants.W_OK)
                    return true
                  } catch { return false }
                })(),
              } : {},
            }),
          })),
        }, 'dsh-builtin-browser: compatibility report'))
        host.effect(() => host.webServer.register({
          kind: 'exact',
          path: AUDIT_ROUTE,
          auth: 'required',
          handler: authenticated(ctx, (request, response) => handleAudit(request, response)),
        }, 'dsh-builtin-browser: browser audit'))
      })
    } catch {
      // No web server: the panel is unreachable, and the readiness report has no reader.
    }
  }

  /**
   * Expose the shared start-page shortcut list on the host's web server.
   *
   * The sidebar edits the section through the settings RPC; this face exists for a
   * caller that has no sidebar — an agent, a script, or a verification run — and it
   * writes the SAME section through `ctx.settings`, so both paths see one list.
   * @param host - the plugin context.
   */
  function installShortcutRoutes(host: Context): void {
    const injectRoutes = (host as unknown as {
      inject?: (deps: readonly string[], callback: (scope: WebServerHost) => void) => void
    }).inject
    if (typeof injectRoutes !== 'function') return
    const store = createShortcutStore(() => (host as unknown as {
      get?: (name: string) => ShortcutSettings | undefined
    }).get?.('settings'))
    const handlers = createShortcutRouteHandlers(store)
    try {
      injectRoutes(['webServer'], (scope) => {
        const routes: readonly (readonly [string, BrowserHttpHandler, string])[] = [
          [SHORTCUTS_ROUTE, handlers.list, 'dsh-builtin-browser: start-page shortcuts'],
          [SHORTCUT_ADD_ROUTE, handlers.add, 'dsh-builtin-browser: start-page shortcut add'],
          [SHORTCUT_REMOVE_ROUTE, handlers.remove, 'dsh-builtin-browser: start-page shortcut remove'],
        ]
        for (const [path, handler, label] of routes) {
          scope.effect(() => scope.webServer.register({
            kind: 'exact',
            path,
            auth: 'required',
            handler: authenticated(host, handler),
          }, label))
        }
      })
    } catch {
      // No web server: the shortcut seam stays available to the agent tool.
    }
  }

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
  function installReferenceRoutes(
    ctx: Context,
    service: ReturnType<typeof createReferenceService>,
    carrier: () => BrowserReferenceCarrier,
    queue: DeliveryQueue,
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
            // 客户端产物的版本指纹：内容变了，浏览器就应换到新 bundle。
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
              } catch { /* 读不到就试下一个候选路径 */ }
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
            replyJson(response, 200, { ok: true, entry: referenceProvider?.referenceStatus() ?? null })
          }),
        }, 'dsh-builtin-browser: reference entry status'))
      })
    } catch {
      // No web server: capture stays available through the agent tools.
    }
  }

  /**
   * Re-run the carrier choice when the settings FILE changes on disk.
   *
   * The route above covers a write through the panel. It does not cover a person editing
   * `settings.json` by hand — and that is how `browser.channel` gets changed when the panel is
   * unreachable or the user prefers the file. Measured: the document said `sidebar` and the plugin
   * kept driving the self-hosted window built for the previous choice, because nothing re-read it.
   *
   * Change detection is on carrier settings, not the mtime: a poll that re-chose the carrier on
   * every unrelated save would tear down and rebuild a working browser session for a switch that
   * cannot affect it. mtime is only the cheap trigger to go and look.
   */
  const watchSettingsFile = (): void => {
    const file = settingsPath()
    let lastMtime = 0
    try { lastMtime = statSync(file).mtimeMs } catch { /* not written yet */ }
    const timer = setInterval(() => {
      if (disposed) { clearInterval(timer); return }
      let mtime = 0
      try { mtime = statSync(file).mtimeMs } catch { return }
      if (mtime === lastMtime) return
      lastMtime = mtime
      if (carrierSettingsKey(settings.get()) === chosenSettingsKey) return
      ctx.logger?.info?.('dsh-builtin-browser: carrier settings changed on disk, re-choosing the carrier')
      chooseCarrier()
    }, 5_000)
    // Unref-ed so a poll never holds the process open.
    timer.unref?.()
    ctx.effect(() => () => { clearInterval(timer) }, "dsh-builtin-browser: settings file watch")
  }
  watchSettingsFile()
  installPreviewRoute(ctx, settings)
  installBridgeStatusRoute(ctx)
  installRuntimeStatusRoute(ctx, settings)
  // One service for the panel's routes; the tool layer builds its own over the same store file.
  const referenceService = createReferenceService(ctx.browser, {
    sourceReady: async owner => { (await DesktopBridgeViewHost.discover(`session-${owner}`))?.dispose() },
    sourceSession: (owner, pageId) => ctx.browser.bindPanelPage(`session-${owner}`, pageId),
    // A visible-region snapshot is a read: the clipped CDP path never presents
    // the conversation, raises a window or moves the pointer.
    visibleCapture: async (sessionId, clip, signal) => {
      const shot = await ctx.browser.screenshot(sessionWireId(resolveSessionHandle(sessionId)), { clip, format: 'png' }, signal)
      return { dataUrl: shot.dataUrl, mime: 'image/png' }
    },
  })
  const referenceCarrier = (): BrowserReferenceCarrier => {
    const channel = settings.get().browser.channel
    return channel === 'chrome' || channel === 'edge' ? channel : 'sidebar'
  }

  /**
   * The durable hand-off. A capture is frozen into the queue with the FULL
   * snapshot, so the client can restore a draft after the page closed or DSH
   * restarted without asking the browser for anything (§12.2).
   */
  const deliveryQueue = createDeliveryQueue()
  installReferenceRoutes(ctx, referenceService, referenceCarrier, deliveryQueue)
  installShortcutRoutes(ctx)

  /** Short, stable, non-sensitive codes for the page notice when an enqueue fails. */
  type PrepareFailure = 'browser-session-id-required' | 'delivery-enqueue-failed'

  /** Freeze a captured reference for its owning conversation. */
  const prepareCaptured = (
    reference: BrowserReference | undefined,
    failures: readonly { readonly kind: string; readonly reason: string }[],
    onFailure?: (code: PrepareFailure) => void,
  ): boolean => {
    if (reference === undefined) return false
    // `resolveReferenceOwner` falls back to `browser:<uuid>` when no real DSH
    // conversation id can be read. queue.prepare would "succeed" under that
    // id, but the client polls with the REAL session id and can never match it,
    // so the card silently never appears. Refuse the enqueue instead of
    // reporting a success that cannot be delivered, and let the page ask the
    // human to retry once the session is ready.
    if ((reference.owner.sessionId ?? '').startsWith('browser:')) {
      process.stderr.write('[dsh-browser] reference delivery refused: browser-session-id-required\n')
      onFailure?.('browser-session-id-required')
      return false
    }
    try {
      deliveryQueue.prepare(reference, {
        failures: failures.map(failure => ({
          kind: (failure.kind === 'text' || failure.kind === 'image' || failure.kind === 'table'
            ? failure.kind : 'reference') as 'text' | 'image' | 'table' | 'reference',
          reason: failure.reason,
        })),
      })
      return true
    } catch (error) {
      process.stderr.write(`[dsh-browser] reference delivery prepare failed: ${String(error)}\n`)
      onFailure?.('delivery-enqueue-failed')
      return false
    }
  }

  // The production draft adapter. `insertIntoDraft` used to answer
  // `draft-adapter-unavailable` because nothing ever registered one; now it
  // freezes the reference into the durable queue. The CLIENT decides when the
  // draft and assets are actually saved — only its ACK marks the delivery
  // acknowledged, never this enqueue (§12.1).
  //
  // NOTE: installReferenceRoutes always receives the queue, so `/reference/insert`
  // takes the `queue.prepare` branch and `insertIntoDraft` (hence this adapter)
  // is not reached in production. It is kept as the fallback for a caller that
  // constructs the routes WITHOUT a queue; removing it would make that path
  // silently lose the capture.
  referenceService.setDraftAdapter({
    insertReference: async (reference) => {
      const current = deliveryQueue.get(reference.referenceId)
      if (current?.state === 'removed') return { applied: false, reason: 'reference-was-removed' }
      // Only enqueue a capture that has no delivery yet, and HONOUR the result:
      // an unready session or a failed prepare must not report `applied: true`
      // for a card the client can never poll.
      if (current === undefined && !prepareCaptured(reference, [])) {
        return { applied: false, reason: 'delivery-enqueue-failed' }
      }
      return { applied: true }
    },
  })

  /**
   * The one sentence the page shows when a capture produced no reference.
   *
   * Ordered from most actionable to least: the reader is told what to DO, not
   * which internal step failed.
   */
  const captureRefusalText = (failures: readonly { readonly reason: string }[]): string => {
    const copy = referenceCaptureMessages
    for (const failure of failures) {
      const reason = failure.reason
      const exact = copy[reason]
      if (exact !== undefined) return exact
      // Machine-coded reasons carry a detail suffix. A reader still deserves an
      // actionable sentence instead of the generic fallback.
      if (reason.startsWith('capture-failed:')) return referenceCaptureErrors.captureFailed
      if (reason.startsWith('store-refused:')) return referenceCaptureErrors.storeRefused
      if (reason.startsWith('frame-capture-refused:')) return copy['frame-capture-refused']
      if (reason.startsWith('cell-image:')) return referenceCaptureErrors.imageUnreadable
      if (reason.startsWith('image-')) return referenceCaptureErrors.imageFailed
    }
    return copy['capture-refused']
  }

  // The self-hosted Electron host reports a right-click or a floating-button
  // press as a user action. Register the one handler that turns it into a
  // capture; the disposer keeps a plugin reload from leaving a stale closure.
  //
  // R01: `action.windowId` is `browser:<uuid>` — a BROWSER session / view, not a
  // DSH conversation. The real conversation id comes from `readSessionId(ctx)`
  // above (the same `ctx.get('agents').list()` the desktop host uses). Both are
  // recorded separately, and the owner is fixed at capture time, so switching
  // to another conversation later cannot move this reference.
  const disposeReferenceAction = setReferenceCaptureActionHandler(async action => {
    // Re-read: the agent list is empty while the plugin applies, so the id captured
    // at apply time can be missing exactly when the first capture arrives.
    const owner = resolveReferenceOwner(readSessionId(ctx) ?? sessionId, action.windowId)
    const outcome = await referenceService.capture({
      sessionId: owner.sessionId,
      browserSessionId: owner.browserSessionId,
      origin: 'user-selection',
      entry: action.entry,
      carrier: referenceCarrier(),
      ...action.frameSelector !== undefined ? { frameSelector: action.frameSelector } : {},
      ...action.target !== undefined ? { target: action.target } : {},
      ...action.comment !== undefined ? { comment: action.comment } : {},
      // The bar froze the WHOLE capture before its comment field took focus.
      // Only when that is missing (an older page script, a context-menu entry)
      // do we fall back to locating the frozen wording.
      ...action.capture !== undefined
        ? { frozenCapture: action.capture }
        : action.selectionText !== undefined && action.selectionText !== ''
          ? { excerptText: action.selectionText }
          : {},
    })
    if (outcome.reference === undefined) {
      process.stderr.write(`[dsh-browser] reference capture refused: ${outcome.failures.map(item => item.reason).join(', ')}\n`)
      // A refusal that is only logged looks like a dead button. Say it in the
      // page, where the click happened. `notify` MUST NOT be allowed to reject:
      // the provider's pump treats a thrown notification as an unreachable page
      // and retires the sidebar the human is still looking at after 5 strikes.
      try {
        await referenceService.notify(owner.browserSessionId, captureRefusalText(outcome.failures))
      } catch {
        // Best effort: the capture is already decided; a page that cannot be
        // notified must never escalate into tearing down the live sidebar.
      }
      return
    }
    let prepareFailure: PrepareFailure = 'delivery-enqueue-failed'
    if (!prepareCaptured(outcome.reference, outcome.failures, code => { prepareFailure = code })) {
      // The reference was saved but never entered the delivery queue. Without
      // this notice the button looks successful and no card EVER appears. The
      // code is short, stable and non-sensitive (no stack trace, no path).
      try {
        await referenceService.notify(owner.browserSessionId,
          `当前会话还没准备好，请稍后重新添加这条引用。（错误码：${prepareFailure}）`)
      } catch {
        // Same as above: a failing notice must not reach the provider's pump.
      }
    }
  })
  ctx.effect(() => disposeReferenceAction, 'dsh-builtin-browser: reference action handler')
  ctx.effect(() => () => deliveryQueue.dispose(), 'dsh-builtin-browser: reference delivery queue')
}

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
interface PreviewBrowser {
  exists(session: string): boolean
  capturePassive(session: string, signal?: AbortSignal): Promise<{ readonly dataUrl: string }>
  watchableSessions?(): readonly string[]
}

/** Bind the host's signed browser-session authentication to a plugin route. */
function authenticated(ctx: Context, handler: BrowserHttpHandler): BrowserHttpHandler {
  return authenticatedRoute(() => {
    const surface = ctx as unknown as { get(name: string): BrowserConnection | undefined }
    return surface.get('connection')
  }, handler)
}

function paired(ctx: Context, handler: BrowserHttpHandler): BrowserHttpHandler {
  return pairedRoute(() => {
    const surface = ctx as unknown as { get(name: string): BrowserPairingConnection | undefined }
    return surface.get('connection')
  }, handler)
}

/** The host web-server surface this plugin uses, described structurally. */
interface WebServerHost {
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
function installSettingsRoute(
  ctx: Context,
  settings: SettingsStore,
  onChannelChange?: () => void,
  inspectCarrierCookies?: (origin: string) => Promise<import('./cookie-inspection.ts').CarrierCookieInspection>,
): void {
  const inject = (ctx as unknown as {
    inject?: (deps: readonly string[], callback: (host: WebServerHost) => void) => void
  }).inject
  if (typeof inject !== 'function') return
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
        handler: authenticated(ctx, (request, response) => handleCredentialsRequest(request, response)),
      }, 'dsh-builtin-browser: credentials'))
      host.effect(() => host.webServer.register({
        kind: 'exact',
        path: COOKIE_STATUS_ROUTE,
        auth: 'required',
        handler: authenticated(ctx, (request, response) => handleCookieStatusRequest(request, response, undefined, inspectCarrierCookies)),
      }, 'dsh-builtin-browser: cookie status'))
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
async function handleSettingsRequest(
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
