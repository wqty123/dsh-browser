import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

function loaderSource() {
  const spec = JSON.parse(readFileSync(new URL('../dsh-host-patch/rc3.json', import.meta.url), 'utf8'))
  const edit = spec.targets.find(target => target.id === 'main').edits
    .find(candidate => candidate.after.includes('//#region lib/types/main-extensions.js'))
  const region = '//#region lib/types/main-extensions.js\n'
  const start = edit.after.indexOf(region) + region.length
  const end = edit.after.indexOf('\n//#endregion\n//#region lib/types/core-package-set.js', start)
  assert.notEqual(start, region.length - 1)
  assert.notEqual(end, -1)
  return edit.after.slice(start, end)
}

test('the generated thin main-extension loader starts, reports and disposes a trusted extension', async t => {
  const root = mkdtempSync(join(tmpdir(), 'thin-host-loader-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const runner = join(root, 'loader.mjs')
  writeFileSync(runner, `import { createHash } from 'node:crypto'
import { readFile as readFile$1, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
${loaderSource()}
export { startDesktopMainExtensions }
`)
  const { startDesktopMainExtensions } = await import(pathToFileURL(runner).href)

  const profile = join(root, 'profile')
  const extension = join(root, 'extension')
  mkdirSync(join(profile, 'node_modules', 'thin-test'), { recursive: true })
  mkdirSync(extension, { recursive: true })
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ dependencies: { 'thin-test': 'file:../extension' } }))
  writeFileSync(join(extension, 'package.json'), JSON.stringify({
    name: 'thin-test', version: '1.0.0', type: 'module',
    dsh: { desktop: { main: './main.mjs' } },
  }))
  writeFileSync(join(extension, 'main.mjs'), `export async function start(api) {
  globalThis.__thinLoaderApi = api
  globalThis.__thinLoaderStarted = true
  return () => { globalThis.__thinLoaderStopped = true }
}
`)
  writeFileSync(join(profile, 'node_modules', 'thin-test', 'package.json'), readFileSync(join(extension, 'package.json')))
  writeFileSync(join(profile, 'node_modules', 'thin-test', 'main.mjs'), readFileSync(join(extension, 'main.mjs')))

  const app = new EventEmitter()
  const api = { app }
  const loader = await startDesktopMainExtensions(profile, api)
  assert.equal(globalThis.__thinLoaderStarted, true)
  assert.equal(globalThis.__thinLoaderApi, api)
  const status = await loader.status('thin-test')
  assert.equal(status.state, 'loaded')
  assert.equal(status.version, '1.0.0')
  loader()
  assert.equal(globalThis.__thinLoaderStopped, true)
  assert.equal(app.listenerCount('will-quit'), 0)
  delete globalThis.__thinLoaderStarted
  delete globalThis.__thinLoaderStopped
  delete globalThis.__thinLoaderApi
})
