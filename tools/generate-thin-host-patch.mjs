#!/usr/bin/env node
// Regenerates the generated portions of the thin Desktop host-patch specs from their readable
// sources. The JSON specs remain the distributable artifacts because host patching must stay
// dependency-free inside an installed plugin.
import { readFileSync, writeFileSync } from 'node:fs'
import { minify } from 'terser'

const specFiles = ['rc3', 'rc5', 'v023-alpha2', 'v023-alpha3', 'v023-alpha4', 'v030-alpha1', 'v030-rc1', 'v030-rc2', 'v030-rc3', 'v030-rc4', 'v030-rc5', 'v040-alpha1', 'v040-rc1', 'v040-rc2', 'v041-alpha1']
  .map(name => new URL(`../dsh-host-patch/${name}.json`, import.meta.url))
const preloadReserved = ['listeners', 'callbacks', 'request', 'lease', 'listener']

async function minifySources() {
  const mainSource = readFileSync(new URL('../dsh-host-patch/main-extensions.mjs', import.meta.url), 'utf8')
  const preloadSource = readFileSync(new URL('../dsh-host-patch/thin-preload.cjs', import.meta.url), 'utf8')
  const main = await minify(mainSource, {
    compress: true,
    mangle: { reserved: ['startDesktopMainExtensions'] },
  })
  const preload = await minify(preloadSource, {
    compress: true,
    mangle: { reserved: preloadReserved },
  })
  if (main.code === undefined || preload.code === undefined) throw new Error('terser produced no output')
  return { main: main.code.trim(), preload: preload.code.trim() }
}

function replaceMainExtensions(spec, minified) {
  const main = spec.targets.find(target => target.id === 'main')
  const edit = main?.edits.find(candidate => candidate.after.includes('//#region lib/types/main-extensions.js'))
  if (edit === undefined) throw new Error(`${spec.version}: missing main-extensions edit`)
  const region = '//#region lib/types/main-extensions.js\n'
  const start = edit.after.indexOf(region)
  if (start === -1) throw new Error(`${spec.version}: malformed main-extensions region`)
  const content = start + region.length
  const end = edit.after.indexOf('\n//#endregion\n//#region lib/types/core-package-set.js', content)
  if (end === -1) throw new Error(`${spec.version}: malformed main-extensions region end`)
  edit.after = `${edit.after.slice(0, content)}${minified}${edit.after.slice(end)}`
}

function replacePreload(spec, minified) {
  const preload = spec.targets.find(target => target.id === 'preload')
  if (preload?.edits.length !== 4) throw new Error(`${spec.version}: expected four preload edits`)
  const marker = 'listeners=new Map;'
  const markerEnd = minified.indexOf(marker)
  if (markerEnd === -1) throw new Error('minified preload lost its listener registry')
  const prefix = minified.slice(0, markerEnd + marker.length)
  const objectStart = minified.indexOf('{pluginBridge:', prefix.length)
  const partial = 'onOpenRequested(lease,listener){let callbacks=listeners.get(lease);'
  const partialStart = minified.indexOf(partial, objectStart)
  if (objectStart === -1 || partialStart === -1) throw new Error('minified preload facade shape changed')
  const object = minified.slice(objectStart, partialStart + partial.length)
  preload.edits[1].after = '\n}\n//#endregion\n//#region lib/types/preload-browser.js\n'
    + '/** Origin-gated, namespace-restricted plugin IPC plus the protocol-1 compatibility facade. */\n'
    + `${prefix}\n\telectron.ipcRenderer.on("dsh-browser:browser-open-requested", (_event, request) => {\n`
  preload.edits[2].after = `\t});\n\treturn ${object}`
}

export async function generateThinHostPatch({ check = false } = {}) {
  const minified = await minifySources()
  const mismatched = []
  for (const url of specFiles) {
    const original = readFileSync(url, 'utf8')
    const spec = JSON.parse(original)
    replaceMainExtensions(spec, minified.main)
    replacePreload(spec, minified.preload)
    const indent = /^\t/m.test(original) ? '\t' : 2
    const generated = `${JSON.stringify(spec, null, indent)}\n`
    if (generated !== original) {
      mismatched.push(url.pathname.split('/').pop())
      if (!check) writeFileSync(url, generated)
    }
  }
  if (check && mismatched.length > 0) throw new Error(`thin host patch specs are stale: ${mismatched.join(', ')}`)
  return mismatched
}

if (import.meta.url === `file://${process.argv[1]}`) {
  generateThinHostPatch({ check: process.argv.includes('--check') }).then(mismatched => {
    if (!process.argv.includes('--check')) console.log(`[thin-host-patch] regenerated ${mismatched.length} specs`)
  }).catch(error => {
    console.error(error.message)
    process.exit(1)
  })
}
