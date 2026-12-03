import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

function catalogNames() {
  const directory = 'src/tool-browser'
  const names = new Set()
  for (const file of readdirSync(directory)) {
    if (!/^tools-.*\.ts$/u.test(file)) continue
    for (const match of readFileSync(join(directory, file), 'utf8').matchAll(/name:\s*'(dsh_browser_[^']+)'/gu)) names.add(match[1])
  }
  return names
}

test('every catalog tool has an exact tool-reference entry', () => {
  const reference = readFileSync('docs/tool-reference.md', 'utf8')
  const missing = [...catalogNames()].filter(name => !reference.includes('`' + name + '`'))
  assert.deepEqual(missing.sort(), [])
})
