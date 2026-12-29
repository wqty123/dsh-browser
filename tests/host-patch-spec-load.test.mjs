// Issue #188: a shipped 1.2.0 tarball carried five 0-byte `v023-alpha3-revision*.json.gz` files, and
// the module-level `gunzipSync` in `apply.mjs` threw while `browser-electron` was imported — the fiber
// never activated, no browser provider was registered, and every browser tool failed. A broken spec is
// a fact to report, never a reason to lose the carrier.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { readSpec, readSpecs } from '../dsh-host-patch/spec-load.mjs'

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'spec-load-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return {
    root,
    write(name, bytes) {
      const file = join(root, name)
      writeFileSync(file, bytes)
      return pathToFileURL(file)
    },
  }
}

test('a gzipped spec reads back as the object it was', t => {
  const w = workspace(t)
  const url = w.write('ok.json.gz', gzipSync(Buffer.from(JSON.stringify({ version: '0.2.3-alpha.3' }), 'utf8')))
  assert.deepEqual(readSpec(url, { gzip: true }), { version: '0.2.3-alpha.3' })
})

test('an empty file is skipped instead of thrown', t => {
  const w = workspace(t)
  const url = w.write('empty.json.gz', Buffer.alloc(0))
  assert.equal(readSpec(url, { gzip: true }), undefined, 'a 0-byte revision must not throw')
})

test('a truncated gzip is skipped instead of thrown', t => {
  const w = workspace(t)
  const url = w.write('torn.json.gz', gzipSync(Buffer.from('{"version":', 'utf8')).subarray(0, 6))
  assert.equal(readSpec(url, { gzip: true }), undefined)
})

test('a missing file is skipped instead of thrown', t => {
  const w = workspace(t)
  assert.equal(readSpec(new URL(`file:///${join(w.root, 'absent.json.gz').split('\\').join('/')}`), { gzip: true }), undefined)
})

test('the list keeps every readable spec and drops only the broken ones', t => {
  const w = workspace(t)
  const good = w.write('r6.json.gz', gzipSync(Buffer.from(JSON.stringify({ version: '0.2.3-alpha.3', revision: 6 }), 'utf8')))
  const empty = w.write('r4.json.gz', Buffer.alloc(0))
  const good2 = w.write('r3.json.gz', gzipSync(Buffer.from(JSON.stringify({ version: '0.2.3-alpha.3', revision: 3 }), 'utf8')))
  const specs = readSpecs([good, empty, good2], { gzip: true })
  assert.deepEqual(specs.map(spec => spec.revision), [6, 3], 'the two readable revisions survive')
})

test('an uncompressed spec reads without gzip', t => {
  const w = workspace(t)
  const url = w.write('r2.json', Buffer.from(JSON.stringify({ revision: 2 }), 'utf8'))
  assert.deepEqual(readSpec(url), { revision: 2 })
})
test('alpha4 spec keeps exact native targets and release hashes', () => {
  const spec = JSON.parse(readFileSync(new URL('../dsh-host-patch/v023-alpha4.json', import.meta.url), 'utf8'))
  assert.equal(spec.version, '0.2.3-alpha.4')
  assert.equal(spec.native, true)
  assert.deepEqual(spec.targets.map(target => target.id), ['client', 'main', 'preload'])
  assert.equal(spec.targets.find(target => target.id === 'main').sha256, 'f355d6896094bd17d3f9fedeb2afd0fb0844d782b56987a8518272de6f881018')
  assert.equal(spec.targets.find(target => target.id === 'preload').sha256, '2e6c749ec60ff7109dcd344f673d29457d57fb83acfa4a7ded94bb68e775b358')
})

test('0.3.0-alpha.1 spec keeps exact native targets and release hashes', () => {
  const spec = JSON.parse(readFileSync(new URL('../dsh-host-patch/v030-alpha1.json', import.meta.url), 'utf8'))
  assert.equal(spec.version, '0.3.0-alpha.1')
  assert.equal(spec.native, true)
  assert.equal(spec.revision, 10)
  assert.deepEqual(spec.targets.map(target => target.id), ['client', 'main', 'preload'])
  assert.equal(spec.targets.find(target => target.id === 'main').sha256, '8298d8b91d6c75d41a34dc1410f7433d4c53b1ea419192e4cfc42b688c4ec3f0')
  assert.equal(spec.targets.find(target => target.id === 'preload').sha256, '2e6c749ec60ff7109dcd344f673d29457d57fb83acfa4a7ded94bb68e775b358')
})

