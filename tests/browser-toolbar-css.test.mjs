import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('packed alpha3 toolbar keeps disabled controls visibly disabled without label-quaternary', () => {
  const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.match(bundle, /--dsw-alias-label-quaternary,color-mix\(in srgb, var\(--dsw-alias-label-secondary\) 40%, transparent\)/)
})
