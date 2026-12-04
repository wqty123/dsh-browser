// The staged manifest must keep `files`, and the staged tree must contain every runtime path.
//
// This is the regression that shipped 1.0.3 without `browser-extension/`: `native-host/install.mjs`
// imports it, so every native-host registration died with ERR_MODULE_NOT_FOUND on a real install.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stagePublishManifest } from '../scripts/publish-manifest.mjs'
import { missingConsumerPaths, zeroByteFiles, CONSUMER_PATHS, releaseEvidence } from '../scripts/pack.mjs'

test('the staged manifest keeps the files list that governs the tarball', () => {
  const manifest = {
    name: 'x', version: '1.0.0',
    exports: { './client': './src/client/index.ts' },
    publishConfig: { exports: { './client': './lib/client.js' } },
    peerDependencies: { '@deepseek-ai/cordis': 'workspace:^' },
    files: ['lib', 'browser-extension', 'native-host'],
    scripts: { build: 'x' },
  }
  const { manifest: staged } = stagePublishManifest(manifest)
  assert.deepEqual(staged.files, ['lib', 'browser-extension', 'native-host'], 'files decides what a consumer receives')
  assert.equal(staged.scripts, undefined)
})

test('a staged tree missing a runtime path is refused', () => {
  const root = mkdtempSync(join(tmpdir(), 'pack-guard-'))
  try {
    for (const path of CONSUMER_PATHS) {
      const file = join(root, path)
      mkdirSync(join(file, '..'), { recursive: true })
      writeFileSync(file, '')
    }
    assert.deepEqual(missingConsumerPaths(root), [], 'a complete tree passes')
    rmSync(join(root, 'browser-extension', 'constants.mjs'))
    assert.deepEqual(missingConsumerPaths(root), ['browser-extension/constants.mjs'], 'the exact path is named')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
test('an empty file in the staged tree is reported, so it cannot be published', () => {
  const root = mkdtempSync(join(tmpdir(), 'pack-empty-'))
  try {
    mkdirSync(join(root, 'dsh-host-patch'), { recursive: true })
    writeFileSync(join(root, 'dsh-host-patch', 'v023-alpha3-revision4.json.gz'), Buffer.alloc(0))
    writeFileSync(join(root, 'dsh-host-patch', 'ok.json'), '{}')
    assert.deepEqual(zeroByteFiles(root), ['dsh-host-patch/v023-alpha3-revision4.json.gz'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('release evidence records tarball digest, size, toolchain, and dependency ranges', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-pack-evidence-'))
  try {
    const tarball = join(root, 'release.tgz')
    writeFileSync(tarball, 'release-bytes')
    const evidence = releaseEvidence(tarball, {
      name: 'dsh-builtin-browser', version: '1.2.1',
      dependencies: { katex: '0.16.25' }, peerDependencies: { '@deepseek-ai/cordis': 'workspace:^' },
    }, { integrity: 'sha512-test', shasum: 'abc', files: [{}] })
    assert.equal(evidence.schema, 'dsh.browser.release-evidence/v1')
    assert.equal(evidence.tarball.bytes, 13)
    assert.match(evidence.tarball.sha256, /^[0-9a-f]{64}$/)
    assert.equal(evidence.tarball.npmIntegrity, 'sha512-test')
    assert.equal(evidence.tarball.fileCount, 1)
    assert.equal(evidence.dependencies.dependencies.katex, '0.16.25')
    assert.equal(JSON.stringify(evidence).includes('release-bytes'), false, 'evidence contains metadata, not package contents')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('export fixup preserves the manifest files list as the package authority', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-fix-exports-'))
  try {
    mkdirSync(join(root, 'scripts'), { recursive: true })
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', files: ['sentinel'] }))
    copyFileSync(new URL('../scripts/fix-exports.mjs', import.meta.url), join(root, 'scripts', 'fix-exports.mjs'))
    const run = spawnSync(process.execPath, [join(root, 'scripts', 'fix-exports.mjs')], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr || run.stdout)
    const fixed = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    assert.deepEqual(fixed.files, ['sentinel'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