test('0.3.0-rc.1 spec keeps exact native targets and release hashes', () => {
  const spec = JSON.parse(readFileSync(new URL('../dsh-host-patch/v030-rc1.json', import.meta.url), 'utf8'))
  assert.equal(spec.version, '0.3.0-rc.1')
  assert.equal(spec.native, true)
  assert.equal(spec.revision, 10)
  assert.deepEqual(spec.targets.map(target => target.id), ['client', 'main', 'preload'])
  assert.equal(spec.targets.find(target => target.id === 'main').sha256, '784a8a42fb5e281a43d557e720c57f802e6fb7f0d2f15260563ab4fb14427782')
  assert.equal(spec.targets.find(target => target.id === 'preload').sha256, '2e6c749ec60ff7109dcd344f673d29457d57fb83acfa4a7ded94bb68e775b358')
})


test('0.3.0-rc.2 spec keeps exact native targets and release hashes', () => {
  const spec = JSON.parse(readFileSync(new URL('../dsh-host-patch/v030-rc2.json', import.meta.url), 'utf8'))
  assert.equal(spec.version, '0.3.0-rc.2')
  assert.equal(spec.native, true)
  assert.equal(spec.revision, 10)
  assert.deepEqual(spec.targets.map(target => target.id), ['client', 'main', 'preload'])
  assert.equal(spec.targets.find(target => target.id === 'main').sha256, 'e82fe64425f60a1450b6cb69c2f62b79e54fdc1815350e53c4378d515187ab80')
  assert.equal(spec.targets.find(target => target.id === 'preload').sha256, '2e6c749ec60ff7109dcd344f673d29457d57fb83acfa4a7ded94bb68e775b358')
})

for (const [release, version, mainHash, preloadHash = '2e6c749ec60ff7109dcd344f673d29457d57fb83acfa4a7ded94bb68e775b358'] of [
  ['v030-rc3', '0.3.0-rc.3', '16a8072b06d3ffe223ae938053626ab507816d9a341be6ffe4264e4f9178d782'],
  ['v030-rc4', '0.3.0-rc.4', '51e29e769a85d4ff5181d9e9d838d981b98f292844ba690da335a8a1733c7b10'],
  ['v030-rc5', '0.3.0-rc.5', '70bd4320625b0237c1842e571d10aedfa1cd174e07c5a97555c345916e5ba5ab'],
  ['v040-alpha1', '0.4.0-alpha.1', '80057f5168328e6307017d57c21632b899a7a1a5bfb91b419038a3662af16440', 'e5e5ac2916ff556ad53de4eb0000d82b58a3af85f0368c6b2585187d56f05ff0'],
  ['v040-rc1', '0.4.0-rc.1', '980a9c33a88355ff92a39787dbd85f7c89676ff7abdc1d49887c732527ff5fd6', 'e5e5ac2916ff556ad53de4eb0000d82b58a3af85f0368c6b2585187d56f05ff0'],
  ['v040-rc2', '0.4.0-rc.2', 'beacb2c0c036802ffb4f16fdd10e899bde4e55c48cffdfb82a92c7a3eb693c23', 'e5e5ac2916ff556ad53de4eb0000d82b58a3af85f0368c6b2585187d56f05ff0'],
  ['v041-alpha1', '0.4.1-alpha.1', 'fd3da833e150c6db3f2fb92ae2710e2c4f7b5f86c5d8840328922f8c1cc57dc1', 'e5e5ac2916ff556ad53de4eb0000d82b58a3af85f0368c6b2585187d56f05ff0'],
]) test(`${version} spec keeps exact native targets and release hashes`, () => {
  const spec = JSON.parse(readFileSync(new URL(`../dsh-host-patch/${release}.json`, import.meta.url), 'utf8'))
  assert.equal(spec.version, version)
  assert.equal(spec.native, true)
  assert.equal(spec.revision, 10)
  assert.deepEqual(spec.targets.map(target => target.id), ['client', 'main', 'preload'])
  assert.equal(spec.targets.find(target => target.id === 'main').sha256, mainHash)
  assert.equal(spec.targets.find(target => target.id === 'preload').sha256, preloadHash)
})

test('apply.mjs still imports when a shipped revision is 0 bytes', async t => {
  const w = workspace(t)
  cpSync(join(process.cwd(), 'dsh-host-patch'), join(w.root, 'dsh-host-patch'), { recursive: true })
  const broken = join(w.root, 'dsh-host-patch', 'v023-alpha3-revision4.json.gz')
  writeFileSync(broken, Buffer.alloc(0))
  const module = await import(pathToFileURL(join(w.root, 'dsh-host-patch', 'apply.mjs')).href)
  assert.equal(typeof module.hostPatchStatus, 'function', 'the module loads and keeps its API')
})
