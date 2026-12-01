import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname.replace(/\/$/u, '')
const sources = []
function walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) walk(path)
    else if (/\.(?:ts|tsx)$/u.test(entry.name)) sources.push(path)
  }
}
walk(join(root, 'src'))

function importsOf(path) {
  const source = readFileSync(path, 'utf8')
  return [...source.matchAll(/(?:import|export)\s+(?:type\s+)?(?:[^'";]+\s+from\s+)?['"]([^'"]+)['"]/gu)].map(match => match[1])
}

const transitionalToolImports = new Set([
  'src/tool-browser/index.ts',
  'src/tool-browser/state.ts',
])
const forbiddenToolImport = /(?:^|\/)(?:compat\/(?:host-features|collect-facts)|browser-electron\/settings-store)\.ts$/u

test('tool-layer host probes and settings imports cannot spread beyond the documented transition files', () => {
  const offenders = []
  for (const path of sources) {
    const relative = path.slice(root.length + 1)
    if (!relative.startsWith('src/tool-browser/') || transitionalToolImports.has(relative)) continue
    for (const specifier of importsOf(path)) {
      if (forbiddenToolImport.test(specifier)) offenders.push(`${relative}: ${specifier}`)
    }
  }
  assert.deepEqual(offenders, [])
})

test('compatibility contracts stay serialization-first and dependency-free', () => {
  const path = join(root, 'src/compat/contracts.ts')
  assert.deepEqual(importsOf(path), [])
})

test('new provider code does not import the settings store directly', () => {
  const allowed = new Set(['src/browser-electron/provider-core.ts', 'src/browser-electron/system-browser.ts'])
  const offenders = []
  for (const path of sources) {
    const relative = path.slice(root.length + 1)
    if (!relative.startsWith('src/browser-electron/provider') && !relative.startsWith('src/browser-electron/system-browser')) continue
    if (allowed.has(relative)) continue
    for (const specifier of importsOf(path)) {
      if (/(?:^|\/)settings-store\.ts$/u.test(specifier)) offenders.push(`${relative}: ${specifier}`)
    }
  }
  assert.deepEqual(offenders, [])
})
