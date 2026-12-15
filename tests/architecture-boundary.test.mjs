import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/u, '')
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
    const relative = path.slice(root.length + 1).replace(/\\/gu, '/')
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
    const relative = path.slice(root.length + 1).replace(/\\/gu, '/')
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
    const relative = path.slice(root.length + 1).replace(/\\/gu, '/')
    if (!relative.startsWith('src/browser-electron/provider') && !relative.startsWith('src/browser-electron/system-browser')) continue
    for (const specifier of importsOf(path)) {
      if (/(?:^|\/)settings-store\.ts$/u.test(specifier)) offenders.push(`${relative}: ${specifier}`)
    }
  }
  assert.deepEqual(offenders, [])
})


test('fixed page operations stay behind the fixed carrier port', () => {
  const source = readFileSync(join(root, 'src/browser/types.ts'), 'utf8')
  const start = source.indexOf('export interface BrowserProvider {')
  const end = source.indexOf('\n}\n', start)
  assert.notEqual(start, -1)
  assert.notEqual(end, -1)
  const provider = source.slice(start, end)
  const fixedOperations = [
    'scrape', 'content', 'getValue', 'snapshot', 'a11y', 'waitFor', 'detectChallenge', 'pageEpoch', 'fillSavedLogin',
    'setValue', 'check', 'selectOption', 'clearField', 'fillForm',
    'click', 'clickSequence', 'type', 'scroll', 'key',
    'navigate', 'reload', 'back', 'forward',
  ]
  for (const operation of fixedOperations) {
    assert.equal(new RegExp(`^  ${operation}\\?\\(`, 'mu').test(provider), false, `${operation} must not reappear as a bespoke provider method`)
    assert.equal(source.includes(`operation: '${operation}'`), true, `${operation} must remain a declared fixed operation`)
  }
  for (const projection of ['visited']) {
    assert.equal(new RegExp(`^  ${projection}\\?\\(`, 'mu').test(provider), false, `${projection} is host-owned and must not reappear as a carrier method`)
  }
})

test('carrier implementations never open host persistent stores directly', () => {
  const offenders = []
  for (const path of sources) {
    const relative = path.slice(root.length + 1).replace(/\\/gu, '/')
    if (!relative.startsWith('src/browser-electron/provider')) continue
    for (const specifier of importsOf(path)) {
      if (/(?:^|\/)host\/(?:credential-vault|history-store|open-slot)\.ts$/u.test(specifier)) offenders.push(`${relative}: ${specifier}`)
    }
  }
  assert.deepEqual(offenders, [])
})

const implementationImportDebts = new Map(Object.entries({
  'src/compat/': new Set([
  ]),
  'src/browser-reference/': new Set([
  ]),
  'src/tool-browser/': new Set([
  ]),
  'src/client/': new Set([
  ]),
}))

test('implementation imports are explicit legacy debts and cannot grow', () => {
  const remaining = new Map([...implementationImportDebts].map(([prefix, entries]) => [prefix, new Set(entries)]))
  const offenders = []
  for (const path of sources) {
    const relative = path.slice(root.length + 1).replace(/\\/gu, '/')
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
