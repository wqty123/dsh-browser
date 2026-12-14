import { zh, en, ja, es, fr, de, ru, pt } from '../../../assets/browser-panel-locales.mjs'
import { REFERENCE_REVEAL_ROUTE, REFERENCE_INSERT_ROUTE, REFERENCE_IMPORT_ROUTE, REFERENCE_DELIVERY_REMOVE_ROUTE, REFERENCE_LIST_ROUTE, REFERENCE_EXPORT_ROUTE, OPEN_REQUEST_ROUTE, HOST_PATCH_ROUTE, AUTOMATIC_MAINTENANCE_ROUTE, PREVIEW_ROUTE, PREVIEW_SESSIONS_ROUTE, BRIDGE_STATUS_ROUTE, RUNTIME_STATUS_ROUTE, RUNTIME_PROVISION_ROUTE, COMPAT_REPORT_ROUTE } from '../../../assets/browser-policy.mjs'
import { SETTINGS_ROUTE, EXTENSION_INSTALL_ROUTE, CREDENTIALS_ROUTE, COOKIE_STATUS_ROUTE } from '../../../assets/browser-policy.mjs'
import { nativeViews } from '../../compat/host-features.ts'
import { installPanelService } from './panel-sidebar-service.ts'
import { createWatchPanel } from './panel-watch.ts'
import { createSettingsUi } from './panel-ui.ts'
import { SETTINGS_PANEL_CSS } from './panel-css.ts'
import { compatUserAction } from '../../compat/user-actions.ts'
/**
 * Settings panel (client half): mechanically migrated from the old plugin's ModuleLoader bundle.
 *
 * It registers into the settings page's `settings.section` slot, renders the settings document
 * returned by the host's `/dsh-builtin-browser/settings`, and writes patches back; the host-side
 * file remains the single source of truth (and stays hand-editable when the panel is unavailable).
 *
 * The shell changed from `window.__ModuleLoader__.load({factory})` to a normal exported function:
 * this repository's client half is bundled as a CJS factory, with `require` injected by the module
 * loader at runtime, preserving the old loader's semantics.
 */

export interface LegacyClientModule {
  readonly name?: string
  readonly inject?: readonly string[]
  readonly apply: (ctx: never) => void
}

export async function requestExtensionSetup(fetcher = fetch) {
  const response = await fetcher(EXTENSION_INSTALL_ROUTE, { method: 'POST', headers: { accept: 'application/json' } })
  const result = await response.json()
  if (!response.ok || !result.ok) throw new Error(result.detail ?? `HTTP ${response.status}`)
  return result
}

/**
 * Assemble the legacy panel: one call returns its `{ name, inject, apply }`.
 * @param require - require injected by the module loader (same signature as the old loader).
 * @returns the module object exported by the legacy bundle.
 */
