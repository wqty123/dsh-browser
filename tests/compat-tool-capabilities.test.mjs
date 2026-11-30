// WP16: every model-facing browser tool declares, through the feature catalog, the features and
// policy gates it depends on, and registration cannot drift from the catalog unnoticed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BROWSER_FEATURES } from '../src/compat/feature-catalog.ts'
import { BROWSER_TOOL_DECLARATIONS, BROWSER_TOOL_NAMES, ESCAPE_TOOLS, toolCapabilityDeclaration, toolCatalogDrift } from '../src/compat/tool-capabilities.ts'
import { CORE_TOOLS, LOAD_TOOL, TOOL_GROUPS } from '../src/tool-browser/index.ts'
import { REGISTRATION_ORDER } from '../src/tool-browser/state.ts'
import { CODE_TOOL } from '../src/tool-browser/code-tool.ts'

const TOOL_SOURCES = ['tools-navigation', 'tools-observation', 'tools-interaction', 'tools-debug', 'tools-reference']
const defined = () => new Set(TOOL_SOURCES.flatMap(file => [...readFileSync(new URL(`../src/tool-browser/${file}.ts`, import.meta.url), 'utf8').matchAll(/name: '(dsh_browser_[a-z0-9_]+)'/g)].map(match => match[1])))

test('every defined, core, grouped, loader and code tool has exactly one declaration', () => {
  const surface = new Set([...defined(), ...REGISTRATION_ORDER, ...CORE_TOOLS, ...Object.values(TOOL_GROUPS).flat(), LOAD_TOOL, CODE_TOOL])
  assert.deepEqual(toolCatalogDrift(surface), { uncataloged: [], unregistered: [] })
  assert.equal(BROWSER_TOOL_NAMES.length, new Set(BROWSER_TOOL_NAMES).size)
  assert.equal(BROWSER_TOOL_DECLARATIONS.size, surface.size)
  for (const tool of surface) assert.ok(toolCapabilityDeclaration(tool).features.length > 0, `${tool} is served by a feature`)
})

test('registration order lists every defined tool once', () => {
  assert.deepEqual([...REGISTRATION_ORDER].sort(), [...defined()].sort())
})

test('drift is detected in both directions', () => {
  const drift = toolCatalogDrift([...BROWSER_TOOL_NAMES.filter(tool => tool !== 'dsh_browser_screenshot'), 'dsh_browser_new_thing'])
  assert.deepEqual(drift, { uncataloged: ['dsh_browser_new_thing'], unregistered: ['dsh_browser_screenshot'] })
})

test('declarations are derived from the catalog, not a second map', () => {
  for (const declaration of BROWSER_TOOL_DECLARATIONS.values()) {
    const serving = BROWSER_FEATURES.filter(feature => feature.tools.includes(declaration.tool))
    assert.deepEqual(declaration.features, serving.map(feature => feature.id))
    assert.deepEqual([...declaration.gates].sort(), [...new Set(serving.flatMap(feature => feature.gates))].sort())
  }
})

test('gated and escape tools are explicit', () => {
  for (const tool of ['dsh_browser_execute', 'dsh_browser_do', CODE_TOOL]) assert.deepEqual(toolCapabilityDeclaration(tool).gates, ['execute'])
  assert.deepEqual(toolCapabilityDeclaration('dsh_browser_download').gates, ['download'])
  assert.deepEqual(toolCapabilityDeclaration('dsh_browser_auth').gates, ['credentialRead', 'credentialWrite'])
  assert.deepEqual([...ESCAPE_TOOLS].sort(), ['dsh_browser_doctor', 'dsh_browser_help', LOAD_TOOL].sort())
  for (const tool of ESCAPE_TOOLS) assert.equal(toolCapabilityDeclaration(tool).escape, true)
  assert.deepEqual(toolCapabilityDeclaration(LOAD_TOOL).features, ['browser.guidance'])
})

test('automated reference capture is not served by the manual reference feature', () => {
  assert.deepEqual(toolCapabilityDeclaration('dsh_browser_reference_capture').features, ['reference.capture'])
  assert.ok(toolCapabilityDeclaration('dsh_browser_screenshot').capabilities.includes('screenshot'))
})
