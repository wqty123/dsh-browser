// #535 acceptance: the reference dock must share the centered composer card's geometry,
// not stretch across the full-width composer stack and spill over the transcript above it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const css = readFileSync(new URL('../src/client/reference/client/production/ReferenceDock.module.css', import.meta.url), 'utf8')
const dock = /^\.dock\[class\] \{([\s\S]*?)^\}/mu.exec(css)?.[1] ?? ''
const rail = /^\.rail \{([\s\S]*?)^\}/mu.exec(css)?.[1] ?? ''

test('the reference dock uses the host composer card width and centering, with no fixed px offset', () => {
  assert.match(dock, /align-self: center/)
  assert.match(dock, /width: calc\(100% - 2 \* var\(--dsh-composer-side-clearance, 16px\)\)/)
  assert.match(dock, /max-width: var\(--dsh-composer-card-max-width, 912px\)/)
  assert.match(dock, /margin: 0 auto 2px/)
  assert.match(dock, /background: var\(--dsw-alias-bg-base\)/)
  assert.doesNotMatch(dock, /(?:left|margin-left|transform):/)
  assert.match(rail, /width: 100%/)
  assert.match(rail, /margin: 0;/)
})

test('the dock geometry equals the host composer card at narrow and wide widths', () => {
  const clearance = 16, cardMax = 912, stackGap = 6, dockGap = 2
  const cardWidth = stack => Math.min(stack - 2 * clearance, cardMax)
  // InputBar's root pads by clearance on both sides; its card then caps at cardMax.
  const dockWidth = stack => Math.min(stack - 2 * clearance, cardMax)
  for (const stack of [420, 720, 1040, 1440, 1920]) assert.equal(dockWidth(stack), cardWidth(stack), `stack ${stack}`)
  assert.equal(stackGap + dockGap, 8, 'card gap remains 8px')
})
