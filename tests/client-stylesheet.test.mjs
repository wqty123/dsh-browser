// Regression for the rc.5 blank sidebar: 0.2.2-rc.5's client-module loader never consumes
// `meta().stylesheets`, so a bundle that only ships that envelope renders unstyled and the
// native viewport flex chain collapses to a 0-height guest surface. Every stylesheet must
// therefore also self-inject as `<style data-plugin-css>`, the way rc.5 built-ins deliver CSS,
// and the injected tags must be removed on unload. Once a host actually consumes the envelope
// (it calls the registration's `meta()` — rc.5's loader never does), the fallback must not
// install or must drop its tags: DocumentStyles already owns the same CSS, and a second
// factory-owned copy can go stale while its stable Lightning CSS class names still match.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { clientBundle } from './helpers/client-build.mjs'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

/** Source text of the bundle's `meta: () => {...}` function, for sandbox evaluation. */
function metaFunctionSource(code) {
  const start = code.indexOf('meta: () => {')
  assert.notEqual(start, -1, 'the 0.2.3 stylesheets envelope is still emitted')
  const trimmed = code.trimEnd()
  assert.ok(trimmed.endsWith('} });'), 'the meta() function is not terminated as expected')
  return trimmed.slice(start + 'meta: '.length, trimmed.length - 4)
}

/** Stylesheet keys handed to the host through `meta().stylesheets`. */
function metaStylesheetKeys(code) {
  const meta = vm.runInNewContext(`(${metaFunctionSource(code)})`, { __dshMetaConsumed: false, __dshStyleTags: [] })
  return Object.keys(meta().stylesheets)
}

/** The factory-scope `<style data-plugin-css>` self-injection statements. */
function injectionStatements(code) {
  return code.match(/if \(!__dshMetaConsumed && typeof document !== "undefined" && document\.querySelector\("style\[data-plugin="[^\n]*\}\n/g) ?? []
}

/** The apply() wrapper that unloads the injected tags through `ctx.effect`. */
function unloadWrapper(code) {
  const start = code.indexOf('var __dshApply = module.exports.apply;')
  assert.notEqual(start, -1, 'the bundle wraps apply() to unload the injected styles')
  const end = code.indexOf('return module.exports;', start)
  return code.slice(start, end)
}

function stubDocument() {
  const appended = []
  const document = {
    existing: new Set(),
    hostExisting: new Set(),
    querySelector(selector) {
      const fallbackId = selector.match(/data-plugin-css="([^"]+)"/)?.[1]
      if (fallbackId !== undefined) return this.existing.has(fallbackId) ? {} : null
      const hostPath = selector.match(/data-path="([^"]+)"/)?.[1]
      if (hostPath !== undefined) return this.hostExisting.has(hostPath) ? {} : null
      return null
    },
    createElement: () => ({ dataset: {}, textContent: '', removed: false, remove() { this.removed = true } }),
    head: { appendChild: element => appended.push(element) },
  }
  return { document, appended }
}

test('every meta().stylesheets entry is also self-injected with the rc.5 tag convention', () => {
  const code = clientBundle()
  const keys = metaStylesheetKeys(code)
  assert.ok(keys.length > 0, 'the bundle ships at least one stylesheet')
  const covered = new Set(
    injectionStatements(code)
      .flatMap(statement => [...statement.matchAll(/JSON\.stringify\((".*?")\)/g)].map(match => JSON.parse(match[1])))
      .filter(value => value.startsWith(`${manifest.name}/`)),
  )
  for (const key of keys) {
    const tagId = `${manifest.name}/${key}`
    assert.ok(covered.has(tagId), `${tagId} is not covered by a data-plugin-css self-injection`)
  }
})

test('self-injection appends a deduped <style data-plugin-css> per stylesheet', () => {
  const statements = injectionStatements(clientBundle())
  assert.ok(statements.length > 0, 'no data-plugin-css injection found in the factory')

  const { document, appended } = stubDocument()
  const __dshStyleTags = []
  const sandbox = { document, JSON, __dshStyleTags, __dshMetaConsumed: false }
  for (const statement of statements) vm.runInNewContext(statement, sandbox)
  assert.equal(appended.length, statements.length)
  assert.deepEqual(__dshStyleTags, appended, 'every injected tag is captured for unload')
  for (const tag of appended) {
    assert.equal(tag.dataset.plugin, manifest.name)
    assert.equal(typeof tag.dataset.pluginCss, 'string')
    assert.ok(tag.dataset.pluginCss.startsWith(`${manifest.name}/`))
    assert.ok(tag.textContent.length > 0, `${tag.dataset.pluginCss} injects empty CSS`)
  }

  // A host that already installed the same tag id (0.2.3 envelope consumer or a
  // second plugin instance) must not get a duplicate rule.
  for (const tag of appended) document.existing.add(tag.dataset.pluginCss)
  for (const statement of statements) vm.runInNewContext(statement, sandbox)
  assert.equal(appended.length, statements.length, 'no tag is appended twice')
})

