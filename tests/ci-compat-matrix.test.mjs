import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { compareVersions, compatibilityMatrix } from '../tools/ci-compat-matrix.mjs'

test('compatibility matrix puts coverage on the newest host line', () => {
  const matrix = compatibilityMatrix()
  const covered = matrix.include.filter(lane => lane.coverage)
  assert.equal(covered.length, 1)
  assert.equal(covered[0].dsh, '0.4.1-alpha.1')
})

test('the CI matrix includes every newly verified 0.4.x prerelease line and all sixteen lanes', () => {
  const lanes = compatibilityMatrix().include
  assert.equal(lanes.length, 16)
  assert.deepEqual(lanes.map(lane => lane.dsh), [
    '0.2.2-rc.3', '0.2.2-rc.5', '0.2.3-alpha.3', '0.2.3-alpha.4', '0.3.0-alpha.1',
    '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5',
    '0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-alpha.3', '0.4.0-rc.1',
    '0.4.0-rc.2', '0.4.1-alpha.1',
  ])
})

test('adding a newer prerelease moves coverage without editing the gate', () => {
  const matrix = compatibilityMatrix([
    { dsh: '0.2.3-alpha.3', browser_suite: 'smoke' },
    { dsh: '0.2.3-alpha.4', browser_suite: 'smoke' },
    { dsh: '0.3.0-alpha.1', browser_suite: 'smoke' },
  ])
  assert.deepEqual(matrix.include.map(lane => lane.coverage), [false, false, true])
})

test('version precedence follows semver release and prerelease ordering', () => {
  assert.ok(compareVersions('0.2.3-alpha.10', '0.2.3-alpha.3') > 0)
  assert.ok(compareVersions('0.2.3', '0.2.3-alpha.10') > 0)
  assert.ok(compareVersions('0.2.3-rc.1', '0.2.3-alpha.10') > 0)
  assert.ok(compareVersions('0.2.3-alpha.3', '0.2.2-rc.5') > 0)
  assert.ok(compareVersions('0.3.0-alpha.1', '0.2.3-alpha.10') > 0)
  assert.ok(compareVersions('0.3.0-rc.1', '0.3.0-alpha.1') > 0)
  assert.ok(compareVersions('0.4.0-alpha.1', '0.3.0-rc.5') > 0)
  assert.ok(compareVersions('0.4.0-alpha.2', '0.4.0-alpha.1') > 0)
  assert.ok(compareVersions('0.4.0-alpha.3', '0.4.0-alpha.2') > 0)
  assert.ok(compareVersions('0.4.0-rc.1', '0.4.0-alpha.3') > 0)
  assert.ok(compareVersions('0.4.0-rc.2', '0.4.0-rc.1') > 0)
  assert.ok(compareVersions('0.4.1-alpha.1', '0.4.0-rc.2') > 0)
  assert.equal(compareVersions('0.2.3-alpha.3+build.1', '0.2.3-alpha.3'), 0)
})

test('CI workspace maps the exact published cordis and schemastery ranges for the 0.4.x prerelease lines', () => {
  const source = readFileSync(new URL('../tools/ci-workspace.mjs', import.meta.url), 'utf8')
  for (const [version, cordis, schemastery] of [
    ['0.4.0-alpha.2', '~4.2.2-alpha.4', '~3.20.2-alpha.4'],
    ['0.4.0-alpha.3', '~4.2.2-alpha.4', '~3.20.2-alpha.4'],
    ['0.4.0-rc.1', '~4.3.0', '~3.21.0'],
    ['0.4.0-rc.2', '~4.3.0', '~3.21.0'],
    ['0.4.1-alpha.1', '~4.3.1-alpha.1', '~3.21.1-alpha.1'],
  ]) {
    const start = source.indexOf(`'${version}': {`)
    assert.ok(start >= 0, `${version} has an explicit line entry`)
    const entry = source.slice(start, source.indexOf('\n  },', start) + 5)
    assert.ok(entry.includes(`ranges: { '@deepseek-ai/cordis': '${cordis}', '@deepseek-ai/schemastery': '${schemastery}' }`))
    assert.match(entry, /react19Client: true/)
  }
})
