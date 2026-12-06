import type { BrowserSettings } from '../browser/settings.ts'
import { RUNTIME_PREFERENCES_SCHEMA, type RuntimePreferencesSnapshot } from './contracts.ts'
import { factHash } from './fact-utils.ts'

export function compileRuntimePreferencesSnapshot(settings: BrowserSettings, createdAt = new Date().toISOString()): RuntimePreferencesSnapshot {
  const history = Object.freeze({
    enabled: settings.history.enabled,
    maxEntries: settings.history.maxEntries,
    maxAgeDays: settings.history.maxAgeDays,
  })
  const ui = Object.freeze({
    autoExpandOnce: settings.ui.autoExpandOnce,
    closeWithSession: settings.ui.closeWithSession,
    virtualCursor: settings.ui.virtualCursor,
    quiet: settings.ui.quiet,
  })
  const vision = Object.freeze({ strategy: settings.vision.strategy })
  const cookies = Object.freeze({ persist: settings.cookies.persist })
  const credentials = Object.freeze({ keyProtection: settings.credentials.keyProtection })
  const delivery = Object.freeze({
    tool: settings.delivery.tool,
    args: Object.freeze({ ...settings.delivery.args }),
    onFail: settings.delivery.onFail,
    sites: Object.freeze({ ...settings.delivery.sites }),
  })
  const network = Object.freeze({
    webFetchAllowPrivateNetwork: settings.network.webFetchAllowPrivateNetwork,
    webFetchProxyUrl: settings.network.webFetchProxyUrl,
  })
  const downloads = Object.freeze({
    allowExecutables: settings.downloads.allowExecutables,
    allowedExtensions: Object.freeze([...settings.downloads.allowedExtensions]),
  })
  return Object.freeze({
    schema: RUNTIME_PREFERENCES_SCHEMA,
    revision: factHash({ history, ui, vision, cookies, credentials, delivery, network, downloads }),
    history,
    ui,
    vision,
    cookies,
    credentials,
    delivery,
    network,
    downloads,
    createdAt,
  })
}
