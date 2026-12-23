/** Authenticated explicit maintenance protocol; older hosts cannot mistake it for direct install. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { sameOrigin } from '../host/origin-admission.ts'
import { isDirectLoopback } from '../host/authenticated-route.ts'
import { replyJson } from '../host/json-reply.ts'
import { readJsonBody } from '../host/http-body.ts'
import { automaticMaintenanceSupported, commitAutomaticMaintenance, maintenanceRetryableLive, readAutomaticMaintenance, startAutomaticMaintenance, startTauriAutomaticMaintenance, type AutomaticMaintenanceJob, type AutomaticMaintenanceOptions } from './automatic-maintenance.ts'
import { detectDesktopShell, findDesktopInstall } from './bridge-status.ts'
import { automaticMaintenanceTauriTarget } from './maintenance-target.ts'
import { runWithManualBridgePreference } from './bridge-auto.ts'

import { AUTOMATIC_MAINTENANCE_ROUTE } from '../../assets/browser-policy.mjs'
export { AUTOMATIC_MAINTENANCE_ROUTE }
export interface AutomaticMaintenanceRouteDeps {
  readonly supported: () => boolean
  /** How Desktop is asked to quit: `menu` waits for the panel to open the native menu, `self` needs nothing from it. */
  readonly quit?: () => 'menu' | 'self'
  readonly read: () => AutomaticMaintenanceJob | undefined
  readonly start: (action: 'reinstall' | 'uninstall', options?: AutomaticMaintenanceOptions) => Promise<AutomaticMaintenanceJob>
  /** Commit only after the accepted response has been flushed to the client. */
  readonly commit?: (id: string) => Promise<void>
  /** True while the legacy bridge-action route is running an installer. */
  readonly busy?: () => boolean
}

/** The live route dependencies: the running Tauri host wins over any Desktop install beside it. */
export function automaticMaintenanceRouteDeps(deps: {
  readonly busy: () => boolean
  readonly updatePreference: (patch: { readonly bridge: { readonly autoInstall: false } }) => unknown
}): AutomaticMaintenanceRouteDeps {
  return {
    supported: () => automaticMaintenanceSupported(),
    // Windows Desktop quits through its own menu; Tauri drives its HTML menu itself, and macOS uses its Quit Apple event.
    quit: () => automaticMaintenanceTauriTarget(detectDesktopShell()) !== undefined ? 'self' : process.platform === 'win32' ? 'menu' : 'self',
    busy: deps.busy,
    read: () => readAutomaticMaintenance(),
    commit: async id => { await commitAutomaticMaintenance(id) },
    start: async (action, options) => {
      const shell = detectDesktopShell()
      const tauri = automaticMaintenanceTauriTarget(shell)
      if (tauri !== undefined) {
        return await runWithManualBridgePreference(action === 'uninstall' ? 'uninstall' : 'install', deps.updatePreference,
          async () => await startTauriAutomaticMaintenance(action, tauri, options))
      }
      const root = findDesktopInstall()
      if (root === undefined) throw new Error(`no verified DSH Desktop installation was found: ${shell.reason}`)
      return await runWithManualBridgePreference(action === 'uninstall' ? 'uninstall' : 'install', deps.updatePreference,
        async () => await startAutomaticMaintenance(action, root, options))
    },
  }
}

/** Register behind the host's signed-session authentication, as with settings writes. */
export function createAutomaticMaintenanceHandler(deps: AutomaticMaintenanceRouteDeps): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  let starting = false
  return async (request, response) => {
    if (request.method !== 'GET' && request.method !== 'POST') { replyJson(response, 405, { ok: false, error: 'method-not-allowed' }); return }
    if (!sameOrigin(request, request.method === 'POST')) { replyJson(response, 403, { ok: false, error: 'not-same-origin' }); return }
    if (!isDirectLoopback(request)) { replyJson(response, 403, { ok: false, error: 'local-request-required' }); return }
    if (request.method === 'GET') {
      const job = deps.read()
      // `retryable` answers the question a cancelled or dead job leaves behind: the panel and the
      // sidebar banner turn it into "bridge not applied — retry" instead of silence.
      replyJson(response, 200, { ok: true, protocol: 1, supported: deps.supported(),
        ...job === undefined ? {} : { job, retryable: await maintenanceRetryableLive(job) } })
      return
    }
    if (!deps.supported()) { replyJson(response, 409, { ok: false, error: 'automatic bridge maintenance requires DSH Desktop on Windows or macOS' }); return }
    let action: 'reinstall' | 'uninstall'
    let locale: 'zh' | 'en' | undefined
    try {
      const value = await readJsonBody<{ action?: unknown; locale?: unknown; mode?: unknown; hostStatus?: unknown }>(request, 4096)
      if (value?.action !== 'reinstall' && value?.action !== 'uninstall') throw new Error('action must be reinstall or uninstall')
      if (value.mode !== undefined || value.hostStatus !== undefined) throw new Error('mode and hostStatus are no longer supported')
      if (value.locale !== undefined && value.locale !== 'zh' && value.locale !== 'en') throw new Error('locale must be zh or en')
      action = value.action
      locale = value.locale
    } catch (error) { replyJson(response, 400, { ok: false, error: String(error) }); return }
    if (starting || deps.busy?.() === true) { replyJson(response, 409, { ok: false, error: 'bridge maintenance is already starting' }); return }
    starting = true
    try {
      const options = { ...locale === undefined ? {} : { locale } }
      const job = await deps.start(action, Object.keys(options).length === 0 ? undefined : options)
      if (deps.commit !== undefined) {
        let fired = false
        const commitOnce = (): void => {
          if (fired) return
          fired = true
          void deps.commit?.(job.id).catch(error => { console.error('dsh-builtin-browser: bridge maintenance commit failed:', String(error)) })
        }
        // A client that refreshes or disconnects may fire `close` without `finish`; the worker
        // must be committed (or explicitly cancelled) on either path, exactly once.
        response.once('finish', commitOnce)
        response.once('close', commitOnce)
      }
      replyJson(response, 202, { ok: true, accepted: true, protocol: 1, quit: deps.quit?.() ?? 'menu', job })
    } catch (error) {
      replyJson(response, 409, { ok: false, error: String(error), ...(error instanceof Error && 'code' in error ? { code: error.code } : {}) })
    } finally { starting = false }
  }
}
