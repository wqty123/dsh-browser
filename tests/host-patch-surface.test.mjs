import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { measureSurface } from '../tools/report-host-patch-surface.mjs'

const budget = JSON.parse(readFileSync(new URL('../tools/host-patch-surface-budget.json', import.meta.url), 'utf8'))
const metrics = ['targets', 'edits', 'anchorBytes', 'replacementBytes', 'netAddedBytes']

function assertWithinBudget(actual, limit, label) {
  for (const metric of metrics) {
    assert.ok(actual[metric] <= limit[metric], `${label} ${metric} grew from ${limit[metric]} to ${actual[metric]}; reduce the host patch surface or deliberately update tools/host-patch-surface-budget.json`)
  }
}

test('host patch surface cannot grow without an explicit budget decision', () => {
  const report = measureSurface()
  assert.equal(report.schema, 1)
  assert.equal(report.specs.length, 4)
  assertWithinBudget(report.totals, budget.totals, 'total')
  for (const spec of report.specs) assertWithinBudget(spec, budget.specs[spec.file], spec.file)
})
