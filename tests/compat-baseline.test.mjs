import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { CORE_TOOLS, TOOL_GROUPS } from '../src/tool-browser/index.ts'

const baseline = JSON.parse(readFileSync(new URL('./fixtures/tool-surface-baseline.json', import.meta.url), 'utf8'))
const sort = values => [...values].sort()

test('current tool surface remains an explicit baseline for compatibility refactors', () => {
  assert.deepEqual(sort(CORE_TOOLS), baseline.core)
  assert.deepEqual(Object.fromEntries(Object.entries(TOOL_GROUPS).map(([name, tools]) => [name, sort(tools)])), baseline.groups)
})
