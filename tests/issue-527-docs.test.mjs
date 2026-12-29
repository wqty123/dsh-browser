// #527: user-facing documentation states the same zoom range and scope as the code.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('user docs state the 50%-200% cap, shortcuts and deferred scope', () => {
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
  const guide = read('../docs/user-guide.md')
  assert.match(guide, /describes 2\.0 functionality/)
  assert.match(guide, /## Sidebar browser controls/)
  assert.match(guide, /\*\*50%–200%\*\* in 10-point steps/)
  assert.match(guide, /300% value in the older shared-browser feature table is not a 2\.0 promise/)
  for (const needle of ['Ctrl+F', 'Ctrl+=', 'Ctrl+-', 'Ctrl+0', 'More actions', 'active/matches', 'Ctrl+Shift+T', '50%–200%']) {
    assert.ok(guide.includes(needle), `user guide lacks ${needle}`)
  }
  const limits = read('../docs/limitations.md')
  assert.match(limits, /## Browser chrome and display/)
  assert.match(limits, /Sidebar zoom is capped at 200%/)
  assert.match(limits, /Deferred to 2\.1/)
  assert.match(limits, /Not planned for 2\.x/)
  assert.match(read('../docs/README.md'), /\[User guide\]\(user-guide\.md\)/)
})
