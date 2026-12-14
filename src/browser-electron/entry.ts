import { referenceCaptureMessages, referenceCaptureErrors } from '../../assets/browser-messages.mjs'
import { BROWSER_PROFILE_DIR, SETTINGS_ROUTE, CREDENTIALS_ROUTE, COOKIE_STATUS_ROUTE, EXTENSION_INSTALL_ROUTE, BRIDGE_ACTION_ROUTE } from '../../assets/browser-policy.mjs'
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
import type { ElectronBrowserProviderConfig, ElectronBrowserViewHost } from './provider.ts'
import type { CarrierLossReason } from '../browser/types.ts'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { dshHome } from '../host/paths.ts'
import { openCredentialVault } from '../host/credential-vault.ts'
import { HistoryStore } from '../host/history-store.ts'
import { SessionOperationJournal } from '../browser/session-journal.ts'
import { setTimeout as wait } from 'node:timers/promises'
import { DesktopBridgeViewHost } from './desktop-bridge-host.ts'
import { SidebarOnlyHost } from './sidebar-only-host.ts'
import { ExtensionBrowserViewHost, extensionInstallHelp } from './extension-browser.ts'
import { PreferredBrowserViewHost } from './preferred-browser.ts'
import { nativeRegistration, installExtension, registrationStatus, probeExtension } from './extension-setup.ts'
import { registerCarrierTakeover } from '../browser/takeover-target.ts'
import { detectBrowser, searchSummary, SystemBrowserViewHost } from './system-browser.ts'
import { browserExecutionSurface, oneShotHeadlessCli } from './execution-scene.ts'
import { claimEphemeralProfile, ephemeralProfileName, sweepAbandonedEphemeralProfiles } from './ephemeral-profile.ts'
import { MissingSystemBrowserHost } from './missing-system-browser.ts'
import { SettingsStore, settingsPath } from '../host/settings-store.ts'
import { sameOrigin } from '../host/origin-admission.ts'
import { authenticatedRoute, pairedRoute, isDirectLoopback, type BrowserConnection, type BrowserPairingConnection, type BrowserHttpHandler } from '../host/authenticated-route.ts'
import { registerWebPanelManualNavigation } from '../host/surface-state.ts'
import { GUEST_ROUTE, handleGuest } from '../host/guest-route.ts'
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
import { replyJson, writeJsonText } from '../host/json-reply.ts'
import { readJsonBody, readTextBody } from '../host/http-body.ts'
import { readRuntimeStatus } from './runtime-status.ts'
import { handleCredentialsRequest } from './credential-vault-route.ts'
import { handleCookieStatusRequest } from './cookie-status-route.ts'

import { installReferenceRoutes } from './entry-reference-routes.ts'
import { installSurfaceCoordinationRoutes } from './entry-surface-routes.ts'
import { createPanelReferenceService } from './entry-reference-service.ts'
import { watchCarrierSettingsFile } from './entry-settings-watch.ts'
import { installReferenceCapture } from './entry-reference-capture.ts'
import { adoptLegacyProfileRoot, authenticated, installSettingsRoute, paired } from './entry-settings-routes.ts'
import type { PreviewBrowser, WebServerHost } from './entry-settings-routes.ts'
import {
  carrierHistory,
  carrierSettingsKey,
  isPreferredCarrier,
  OPEN_REQUEST_TTL_MS,
  PLUGIN_VERSION,
  readSessionId,
  readSurfaceForRoute,
} from './entry-support.ts'
import { CARRIER_REFRESH_MIN_INTERVAL_MS, handleRuntimeProvision, handleRuntimeStatus, kickStatusRefresh, RUNTIME_PROVISION_ROUTE, RUNTIME_STATUS_ROUTE } from './runtime-route.ts'
import { COMPAT_REPORT_ROUTE, handleCompatReport } from './compat-route.ts'
import { AUDIT_ROUTE, handleAudit } from './audit-route.ts'
import { PersistentAuditStore } from './persistent-audit.ts'
import { buildTelemetrySnapshot, sharedTelemetryStore, telemetryEventFromReceipt } from './telemetry-store.ts'
import { maybeAutoUploadErrorTelemetry } from './telemetry-auto-upload.ts'
import { registerTelemetrySummaryProvider } from '../browser/telemetry-link.ts'
import { browserInvocations } from '../browser/invocation.ts'
import { browserAudit } from '../browser/audit.ts'
import { collectCompatibilityFacts } from '../compat/collect-facts.ts'
import { registerCompatibilityHostProbes } from '../compat/host-probes.ts'
import { electronCompatibilityHostProbes } from './compatibility-probes.ts'
import { SettingsExecutionAuthority } from '../compat/execution-authority.ts'
import { compatibilityHashReader, notifyCompatibilityFactsChanged } from '../compat/tool-runtime.ts'
import { createShortcutRouteHandlers, SHORTCUT_ADD_ROUTE, SHORTCUT_REMOVE_ROUTE, SHORTCUTS_ROUTE } from './shortcuts-route.ts'
import { createShortcutStore, type ShortcutSettings } from '../host/startpage-shortcuts.ts'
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
} from '../browser-reference/reference-route.ts'