export function loadSettingsPanel(require: (id: string) => unknown): LegacyClientModule {
  var module = { exports: {} }
  var exports = module.exports
  Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" })

const react = require("react")
  const h = react.createElement
  const { useCallback, useEffect, useRef, useState } = react

  const name = "dsh-builtin-browser"
  const inject = ["slots", "locale"]
  const NS = "settings.dsh-builtin-browser"
  const ROUTE = SETTINGS_ROUTE
  let translate = (key) => key
  let currentLocale = "zh"
  function updateCurrentLocale(locale) {
    let active
    try { active = locale.getSnapshot?.().active ?? locale.getLocale?.().active } catch { /* Older hosts may only expose bind. */ }
    const language = typeof active === "string" ? active : typeof document === "undefined" ? "" : document.documentElement?.lang
    currentLocale = typeof language === "string" && language !== "" ? language : "zh"
  }
  /**
   * Re-evaluate the floating watch entry.
   *
   * Set by `installWatchPanel`, called by the settings writer after a `remoteView` change so the
   * switch takes effect on the spot. A no-op until the panel is installed, and a no-op forever on a
   * host without one.
   */
  let refreshWatchEntry = () => {}
  /**
   * Re-apply the locale to the watch panel's static labels.
   *
   * Set by `installWatchPanel`, called from the locale subscription in `apply()`. Separate from
   * {@link refreshWatchEntry} because a language switch must not re-probe or re-mount anything.
   */
  let refreshWatchLabels = () => {}


  /**
   * Read or patch the host-owned settings document.
   *
   * A patch that touches remote viewing re-evaluates the floating entry right away. Without that,
   * turning the switch on wrote the file and did nothing anyone could see until the page was
   * reloaded — unusable from a phone, and reported as such on #46.
   */
  async function callSettings(patch) {
    const response = await fetch(ROUTE, patch === undefined
      ? { method: "GET", headers: { accept: "application/json" } }
      : {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      })
    const data = await response.json().catch(() => undefined)
    if (data === undefined || data.ok !== true) {
      throw new Error((data && data.error) || `HTTP ${response.status}`)
    }
    if (patch !== undefined && patch !== null && typeof patch === "object" && patch.remoteView !== undefined) {
      try { refreshWatchEntry() } catch { /* the entry is a convenience, not the setting */ }
    }
    return data
  }




  /** Install the stylesheet once, however many times the panel is mounted. */
  function installStyles() {
    if (typeof document === "undefined") return
    if (document.getElementById("dsh-builtin-browser-styles") !== null) return
    const tag = document.createElement("style")
    tag.id = "dsh-builtin-browser-styles"
    tag.textContent = SETTINGS_PANEL_CSS
    document.head.appendChild(tag)
  }

  let localeVersion = 0
  const localeWatchers = new Set()
  function useLocaleVersion() {
    const [version, setVersion] = useState(0)
    useEffect(() => {
      const update = () => setVersion(value => value + 1)
      localeWatchers.add(update)
      return () => { localeWatchers.delete(update) }
    }, [])
    return version
  }
  const ui = createSettingsUi({
    h,
    useCallback,
    useEffect,
    useRef,
    useState,
    useLocaleVersion,
    getTranslate: () => translate,
    getCurrentLocale: () => currentLocale,
    callSettings,
    requestExtensionSetup,
  })
  const { CompatibilityReport, HostPatchControls, Readiness, References, SettingsRoot } = ui

  const { installWatchPanel } = createWatchPanel({
    getTranslate: () => translate,
    setRefreshWatchEntry: fn => { refreshWatchEntry = fn },
    setRefreshWatchLabels: fn => { refreshWatchLabels = fn },
  })

  function apply(ctx) {
    // Before anything renders: the rows need a hover state, and inline styles cannot express
    // one. Idempotent, so a re-apply does not stack copies.
    installStyles()
    installPanelService(ctx)
    // Dictionaries and the bound `t` come BEFORE anything that sets text from them. The watch panel
    // used to be installed first, so its static labels were written while `translate` still returned
    // the key and were never rewritten — the panel shipped with `watch.title` as its title
    // (issue #40).
    ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), "dsh-builtin-browser: dictionaries")
    const t = ctx.locale.bind(NS)
    translate = t
    updateCurrentLocale(ctx.locale)
    // A language switch has to reach text that is already on screen. `subscribe` fires on every
    // locale snapshot change (switch, and late dictionary registration); guarded, because a host
    // without it must still get the panel — the labels then simply keep their first language.
    if (typeof ctx.locale.subscribe === "function") {
      ctx.effect(() => {
        const off = ctx.locale.subscribe(() => {
          translate = ctx.locale.bind(NS)
          updateCurrentLocale(ctx.locale)
          // Two audiences, one notification: the vanilla watch panel rewrites its own text, and the
          // React settings section re-renders (see `useLocaleVersion`). Bumping the counter here is
          // what makes `t()` inside a mounted component return the new language at all.
          localeVersion += 1
          for (const update of localeWatchers) update()
          refreshWatchLabels()
        })
        return () => { if (typeof off === "function") off() }
      }, "dsh-builtin-browser: locale changes")
    }
    installWatchPanel(ctx)
    // Test seam. The readiness section is composed by the settings component, so a harness that
    // renders that component can see the element but never run it — and running it is what proves a
    // user reads a state label rather than `readiness.electron.failed`. Exported on the module rather
    // than published on `globalThis` (where the product's own `__dshBuiltinBrowser` lives, for the
    // shell's benefit): nothing in the product reads this name, and a page-level global would be a
    // side effect of shipping a test.
    exports.__readinessSection = Readiness
    // Same seam, same reason: the record list is now composed inside the
    // on-demand menu, so a harness must be able to render it without driving
    // the popover's own state.
    exports.__references = References
    exports.__hostPatchSection = HostPatchControls
    exports.__compatibilityReport = CompatibilityReport
    ctx.slots.inject("settings.section", () => ctx.slots.register({
      name: "settings.section",
      id: "dsh-builtin-browser",
      // Above the rows the host ships (its furthest sits at 40), so this panel
      // lands beneath them in the settings page.
      order: 60,
      label: () => t("nav"),
      locale: NS,
      inject: () => ({ t }),
    }, SettingsRoot))
    // No `conversation.input.left` entry: references are rendered one card per
    // selection inside the composer dock, so an aggregate record menu beside
    // the input only duplicated it.
  }

  exports.name = name
  exports.inject = inject
  exports.apply = apply
  return module.exports as unknown as LegacyClientModule
}
