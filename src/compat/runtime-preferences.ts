import type { BrowserSettings } from '../browser-electron/settings-store.ts'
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
  const delivery = Object.freeze({
    tool: settings.delivery.tool,
    args: Object.freeze({ ...settings.delivery.args }),
    onFail: settings.delivery.onFail,
    sites: Object.freeze({ ...settings.delivery.sites }),
  })
  const downloads = Object.freeze({
    allowExecutables: settings.downloads.allowExecutables,
    allowedExtensions: Object.freeze([...settings.downloads.allowedExtensions]),
  })
  return Object.freeze({
    schema: RUNTIME_PREFERENCES_SCHEMA,
    revision: factHash({ history, ui, vision, cookies, delivery, downloads }),
    history,
    ui,
    vision,
    cookies,
    delivery,
    downloads,
    createdAt,
  })
}
