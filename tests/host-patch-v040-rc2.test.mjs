import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { applyHostPatch, hostPatchStatus, patchText, restoreHostPatch } from '../dsh-host-patch/apply.mjs'
import { hostPatchFixture } from './helpers/host-patch-fixture.mjs'

const release = 'v040-rc2'
const spec = JSON.parse(fs.readFileSync(new URL('../dsh-host-patch/v040-rc2.json', import.meta.url), 'utf8'))
const fixture = (id, kind) => hostPatchFixture(id, kind, release)

test('0.4.0-rc.2 anchors produce the exact embedded Desktop artifacts', () => {
  for (const target of spec.targets) {
    assert.equal(patchText(fixture(target.id, 'before'), target), fixture(target.id, 'after'), target.id)
    assert.throws(() => patchText(fixture(target.id, 'after'), target), /already patched/, target.id)
  }
})

test('patched 0.4.0-rc.2 artifacts parse as ESM main/client and CJS preload', t => {
  const directory = fs.mkdtempSync(join(tmpdir(), 'dsh-v040-rc2-parse-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  for (const [id, extension] of [['client', '.mjs'], ['main', '.mjs'], ['preload', '.cjs']]) {
    const file = join(directory, `${id}${extension}`)
    fs.writeFileSync(file, fixture(id, 'after'))
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
    assert.equal(result.status, 0, `${id}: ${result.stderr}`)
  }
})

test('0.4.0-rc.2 apply and restore are byte-identical across client, main and preload', t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'dsh-v040-rc2-apply-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const client = join(root, 'sidebar')
  const desktop = join(root, 'desktop')
  for (const directory of [join(client, 'lib'), join(desktop, 'lib')]) fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(join(client, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-client-ui-sidebar-right', version: spec.version }))
  fs.writeFileSync(join(desktop, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop', version: spec.version }))
  const files = {
    client: join(client, 'lib/client.js'),
    main: join(desktop, 'lib/main.js'),
    preload: join(desktop, 'lib/preload-app.cjs'),
  }
  for (const [id, file] of Object.entries(files)) fs.writeFileSync(file, fixture(id, 'before'))

  assert.deepEqual(hostPatchStatus([client, desktop]), { status: 'absent' })
  assert.deepEqual(applyHostPatch([client, desktop]), { status: 'applied', changed: true })
  assert.deepEqual(hostPatchStatus([client, desktop]), { status: 'applied' })
  for (const [id, file] of Object.entries(files)) {
    assert.equal(fs.readFileSync(file, 'utf8'), fixture(id, 'after'), `${id} patched bytes`)
    assert.equal(fs.readFileSync(`${file}.before-dsh-host-patch`, 'utf8'), fixture(id, 'before'), `${id} backup bytes`)
  }

  assert.deepEqual(restoreHostPatch([client, desktop]), { status: 'absent', changed: true })
  for (const [id, file] of Object.entries(files)) {
    assert.equal(fs.readFileSync(file, 'utf8'), fixture(id, 'before'), `${id} restored bytes`)
  }
})

test('0.4.0-rc.2 keeps the exact native targets and pristine Desktop hashes', () => {
  assert.equal(spec.version, '0.4.0-rc.2')
  assert.equal(spec.native, true)
  assert.equal(spec.revision, 10)
  assert.deepEqual(spec.targets.map(target => target.id), ['client', 'main', 'preload'])
  assert.equal(spec.targets.find(target => target.id === 'client').sha256, undefined)
  assert.equal(spec.targets.find(target => target.id === 'main').sha256, 'beacb2c0c036802ffb4f16fdd10e899bde4e55c48cffdfb82a92c7a3eb693c23')
  assert.equal(spec.targets.find(target => target.id === 'preload').sha256, 'e5e5ac2916ff556ad53de4eb0000d82b58a3af85f0368c6b2585187d56f05ff0')
})

test('0.4.0-rc.2 client resolves the Web CSS-module build prefixes from the target text', () => {
  const client = spec.targets.find(target => target.id === 'client')
  const substitute = text => text
    .replaceAll('acoR2W_', 'P3OORG_')
    .replaceAll('p2k40q_', 'geFEbW_')
    .replaceAll('RwosdG_', '_1kL45W_')
  assert.equal(patchText(substitute(fixture('client', 'before')), client), substitute(fixture('client', 'after')))
})

test('0.4.0-rc.2 is an exact-version boundary and every older supported spec is still selected', t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'dsh-host-patch-rc2-boundary-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const status = version => {
    const directory = fs.mkdtempSync(join(root, 'v-'))
    fs.writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-client-ui-sidebar-right', version }))
    return hostPatchStatus(directory)
  }
  assert.equal(status('0.4.0-rc.2').status, 'anchors mismatch', 'rc.2 is recognized; only its missing bundle refuses')
  assert.equal(status('0.4.0-alpha.2').status, 'unsupported version', 'alpha.2 still has no Desktop host-patch spec')
  assert.equal(status('0.4.0-alpha.3').status, 'unsupported version', 'alpha.3 still has no Desktop host-patch spec')
  assert.equal(status('0.4.1-alpha.1').status, 'anchors mismatch', 'alpha.1 has its own exact Desktop host-patch spec')
  assert.equal(status('0.4.1-alpha.2').status, 'unsupported version', 'the next unverified alpha is not claimed')
  assert.equal(status('0.4.0').status, 'unsupported version', 'stable 0.4.0 is not claimed by an exact host-patch spec')
  for (const version of ['0.2.2-rc.3', '0.2.2-rc.5', '0.2.3-alpha.3', '0.2.3-alpha.4', '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-alpha.1', '0.4.0-rc.1']) {
    assert.equal(status(version).status, 'anchors mismatch', `${version} keeps its exact spec`)
  }
})