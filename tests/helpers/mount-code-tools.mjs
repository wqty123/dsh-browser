import { after } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../../lib/tool-browser/index.js'

const executeHome = mkdtempSync(join(tmpdir(), 'dsh-execute-enabled-'))
process.env.DSH_HOME = executeHome
mkdirSync(join(executeHome, 'dsh-builtin-browser-host'), { recursive: true })
writeFileSync(join(executeHome, 'dsh-builtin-browser-host', 'settings.json'), JSON.stringify({ actions: { allowExecute: true } }))

export function mountCodeTools(overrides = {}, config = {}, services = {}) {
  const { content: contentOverride, ...browserOverrides } = overrides
  const tools = new Map()
  const options = new Map()
  const calls = []
  const sections = []
  const disposers = []
  after(() => { for (const dispose of disposers) dispose?.() })
  const record = (name, result) => async (...args) => { calls.push([name, args[1]]); return typeof result === 'function' ? result(...args) : result }
  const browser = {
    open: async () => 'session-1',
    exists: () => true,
    close: async () => {},
    openUrl: record('openUrl', undefined),
    snapshot: async () => ({ url: 'https://example.test/', title: 'Example', truncated: false, elements: [{ ref: 1, kind: 'button', label: 'Go', selector: '#go', x: 1, y: 2 }] }),
    click: record('click', { clicked: true }),
    type: record('type', { typed: true }),
    key: record('key', { pressed: true }),
    content: contentOverride ?? record('content', { content: '# Example\nHello', truncated: false }),
    execute: record('execute', (_session, request) => ({ ok: true, value: JSON.stringify({ script: request.script ?? request }) })),
    pageOperation: async (_session, request) => ({ ok: true, value: request.operation === 'probe' && request.method === 'summary' ? JSON.stringify({}) : '1' }),
    ...browserOverrides,
  }
  apply({
    tools: { ...services.tools, register: (tool, opts) => { tools.set(tool.name, tool); if (opts) options.set(tool.name, opts) } },
    systemPrompt: { section: section => { sections.push(section) } },
    effect: fn => { disposers.push(fn()) },
    get: name => name === 'browser' ? browser : services[name],
  }, { surface: 'core', ...config })
  const exec = { agent: { id: 'code-owner' } }
  const run = code => tools.get('dsh_browser_code').execute({ code }, exec)
  return { tools, options, calls, sections, run, exec }
}
