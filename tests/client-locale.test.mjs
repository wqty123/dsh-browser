// Every label the settings panel renders must exist in every locale.
//
// A missing key does not fail loudly: the panel renders the key itself ("actions.allowExecute")
// and every test stays green, which is how three dead settings shipped before. This walks the
// bundle's own calls and checks them against every locale table.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bundledModules } from './helpers/client-build.mjs'

// Both halves come from the shipped bundle: the locale tables as inlined there, and the panel's own
// compiled code, so a label the bundler dropped or renamed is caught too.
const localeNames = ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt']
const sourceLocales = Object.fromEntries(await Promise.all(localeNames.map(async locale => [
  locale,
  (await import(`../assets/browser-panel-locales/${locale}.mjs`))[locale],
])))

const modules = bundledModules()
const localeModules = new Map([...modules.keys()]
  .filter(path => path.startsWith('assets/browser-panel-locales/'))
  .map(path => [path.replace('assets/browser-panel-locales/', '').replace('.mjs', ''), modules.get(path)]))
const source = ['src/client/settings/panel-controls-ui.ts', 'src/client/settings/panel-sections-ui.ts', 'src/client/settings/panel-root-ui.ts', 'src/client/settings/panel.ts']
  .map(path => modules.get(path) ?? '').join('\n')

assert.equal(localeModules.size, 8, 'all settings-panel locale modules are inlined')

/**
 * The keys a locale table declares. Values are string literals; dotted keys are quoted while
 * single-word keys may be bare, so both spellings count.
 */
function declaredKeys(block) {
  const keys = new Set()
  for (const match of block.matchAll(/^\s*(?:"([A-Za-z][\w.]*)"|([A-Za-z]\w*)):\s*(?:"|[A-Za-z_$])/gm)) {
    keys.add(match[1] ?? match[2])
  }
  return keys
}

/**
 * The keys the panel asks for: `t("…")`, the `*Key:` props handed to Toggle, and the
 * first argument of `section(...)`. Dynamic lookups (`t(props.labelKey)`) carry no
 * literal and are covered through the props they are given.
 */
function renderedKeys() {
  const keys = new Set()
  const patterns = [
    /\bt\("([^"]+)"\)/g,
    /\btt\("([^"]+)"\)/g,
    /\b(?:labelKey|hintKey|titleKey): "([^"]+)"/g,
    /\bsection\("([^"]+)"/g,
  ]
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) keys.add(match[1])
  }
  return keys
}

test('the panel renders a real set of labels', () => {
  // Guards the extractor itself: a regex that stopped matching would otherwise make every
  // assertion below vacuously true.
  const rendered = renderedKeys()
  assert.ok(rendered.size > 20, `the extractor finds the panel's labels (found ${rendered.size})`)
  assert.ok(rendered.has('settings.advanced'), 'including the advanced settings label')
})

test('every label the panel renders exists in every locale', () => {
  const missing = []
  for (const [locale, code] of localeModules) {
    const declared = declaredKeys(code)
    for (const key of renderedKeys()) {
      if (!declared.has(key)) missing.push(`${locale}:${key}`)
    }
  }
  assert.deepEqual(missing, [], 'the panel would render these keys instead of a label')
})

test('all locales declare exactly the same keys', () => {
  const expected = [...declaredKeys(localeModules.get('en'))].sort()
  for (const [locale, code] of localeModules) {
    assert.deepEqual([...declaredKeys(code)].sort(), expected, `${locale} has missing or extra keys`)
  }
})

test('locale values preserve placeholders, fixed product names, and non-empty copy', () => {
  const fixedTokens = ['Chrome', 'Edge', 'Electron', 'CDP', 'DSH']
  const failures = []
  for (const [key, english] of Object.entries(sourceLocales.en)) {
    const placeholders = [...english.matchAll(/\{[^{}]+\}/gu)].map(match => match[0]).sort()
    for (const locale of localeNames) {
      const value = sourceLocales[locale][key]
      if (typeof value !== 'string' || value.trim() === '') failures.push(`${locale}:${key} is empty`)
      if (typeof value !== 'string') continue
      const actual = [...value.matchAll(/\{[^{}]+\}/gu)].map(match => match[0]).sort()
      if (JSON.stringify(actual) !== JSON.stringify(placeholders)) failures.push(`${locale}:${key} placeholders ${actual.join(',') || 'none'} != ${placeholders.join(',') || 'none'}`)
      for (const token of fixedTokens) {
        if (english.includes(token) && !value.includes(token)) failures.push(`${locale}:${key} does not preserve ${token}`)
      }
    }
  }
  assert.deepEqual(failures, [])
})
