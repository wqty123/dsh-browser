// Regression for the rc.5 blank sidebar: 0.2.2-rc.5's client-module loader never consumes
// `meta().stylesheets`, so a bundle that only ships that envelope renders unstyled and the
// native viewport flex chain collapses to a 0-height guest surface. Every stylesheet must
// therefore also self-inject as `<style data-plugin-css>`, the way rc.5 built-ins deliver CSS,
// and the injected tags must be removed on unload. On 0.2.3 they must not install at all:
// DocumentStyles already owns the same CSS, and a second factory-owned copy can go stale while
// its stable Lightning CSS class names still match the current toolbar DOM.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { clientBundle } from './helpers/client-build.mjs'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

/** Stylesheet keys handed to the host through `meta().stylesheets`. */
function metaStylesheetKeys(code) {
  const metaIndex = code.indexOf('meta: () => ({ stylesheets: {')
  assert.notEqual(metaIndex, -1, 'the 0.2.3 stylesheets envelope is still emitted')
  const tail = code.slice(metaIndex)
  return [...tail.matchAll(/"([^"]+)": \{ text:/g)].map(match => match[1])
}

/** The factory-scope `<style data-plugin-css>` self-injection statements. */
function injectionStatements(code) {
  return code.match(/if \(!__dshMetaStyles && typeof document !== "undefined" && document\.querySelector\("style\[data-plugin="[^\n]*\}\n/g) ?? []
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
  const sandbox = { document, JSON, __dshStyleTags, __dshMetaStyles: false }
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

test('0.2.3 hosts use only the meta().stylesheets ownership path', () => {
  const code = clientBundle()
  const start = code.indexOf('var __dshMetaStyles = false;')
  const end = code.indexOf('if (!__dshMetaStyles', start)
  assert.notEqual(start, -1, 'the bundle carries the host-capability gate')
  assert.notEqual(end, -1, 'the gate precedes the fallback injections')
  const gate = code.slice(start, end)

  for (const [version, expected] of [
    ['0.2.2-rc.5', false],
    ['0.2.3-alpha.3', true],
    ['1.0.0', true],
  ]) {
    const sandbox = { __DSH_BOOT__: { release: { version } } }
    vm.runInNewContext(gate, sandbox)
    assert.equal(sandbox.__dshMetaStyles, expected, `${version} chooses the wrong stylesheet delivery path`)
  }

  const { document, appended } = stubDocument()
  const __dshStyleTags = []
  const sandbox = { document, JSON, __dshStyleTags, __dshMetaStyles: true }
  for (const statement of injectionStatements(code)) vm.runInNewContext(statement, sandbox)
  assert.equal(appended.length, 0, 'a 0.2.3 host must not receive duplicate factory-owned stylesheet copies')
  assert.equal(__dshStyleTags.length, 0)
})

test('a pre-0.2.3 fallback never duplicates a host-installed stylesheet', () => {
  const statements = injectionStatements(clientBundle())
  const keys = metaStylesheetKeys(clientBundle())
  const { document, appended } = stubDocument()
  document.hostExisting.add(keys[0])
  const sandbox = { document, JSON, __dshStyleTags: [], __dshMetaStyles: false }
  vm.runInNewContext(statements[0], sandbox)
  assert.equal(appended.length, 0, 'the alpha.3 DocumentStyles element is recognized by data-plugin/data-path')
})

test('the injected styles are removed on unload and re-appended on re-apply', () => {
  const code = clientBundle()
  const wrapper = unloadWrapper(code)
  const appended = []
  const document = { head: { appendChild: element => { element.isConnected = true; appended.push(element) } } }
  const tag = {
    dataset: { pluginCss: `${manifest.name}/x.module.css` },
    isConnected: true,
    removed: false,
    remove() { this.removed = true; this.isConnected = false },
  }
  const effects = []
  const moduleObject = { exports: { apply: () => 'applied' } }
  vm.runInNewContext(`var __dshStyleTags = [injectedTag];\n` + wrapper, {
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
