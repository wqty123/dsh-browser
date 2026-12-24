import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { applyHostPatch, hostPatchStatus, patchText, restoreHostPatch } from '../dsh-host-patch/apply.mjs'
import { hostPatchFixture } from './helpers/host-patch-fixture.mjs'

for (const release of ['v030-rc3', 'v030-rc4', 'v030-rc5']) {
  const spec = JSON.parse(fs.readFileSync(new URL(`../dsh-host-patch/${release}.json`, import.meta.url), 'utf8'))
  const fixture = (id, kind) => hostPatchFixture(id, kind, release)

  test(`${spec.version} anchors produce the exact embedded Desktop artifacts`, () => {
    for (const target of spec.targets) {
      assert.equal(patchText(fixture(target.id, 'before'), target), fixture(target.id, 'after'), target.id)
      assert.throws(() => patchText(fixture(target.id, 'after'), target), /already patched/, target.id)
    }
  })

  test(`patched ${spec.version} artifacts parse as ESM main/client and CJS preload`, t => {
    const directory = fs.mkdtempSync(join(tmpdir(), `dsh-${release}-parse-`))
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
    for (const [id, extension] of [['client', '.mjs'], ['main', '.mjs'], ['preload', '.cjs']]) {
      const file = join(directory, `${id}${extension}`)
      fs.writeFileSync(file, fixture(id, 'after'))
      const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
      assert.equal(result.status, 0, `${id}: ${result.stderr}`)
    }
  })

  test(`${spec.version} apply and restore are byte-identical across client, main and preload`, t => {
    const root = fs.mkdtempSync(join(tmpdir(), `dsh-${release}-apply-`))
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
}
