import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BROWSER_FEATURES, BROWSER_FEATURE_MAP, featuresForTool } from '../src/compat/feature-catalog.ts'
import { BROWSER_ERROR_TAXONOMY, BROWSER_ERROR_CODES } from '../src/compat/error-codes.ts'
import { CORE_TOOLS, TOOL_GROUPS } from '../src/tool-browser/index.ts'

const catalogedTools = () => new Set(BROWSER_FEATURES.flatMap(feature => feature.tools))
const registeredTools = () => new Set([...CORE_TOOLS, ...Object.values(TOOL_GROUPS).flat()])

test('feature ids are stable unique registrations and every tool has a feature', () => {
  const ids = BROWSER_FEATURES.map(feature => feature.id)
  assert.equal(new Set(ids).size, ids.length)
  const missing = [...registeredTools()].filter(tool => !catalogedTools().has(tool))
  assert.deepEqual(missing, [])
  for (const feature of BROWSER_FEATURES) assert.equal(BROWSER_FEATURE_MAP.get(feature.id), feature)
  assert.ok(featuresForTool('dsh_browser_click').some(feature => feature.id === 'browser.interaction'))
})

test('feature fallback is explicit and never automatic in the baseline catalog', () => {
  for (const feature of BROWSER_FEATURES) {
    if (feature.fallback !== undefined) assert.equal(feature.fallback.automatic, false)
  }
})

test('error taxonomy is unique, serializable and covers core policy decisions', () => {
  const codes = BROWSER_ERROR_TAXONOMY.map(item => item.code)
  assert.equal(new Set(codes).size, codes.length)
  for (const code of ['BROWSER_EXECUTE_DISABLED', 'BROWSER_DOWNLOAD_DISABLED', 'BROWSER_AUTH_DISABLED', 'BROWSER_AUTH_WRITE_DISABLED', 'BROWSER_CARRIER_CAPABILITY_UNAVAILABLE']) {
    assert.equal(BROWSER_ERROR_CODES.has(code), true, `${code} is registered`)
  }
  assert.deepEqual(JSON.parse(JSON.stringify(BROWSER_ERROR_TAXONOMY)), BROWSER_ERROR_TAXONOMY)
})
