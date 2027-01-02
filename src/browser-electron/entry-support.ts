import { createRequire } from 'node:module'
import { settingsPath, type SettingsStore } from '../host/settings-store.ts'
import { ExtensionBrowserViewHost } from './extension-browser.ts'
import { PreferredBrowserViewHost } from './preferred-browser.ts'
import type { ElectronBrowserViewHost } from './provider.ts'

/**
 * The last few carrier decisions, newest last (issue #106). "Which browser did it pick, and why" is
 * the one fact the panel could not show, and the reason a Web user saw the sidebar after choosing
 * Chrome was indistinguishable from the setting not being written at all.
 */
export const carrierHistory: { readonly reason: string; readonly at: number }[] = []

export const PLUGIN_VERSION: string | undefined = (() => {
  try {
    const manifest = createRequire(import.meta.url)('../../package.json') as { version?: unknown }
    return typeof manifest.version === 'string' ? manifest.version : undefined
  } catch { return undefined }
})()
export function isPreferredCarrier(host: ElectronBrowserViewHost | undefined): host is ExtensionBrowserViewHost | PreferredBrowserViewHost {
  return host instanceof ExtensionBrowserViewHost || host instanceof PreferredBrowserViewHost
}

/**
 * The surface this host would use for an open, echoed to the client.
 *
 * The client must not place a tab when the host is in "builtin" mode, or when an installed
 * Chrome/Edge or standalone Electron channel is selected (issue #106): that combination is the double-open.
 * @returns "panel" or "builtin".
 */
export function readSurfaceForRoute(): 'panel' | 'builtin' {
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


/** Open records expire quickly: they are immediate events, the client polls every 2 seconds, and 10 seconds is enough for delivery. Keeping them longer widens the window in which a closed sidebar reopens after a refresh. */
export const OPEN_REQUEST_TTL_MS = 10_000
/** The client declares which surface it can host, so the host needs no file sniffing. */

export function carrierSettingsKey(settings: ReturnType<SettingsStore['get']>): string {
  const usesPluginProfile = settings.browser.channel === 'electron'
    || ((settings.browser.channel === 'chrome' || settings.browser.channel === 'edge') && settings.browser.systemProfile === 'plugin')
  return JSON.stringify([settings.browser.channel, settings.browser.systemProfile, settings.browser.headless,
    usesPluginProfile ? settings.cookies.persist : undefined,
    usesPluginProfile && settings.browser.channel !== 'electron' ? settings.browser.cacheLimitMB ?? 512 : undefined])
}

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
export function readSessionId(ctx: unknown): string | undefined {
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

