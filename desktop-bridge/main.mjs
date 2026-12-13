import { start as startBridge, stop } from './plugin-browser-bridge.js'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

/** DSH Desktop main extension. The host owns startup and shutdown. */
export async function start(api) {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const build = createHash('sha256').update(readFileSync(new URL('./plugin-browser-bridge.js', import.meta.url))).digest('hex')
  // Older patched hosts already own nativeViews. Thin-bootstrap hosts pass only Electron
  // capabilities, so the plugin-owned runtime fills the same browserGuests contract here.
  const runtime = typeof api?.thinBootstrap === 'string'
    ? (await import('./native-host-runtime.mjs')).startNativeHostRuntime(api)
    : undefined
  const effectiveApi = runtime === undefined ? api : { ...api, browserGuests: runtime.browserGuests }
  startBridge({ ...effectiveApi, owner: 'desktop-main', bridgeVersion: version, bridgeBuild: build })
  return () => {
    stop()
    void runtime?.stop()
  }
}
