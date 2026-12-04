// Export finalization: restore both export sets (the build chain rewrites `exports` to bundled
// artifacts, so every build must write them back).
//
//   `exports`               —— workspace/dev: point to **source**.
//   `publishConfig.exports` —— publish/install: host-side `lib/*.js` (tsc output with specifiers
//                              rewritten to .js), client half `lib/client.js` (the DSH 0.2.3
//                              `{ id, factory, meta }` factory).
import { readFileSync, writeFileSync } from 'node:fs'

const path = new URL('../package.json', import.meta.url)
const manifest = JSON.parse(readFileSync(path, 'utf8'))

/** dev/workspace exports: source. */
const devExports = {
  '.': './src/index.ts',
  './browser': './src/browser/runtime.ts',
  './browser-electron': './src/browser-electron/entry.ts',
  './tool-browser': './src/tool-browser/index.ts',
  './startpage': './src/startpage.ts',
  './client': './src/client/index.ts',
  './cordis.patch.yml': './cordis.patch.yml',
  './package.json': './package.json',
}

/** Publish exports: lib (host) + lib/client.js (DSH 0.2.3 client factory). */
const publishExports = {
  '.': './lib/index.js',
  './browser': './lib/browser/runtime.js',
  './browser-electron': './lib/browser-electron/entry.js',
  './tool-browser': './lib/tool-browser/index.js',
  './startpage': './lib/startpage.js',
  './client': './lib/client.js',
  './cordis.patch.yml': './cordis.patch.yml',
  './package.json': './package.json',
}

manifest.exports = devExports
manifest.publishConfig = { exports: publishExports }
manifest.files = ['lib', 'src', 'scripts', 'tools/accept-desktop.mjs', 'tools/import-password-csv.mjs', 'tools/password-csv.mjs', 'desktop-bridge', 'dsh-host-patch', '!dsh-host-patch/sources', 'browser-extension', 'native-host', 'cordis.patch.yml', 'CHANGELOG.md', 'README.md', 'docs', 'skills', 'assets', '!src/**/__tests__']

writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
console.log('exports restored: dev→src (source), publish→lib + lib/client.js')
