// The bundle patch must not depend on patch ordering against dsh-web-app (issue #132).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')

test('bundle patch keeps the upstream sidebar browser disabled in the preferred ordering', () => {
  assert.ok(/^- id: ui-sidebar-browser\s*\n\s+disabled: true\s*$/m.test(patch),
    'the disable is best-effort layout only; correctness comes from client coexistence')
})

test('bundle patch inserts the package root and its host subpaths', () => {
  for (const name of [
    'dsh-builtin-browser',
    'dsh-builtin-browser/browser',
    'dsh-builtin-browser/browser-electron',
    'dsh-builtin-browser/tool-browser',
    'dsh-builtin-browser/startpage',
  ]) {
    assert.ok(patch.includes(`name: ${name}`), `missing inserted row for ${name}`)
  }
})
