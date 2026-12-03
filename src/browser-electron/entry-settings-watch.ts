import { statSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { carrierSettingsKey } from './entry-support.ts'
import { settingsPath, type SettingsStore } from '../host/settings-store.ts'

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
export function watchCarrierSettingsFile(
  ctx: Context,
  settings: SettingsStore,
  chosenSettingsKey: () => string,
  isDisposed: () => boolean,
  chooseCarrier: () => void,
): void {
  const file = settingsPath()
  let lastMtime = 0
  try { lastMtime = statSync(file).mtimeMs } catch { /* not written yet */ }
  const timer = setInterval(() => {
    if (isDisposed()) { clearInterval(timer); return }
    let mtime = 0
    try { mtime = statSync(file).mtimeMs } catch { return }
    if (mtime === lastMtime) return
    lastMtime = mtime
    if (carrierSettingsKey(settings.get()) === chosenSettingsKey()) return
    ctx.logger?.info?.('dsh-builtin-browser: carrier settings changed on disk, re-choosing the carrier')
    chooseCarrier()
  }, 5_000)
  // Unref-ed so a poll never holds the process open.
  timer.unref?.()
  ctx.effect(() => () => { clearInterval(timer) }, "dsh-builtin-browser: settings file watch")
}
