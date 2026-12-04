import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { bundledPnpmScript, resolvePackageManager } from '../scripts/electron-package-bootstrap.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh electron bootstrap '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('the DSH runtime pnpm is discovered beside the runtime Node binary', t => {
  const root = fixture(t)
  const dependencies = join(root, 'runtime', 'primary-runtime', 'dependencies')
  const pnpm = join(dependencies, 'pnpm', 'bin', 'pnpm.mjs')
  mkdirSync(join(dependencies, 'node', 'bin'), { recursive: true })
  mkdirSync(join(dependencies, 'pnpm', 'bin'), { recursive: true })
  writeFileSync(pnpm, '// pnpm\n')
  assert.equal(bundledPnpmScript({ PATH: '' }, join(dependencies, 'node', 'bin', 'node')), pnpm)
  assert.equal(bundledPnpmScript({ PATH: '' }, join(dependencies, 'node', 'node.exe')), pnpm)
})

test('the Desktop bundled pnpm is discovered from the packaged executable layout', t => {
  const root = fixture(t)
  const executable = join(root, 'DeepSeek Harness.exe')
  const pnpm = join(root, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')
  mkdirSync(join(root, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin'), { recursive: true })
  writeFileSync(pnpm, '// pnpm\n')
  assert.equal(bundledPnpmScript({ PATH: '' }, executable), pnpm)
  const manager = resolvePackageManager({ PATH: '' }, executable, 'win32')
  assert.equal(manager?.label, 'DSH bundled pnpm')
  assert.deepEqual(manager?.args, [pnpm])
})

test('an explicit pnpm override wins and a managerless host is reported honestly', t => {
  const root = fixture(t)
  const pnpm = join(root, 'pnpm.mjs')
  writeFileSync(pnpm, '// pnpm\n')
  assert.equal(bundledPnpmScript({ PATH: '', DSH_BROWSER_PNPM: pnpm }, join(root, 'node')), pnpm)
  assert.equal(resolvePackageManager({ PATH: '' }, join(root, 'missing-node'), 'linux'), undefined)
})