test('consuming the envelope drops every fallback tag and blocks injection', () => {
  const code = clientBundle()
  const { document, appended } = stubDocument()
  const sandbox = { document, JSON, __dshStyleTags: [], __dshMetaConsumed: false }

  // Pre-consumption (rc.5): the fallback injects.
  for (const statement of injectionStatements(code)) vm.runInNewContext(statement, sandbox)
  assert.equal(appended.length, injectionStatements(code).length)
  const injected = appended.slice()
  for (const tag of injected) {
    tag.removed = false
    tag.remove = () => { tag.removed = true }
  }

  // The host calls meta(): the envelope is consumed, fallback tags are dropped.
  const meta = vm.runInNewContext(`(${metaFunctionSource(code)})`, sandbox)
  vm.createContext(sandbox)
  const result = meta()
  assert.equal(sandbox.__dshMetaConsumed, true, 'calling meta() marks the envelope as consumed')
  assert.ok(Object.keys(result.stylesheets).length > 0, 'meta() still returns the stylesheets')
  assert.equal(sandbox.__dshStyleTags.length, 0, 'the fallback tags are forgotten once the host owns the CSS')
  for (const tag of injected) assert.equal(tag.removed, true, 'the fallback tag is removed on consumption')

  // A late second injection attempt installs nothing.
  for (const statement of injectionStatements(code)) vm.runInNewContext(statement, sandbox)
  assert.equal(appended.length, injected.length, 'no factory-owned copy lands after consumption')
})


test('a pre-0.2.3 fallback never duplicates a host-installed stylesheet', () => {
  const statements = injectionStatements(clientBundle())
  const keys = metaStylesheetKeys(clientBundle())
  const { document, appended } = stubDocument()
  document.hostExisting.add(keys[0])
  const sandbox = { document, JSON, __dshStyleTags: [], __dshMetaConsumed: false }
  vm.runInNewContext(statements[0], sandbox)
  assert.equal(appended.length, 0, 'the alpha.3 DocumentStyles element is recognized by data-plugin/data-path')
})

test('the injected styles are removed on unload and re-appended on re-apply', () => {
  const code = clientBundle()
  const wrapper = unloadWrapper(code)
  const appended = []
  const document = {
    querySelector: () => null,
    head: { appendChild: element => { element.isConnected = true; appended.push(element) } },
  }
  const tag = {
    dataset: { pluginCss: `${manifest.name}/x.module.css` },
    isConnected: true,
    removed: false,
    remove() { this.removed = true; this.isConnected = false },
  }
  const effects = []
  const moduleObject = { exports: { apply: () => 'applied' } }
  vm.runInNewContext(`var __dshMetaConsumed = false;\nvar __dshStyleTags = [injectedTag];\n` + wrapper, {
    module: moduleObject,
    injectedTag: tag,
    document,
  })
  const result = moduleObject.exports.apply({ effect: cleanup => effects.push(cleanup) })
  assert.equal(result, 'applied', 'apply still returns the wrapped result')
  assert.equal(effects.length, 1, 'one cleanup is registered through ctx.effect')
  assert.equal(appended.length, 0, 'a connected tag is not re-appended')
  effects[0]()()
  assert.equal(tag.removed, true, 'the injected style tag is removed on unload')
  assert.equal(tag.isConnected, false)

  // Cordis may call apply() again on a fresh context without re-running the factory
  // (service reload); the styles must come back with it.
  moduleObject.exports.apply({ effect: cleanup => effects.push(cleanup) })
  assert.equal(appended.length, 1, 'a detached tag is re-appended on re-apply')
  assert.equal(tag.isConnected, true)
})

test('a consuming host retires the fallback tags on the next apply', () => {
  const code = clientBundle()
  const wrapper = unloadWrapper(code)
  const appended = []
  const document = {
    querySelector: () => null,
    head: { appendChild: element => { element.isConnected = true; appended.push(element) } },
  }
  const tag = {
    dataset: { pluginCss: `${manifest.name}/x.module.css` },
    isConnected: true,
    removed: false,
    remove() { this.removed = true; this.isConnected = false },
  }
  const effects = []
  const moduleObject = { exports: { apply: () => 'applied' } }
  // The envelope was already consumed (0.2.3 host called meta()): the host's
  // DocumentStyles owns the CSS and the fallback copy must be dropped, not re-appended.
  vm.runInNewContext(`var __dshMetaConsumed = true;\nvar __dshStyleTags = [injectedTag];\n` + wrapper, {
    module: moduleObject,
    injectedTag: tag,
    document,
  })
  moduleObject.exports.apply({ effect: cleanup => effects.push(cleanup) })
  assert.equal(tag.removed, true, 'the fallback tag is removed once the host owns the CSS')
  assert.equal(appended.length, 0, 'a consumed host never gets a factory-owned copy re-appended')
  assert.equal(effects.length, 0, 'no unload cleanup is needed for dropped tags')
})
