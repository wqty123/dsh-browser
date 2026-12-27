// Slice 2: the default `dual` surface is one compatibility-checked ToolRuntime seen
// through two minimal projections chosen by ptcRuntimeActive().
import './helpers/register-fixture-compat-probes.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, PTC_PRIMITIVE_TOOLS, PTC_SURFACE_TOOLS, STANDARD_SHELL_TOOLS, STANDARD_SURFACE_TOOLS } from '../lib/tool-browser/index.js'

function mountSurface(config = {}, services = {}) {
  const tools = new Map()
  const options = new Map()
  const dispose = []
  const ctx = {
    tools: { ...services.tools, register: (tool, opts) => { tools.set(tool.name, tool); if (opts) options.set(tool.name, opts) } },
    systemPrompt: { section: () => {} },
    effect: fn => { const result = fn(); if (typeof result === 'function') dispose.push(result) },
    get: name => services[name],
  }
  apply(ctx, config)
  return { tools, options, dispose }
}

test('the default dual surface is the minimal standard mode: code plus four non-REPL shells', () => {
  const { tools } = mountSurface()
  assert.deepEqual([...tools.keys()].sort(), [...STANDARD_SURFACE_TOOLS].sort())
  assert.deepEqual([...tools.keys()].sort(), ['dsh_browser_code', ...STANDARD_SHELL_TOOLS].sort())
  for (const name of ['dsh_browser_snapshot', 'dsh_browser_tabs', 'dsh_browser_do', 'dsh_browser_load_tools', 'dsh_browser_a11y']) {
    assert.equal(tools.has(name), false, `${name} is not a standard-mode shell`)
  }
})

test('ptcRuntimeActive selects the seven-primitive PTC projection and keeps dsh_browser_code', () => {
  const { tools } = mountSurface({}, { ptcRuntime: {} })
  assert.deepEqual([...tools.keys()].sort(), [...PTC_SURFACE_TOOLS].sort())
  assert.equal(PTC_PRIMITIVE_TOOLS.length, 7)
  assert.equal(tools.has('dsh_browser_code'), true, 'the browser-owned REPL never steps aside for PTC')
  for (const name of ['dsh_browser_open', 'dsh_browser_tabs', 'dsh_browser_snapshot', 'dsh_browser_do', 'dsh_browser_web_fetch', 'dsh_browser_screenshot', 'dsh_browser_request_takeover']) {
    assert.ok(tools.has(name), `${name} is one of the seven PTC primitives (act=do, fetch=web_fetch)`)
  }
  for (const name of ['dsh_browser_click', 'dsh_browser_a11y', 'dsh_browser_load_tools', 'dsh_browser_network']) {
    assert.equal(tools.has(name), false, `${name} stays outside the PTC primitive surface`)
  }
})

test('a scoped selectExecutor gets per-agent conditional registration from the same projection', () => {
  const ptcAgent = {}
  const nativeAgent = {}
  const ptc = { describe: () => ({ schemas: [], knownNames: ['run_code'] }) }
  const native = { describe: tools => ({ schemas: tools }) }
  const services = {
    ptcRuntime: {},
    tools: { selectExecutor: agent => agent === ptcAgent ? ptc : native },
  }
  const { tools, options } = mountSurface({ surface: 'dual' }, services)
  assert.equal(tools.has('dsh_browser_snapshot'), true, 'the union is registered when the host filters per agent')
  assert.equal(options.get('dsh_browser_snapshot')?.when({ agent: ptcAgent }), true)
  assert.equal(options.get('dsh_browser_snapshot')?.when({ agent: nativeAgent }), false)
  assert.equal(options.get('dsh_browser_tabs')?.when({ agent: ptcAgent }), true)
  assert.equal(options.get('dsh_browser_tabs')?.when({ agent: nativeAgent }), false)
  assert.equal(options.get('dsh_browser_open')?.when({ agent: ptcAgent }), true)
  assert.equal(options.get('dsh_browser_open')?.when({ agent: nativeAgent }), true)
  assert.equal(options.get('dsh_browser_code'), undefined, 'code is always visible in both modes')
})