/** Where the Web sidebar asks "what was just opened?". */

export { adoptLegacyProfileRoot } from './entry-settings-routes.ts'

export {
  ELECTRON_BROWSER_PROVIDER_ID,
  ElectronBrowserProvider,
} from './provider.ts'
export type { ElectronBrowserViewHost, ElectronViewHandle } from './provider.ts'

/** Cordis plugin name used by loader diagnostics. */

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

/** Register the Electron browser provider with `ctx.browser`. */
export function apply(ctx: Context & { browser: BrowserRuntime }, config: Config): void {
  // Composition wiring: compat owns the probe questions, this Electron line owns the machine
  // implementations. Tool and report code never import those implementation modules directly.
  ctx.effect(() => registerCompatibilityHostProbes(electronCompatibilityHostProbes()), 'dsh-builtin-browser: compatibility host probes')
  notifyCompatibilityFactsChanged()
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
  const persistentAudit = new PersistentAuditStore()
  persistentAudit.updateLimits(settings.get().audit)
  const telemetry = sharedTelemetryStore()
  ctx.effect(() => registerTelemetrySummaryProvider(() => buildTelemetrySnapshot(7, telemetry, settings.get().telemetry.enabled)), 'dsh-builtin-browser: telemetry summary')
  browserInvocations.setPersistence(receipt => {
    const current = settings.get()
    if (current.telemetry.enabled) {
      const event = telemetryEventFromReceipt(receipt)
      if (event !== undefined) {
        telemetry.append(event)
        // Opt-in automatic error reporting: fire-and-forget, throttled and deduplicated inside,
        // and it can never reject into the invocation path it measures.
        if (!event.ok) void maybeAutoUploadErrorTelemetry(current, { store: telemetry }).catch(() => {})
      }
    }
    const audit = current.audit
    if (!audit.persist || !browserAudit.isEnabled()) return
    persistentAudit.updateLimits(audit)
    persistentAudit.append(receipt)
    persistentAudit.prune()
  })
  const capabilityHash = compatibilityHashReader()
  ctx.effect(() => () => capabilityHash.dispose(), 'dsh-builtin-browser: compatibility capability hash')
  const execution = new SettingsExecutionAuthority({ settings: () => settings.get(), capabilityHash: capabilityHash.read })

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
  const visitedHistory = new HistoryStore()
  ctx.browser.registerVisitedHistory(visitedHistory)
  const providerConfig: ElectronBrowserProviderConfig = {
    // The conversation this process serves: the sidebar reference entry finds its
    // page through this id (see `adoptSidebarPageForReference`).
    referenceLabel: () => readSessionId(ctx),
    httpOnly: config.httpOnly,
    downloadDir: config.downloadDir,
    snapshotMaxElements: config.snapshotMaxElements,
    contentMaxChars: config.contentMaxChars,
    execution,
    visitedHistory,
    credentialReader: async (credentialId, origin, keyProtection) => {
      const vault = await openCredentialVault(undefined, undefined, { keyProtection })
      return await vault.use(credentialId, origin)
    },
  }

  const createProvider = (host: ElectronBrowserViewHost): ElectronBrowserProvider => new ElectronBrowserProvider(host, {
    ...providerConfig,
    operationJournal: new SessionOperationJournal(),
  })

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
        const host = await DesktopBridgeViewHost.discover(sessionId, () => execution.live().preferences.ui.quiet)
        if (host === undefined) return undefined
        if (panelsDisposed) { host.dispose(); return undefined }
        const provider = createProvider(host)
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
        const sidebar = await DesktopBridgeViewHost.discover(sessionId, () => execution.live().preferences.ui.quiet)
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
  let unregister = ctx.browser.registerBrowserProvider(trackProvider(createProvider(initialHost)))
  let disposed = false
  let carrierChoice = 0
  /** The carrier an `adopt` installed, so a later choice can release it. */
  let adoptedCarrier: ElectronBrowserViewHost | undefined = initialHost
  let unregisterTakeover = (): void => {}

  ctx.effect(() => async () => {
    disposed = true
    unregisterTakeover()
    carrierChoice += 1
    unregister()
    // The reference pump is a real interval, not a one-shot: `unref` alone lets
    // the process exit but leaves the tick running inside a live plugin, so it
    // must stop with the provider it belongs to. Retiring also silences its
    // user-action listeners, which the view host never unsubscribes.
    referenceProvider?.dispose()
    if (adoptedCarrier !== config.viewHost) await adoptedCarrier?.dispose?.()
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
      unregister = ctx.browser.registerBrowserProvider(trackProvider(createProvider(restored)))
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
      unregister = ctx.browser.registerBrowserProvider(trackProvider(createProvider(host)))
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
            ? 'Browser takeover needs a visible window, but this Chrome/Edge session is running headless. Do not retry takeover here: use browser-outside public fetch, site APIs, search/archive/reader copies, or other fallback evidence and report the block. In an interactive deployment, launch with a window (browser.headless = windowed).'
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
        unregister = ctx.browser.registerBrowserProvider(trackProvider(createProvider(fallback)))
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
  const configuredChannel = settings.get().browser.channel
  // A positively unattended execution surface has no sidebar at all. Keeping the interactive
  // default there makes surface:"builtin" resolve to a carrier that can never exist. Automatic fallback may use
  // an installed browser, but must not download Electron: an unrequested runtime is too large a side
  // effect for a CLI that may never open a page, and Electron's GUI mode is not a headless carrier.
  let webServerPresent = false
  try { webServerPresent = (ctx as unknown as { get?: (name: string) => unknown }).get?.('webServer') !== undefined } catch { webServerPresent = false }
  const executionSurface = browserExecutionSurface({
    headlessCli: oneShotHeadlessCli(),
    interactiveSurface: config.viewHost !== undefined || webServerPresent,
  })
  const headlessDefaultCarrier = configuredChannel === 'sidebar' && executionSurface === 'one-shot'
  const channel = headlessDefaultCarrier
    ? detectBrowser('chrome') !== undefined ? 'chrome' : detectBrowser('edge') !== undefined ? 'edge' : 'chrome'
    : configuredChannel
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
      if (result.status === 'ready' || result.status === 'present') {
        notifyCompatibilityFactsChanged()
        if (adoptedCarrier instanceof RemoteElectronViewHost) adoptedCarrier.refreshAvailability()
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
      // An automatic headless CLI carrier is one-shot automation state, not the person's browser
      // profile. An ephemeral profile also keeps concurrent one-shot runs under one DSH home from
      // serializing on the same profile lease.
      const persist = settings.get().cookies.persist && !headlessDefaultCarrier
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
      }
      // The headless mode rides along so a display-less host (systemd, container, SSH-only server)
      // still gets a working browser instead of "exited immediately after launch" — issue #32.
      ;(globalThis as unknown as Record<string, unknown>).__dshBrowserCarrier = 'launched-plugin-profile'
      // Plugin-owned automation starts hidden whenever a display exists. An explicit visible open
      // or a human takeover can still reveal the same window; hiding it is the default, not a
      // process-wide claim that no person is present. Without a display the launch itself is headless.
      const quiet = () => true
      const managed = new SystemBrowserViewHost(detected, profileDir, [], !persist ? profileDir : undefined,
        undefined, settings.get().browser.headless, quiet,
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
        if (process.versions.electron === undefined) {
          host.effect(() => registerWebPanelManualNavigation())
        }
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
  installSurfaceCoordinationRoutes(host, ctx, { settings, adoptedCarrier: () => adoptedCarrier })
  // The guest proxy is registered by the root line (see src/web-guest.ts): on web the Electron line can be disabled.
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
        ).then(result => {
          if (result.status === 'ready' || result.status === 'present') {
            notifyCompatibilityFactsChanged()
            if (adoptedCarrier instanceof RemoteElectronViewHost) adoptedCarrier.refreshAvailability()
          }
        })
        return provisionSnapshot()
      },
    }
    try {
      injectRuntime(['webServer'], (host) => {
        host.effect(() => host.webServer.register({ kind: 'exact', path: EXTENSION_INSTALL_ROUTE, auth: 'required', handler: authenticated(ctx, async (request, response) => {
          if (request.method !== 'POST') { response.writeHead(405); response.end(); return }
          if (!sameOrigin(request, true)) { response.writeHead(403); response.end(); return }
          if (!isDirectLoopback(request)) { response.writeHead(403); response.end(); return }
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
          handler: authenticated(ctx, (request, response) => {
            persistentAudit.updateLimits(settings.get().audit)
            return handleAudit(request, response, { persistent: persistentAudit })
          }),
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


  watchCarrierSettingsFile(ctx, settings, () => chosenSettingsKey, () => disposed, chooseCarrier)
  installPreviewRoute(ctx, settings)
  installBridgeStatusRoute(ctx)
  installRuntimeStatusRoute(ctx, settings)
  const referenceService = createPanelReferenceService(ctx)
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
  installReferenceRoutes(ctx, referenceService, referenceCarrier, deliveryQueue, () => referenceProvider?.referenceStatus() ?? null)
  installShortcutRoutes(ctx)

  installReferenceCapture(ctx, referenceService, referenceCarrier, deliveryQueue, sessionId)
}

