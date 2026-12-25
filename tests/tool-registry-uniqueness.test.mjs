// The registration order and loadable groups are the model-facing tool inventory.
// A duplicated name used to sit in REGISTRATION_ORDER (dsh_browser_task_status) and was
// invisible to the static namespace test, which only scanned tool definition files.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CORE_TOOLS, TOOL_GROUPS } from '../src/tool-browser/index.ts'
import { REGISTRATION_ORDER } from '../src/tool-browser/state.ts'

const duplicates = names => [...new Set(names.filter((name, index) => names.indexOf(name) !== index))]

test('registration order contains zero duplicate tool names', () => {
  assert.deepEqual(duplicates(REGISTRATION_ORDER), [], 'REGISTRATION_ORDER must list each tool once')
  assert.equal(new Set(REGISTRATION_ORDER).size, REGISTRATION_ORDER.length)
})

test('core and every loadable group contain zero duplicate tool names', () => {
  for (const [group, names] of Object.entries(TOOL_GROUPS)) {
    assert.deepEqual(duplicates(names), [], `group ${group} must not repeat a name`)
  }
  const groupedNames = [...CORE_TOOLS, ...Object.values(TOOL_GROUPS).flat()]
  assert.deepEqual(duplicates(groupedNames), [], 'a tool may belong to at most one main-agent group')
  const groupMembers = new Set(Object.values(TOOL_GROUPS).flat())
  assert.deepEqual([...CORE_TOOLS].filter(name => groupMembers.has(name)), [], 'no group may repeat a core tool')
})
