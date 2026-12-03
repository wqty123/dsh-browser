import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// The a11y collector runs inside the page, so its complexity is part of the tool contract:
// maxNodes bounds output, not permission to do quadratic DOM work before producing it.
test('a11y collection indexes labels once and measures only inclusion candidates', () => {
  const source = readFileSync(new URL('../src/browser-electron/provider-observation.ts', import.meta.url), 'utf8')
  assert.ok(source.includes('const labelMaps = new WeakMap()'), 'labels are indexed per document')
  assert.equal(source.includes("document.querySelector('label[for='"), false,
    'no per-element label query: that made collection quadratic in the number of ids')

  const collector = source.indexOf('const maxNodes = ${String(maxNodes)}')
  const loop = source.indexOf('for (const el of doc.querySelectorAll', collector)
  const name = source.indexOf('const name = nameOf(el, role)', loop)
  const rect = source.indexOf('const a = absRect(el, el.ownerDocument)', loop)
  const visibility = source.indexOf('if (!includeHidden && !visible(el, a)) continue', loop)
  assert.ok(collector !== -1 && loop !== -1 && name !== -1 && rect !== -1 && visibility !== -1)
  assert.ok(name < rect && rect < visibility, 'cheap semantic filtering runs before layout measurement, and layout is measured once')
})
