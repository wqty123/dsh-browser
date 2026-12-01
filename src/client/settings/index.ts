/**
 * Settings-page section: assembles the settings panel mechanically migrated from the legacy plugin.
 *
 * The legacy panel was published as `window.__ModuleLoader__.load({id, factory})`, and its factory obtains
 * React through `require("react")`. This repository's client half has two runtime forms — native ESM loaded
 * directly by vite in dev (**without** `require`), and a CJS factory bundled by tsdown for publish. It cannot
 * depend on an ambient `require`: inject one explicitly that recognizes only `react`, so both forms behave alike.
 *
 * (Observed failure: directly using an ambient `require` throws TypeError in dev apply, which also disabled the
 * sidebar tab registration later in the **same apply** — the UI symptom was that both the browser entry and
 * settings page disappeared.)
 *
 * @module dsh-builtin-browser/client/settings
 */
import type { Context } from '@deepseek-ai/cordis'
import * as React from 'react'
import { loadSettingsPanel } from './panel.ts'

/** Modules the legacy panel needs at runtime; it requires only `react`. */
function panelRequire(id: string): unknown {
  if (id === 'react') return React
  throw new Error(`settings panel: unsupported module ${JSON.stringify(id)}`)
}

/**
 * Register the settings section; failure affects only this section and does not take down other registrations
 * in the same apply.
 * @param ctx - client context (`slots` and `locale` are used by the panel itself).
 */
export function applySettingsSection(ctx: Context): void {
  // DSH 0.2.3 replacement tears down the old entry before applying the new bundle, so this
  // registration must not carry a page-global “already mounted” latch: that latch outlives the
  // replacement and permanently hides the section. The duplicate seen in issue #132 came from the
  // upstream sidebar-browser client being active at the same time, not from a hot re-apply.
  try {
    loadSettingsPanel(panelRequire).apply(ctx as never)
  } catch (error) {
    console.warn('[dsh-builtin-browser] settings section failed to mount', error)
  }
}
