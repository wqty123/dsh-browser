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

const forbiddenToolImport = /(?:^|\/)browser-electron\/settings-store\.ts$/u
const compatImport = /(?:^|\/)compat\/([^/']+)\.ts$/u
const allowedToolCompatImports = new Set(['tool-runtime', 'execution-authority', 'contracts', 'error-codes'])

test('tool-layer host probes and settings imports stay behind the compatibility runtime', () => {
  const offenders = []
  for (const path of sources) {
    const relative = path.slice(root.length + 1)
    if (!relative.startsWith('src/tool-browser/')) continue
    for (const specifier of importsOf(path)) {
      const compat = compatImport.exec(specifier)
      if (forbiddenToolImport.test(specifier) || (compat !== null && !allowedToolCompatImports.has(compat[1]))) offenders.push(`${relative}: ${specifier}`)
    }
  }
  assert.deepEqual(offenders, [])
})

test('the browser capability core never imports the tool implementation layer', () => {
  const offenders = []
  for (const path of sources) {
    const relative = path.slice(root.length + 1)
    if (!relative.startsWith('src/browser/')) continue
    for (const specifier of importsOf(path)) {
      if (specifier.includes('tool-browser/')) offenders.push(`${relative}: ${specifier}`)
    }
  }
  assert.deepEqual(offenders, [])
})

test('compatibility contracts stay serialization-first and dependency-free', () => {
  const path = join(root, 'src/compat/contracts.ts')
  assert.deepEqual(importsOf(path), [])
})

test('new provider code does not import the settings store directly', () => {
  const offenders = []
  for (const path of sources) {
    const relative = path.slice(root.length + 1)
    if (!relative.startsWith('src/browser-electron/provider') && !relative.startsWith('src/browser-electron/system-browser')) continue
    for (const specifier of importsOf(path)) {
      if (/(?:^|\/)settings-store\.ts$/u.test(specifier)) offenders.push(`${relative}: ${specifier}`)
    }
  }
  assert.deepEqual(offenders, [])
})

const implementationImportDebts = new Map(Object.entries({
  'src/compat/': new Set([
    'src/compat/collect-facts.ts: ../browser-electron/bridge-endpoint.ts',
    'src/compat/collect-facts.ts: ../browser-electron/bridge-status.ts',
    'src/compat/collect-facts.ts: ../browser-electron/desktop-shell.ts',
    'src/compat/collect-facts.ts: ../browser-electron/electron-provision.ts',
    'src/compat/collect-facts.ts: ../browser-electron/system-browser.ts',
    'src/compat/execution-authority.ts: ../browser-electron/settings-store.ts',
    'src/compat/host-profile.ts: ../browser-electron/desktop-shell.ts',
    'src/compat/runtime-preferences.ts: ../browser-electron/settings-store.ts',
    'src/compat/settings-facts.ts: ../browser-electron/settings-store.ts',
    'src/compat/tool-runtime.ts: ../browser-electron/settings-store.ts',
  ]),
  'src/browser-reference/': new Set([
    'src/browser-reference/delivery.ts: ../browser-electron/paths.ts',
    'src/browser-reference/service-factory.ts: ../browser-electron/guest-route.ts',
    'src/browser-reference/service.ts: ../browser-electron/guest-route.ts',
    'src/browser-reference/store.ts: ../browser-electron/paths.ts',
    'src/browser-reference/store.ts: ../browser-electron/settings-store.ts',
    'src/browser-reference/store.ts: ../browser-electron/shared-file-lock.ts',
  ]),
  'src/tool-browser/': new Set([
    'src/tool-browser/probe-client.ts: ../browser-electron/virtual-cursor.ts',
    'src/tool-browser/takeover.ts: ../browser-electron/authenticated-route.ts',
    'src/tool-browser/takeover.ts: ../browser-electron/http-body.ts',
    'src/tool-browser/takeover.ts: ../browser-electron/json-reply.ts',
    'src/tool-browser/takeover.ts: ../browser-electron/settings-route.ts',
    'src/tool-browser/tools-debug.ts: ../browser-electron/credential-vault.ts',
    'src/tool-browser/tools-debug.ts: ../browser-electron/open-slot.ts',
    'src/tool-browser/tools-navigation.ts: ../browser-electron/guest-route.ts',
    'src/tool-browser/tools-navigation.ts: ../browser-electron/open-slot.ts',
    'src/tool-browser/tools-navigation.ts: ../browser-electron/startpage-shortcuts.ts',
  ]),
  'src/client/': new Set([
    'src/client/browser/__tests__/iframe-reference.spec.ts: ../../../browser-electron/guest-runtime.ts',
    'src/client/browser/__tests__/reference-capture-flow.spec.tsx: ../../../browser-electron/reference-route.ts',
  ]),
}))

test('implementation imports are explicit legacy debts and cannot grow', () => {
  const remaining = new Map([...implementationImportDebts].map(([prefix, entries]) => [prefix, new Set(entries)]))
  const offenders = []
  for (const path of sources) {
    const relative = path.slice(root.length + 1)
    for (const [prefix, entries] of remaining) {
      if (!relative.startsWith(prefix)) continue
      for (const specifier of importsOf(path)) {
        if (!specifier.includes('browser-electron/')) continue
        const edge = `${relative}: ${specifier}`
        if (entries.has(edge)) entries.delete(edge)
        else offenders.push(edge)
      }
    }
  }
  const stale = [...remaining.values()].flatMap(entries => [...entries])
  assert.deepEqual({ offenders, stale }, { offenders: [], stale: [] })
})
