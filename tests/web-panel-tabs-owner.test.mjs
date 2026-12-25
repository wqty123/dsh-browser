import './helpers/register-fixture-compat-probes.mjs'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'dsh-web-panel-tabs-owner-'))
process.env.DSH_HOME = home
after(() => rmSync(home, { recursive: true, force: true }))

const { apply } = await import('../lib/tool-browser/index.js')
const { WebPanelAutomationHub } = await import('../src/host/web-panel-automation.ts')
const { WebPanelProvider } = await import('../src/host/web-panel-provider.ts')

// BUG-1: DSH calls carry a `session-<uuid>` agent id, while WebPanelProvider's sidebar hub
// addresses pages by the bare uuid. The handle authority must normalize both spellings before
// computing owner equality, or dsh_browser_tabs list/switch sees a foreign Web session.
test('dsh_browser_tabs list and switch accept a session- prefixed Web panel caller', async () => {
  const hub = new WebPanelAutomationHub()
  const provider = new WebPanelProvider(hub)
  const switches = []
  const providerSwitch = provider.switchTab.bind(provider)
  provider.switchTab = async (session, tabId) => { switches.push(tabId); await providerSwitch(session, tabId) }
  const browser = {
    open: label => provider.open(label),
    openPanel: label => provider.open(label),
    exists: session => provider.exists(session),
    close: session => provider.close(session),
    openUrl: async () => {},
    snapshot: async () => ({ url: 'https://example.test/', title: 'Example', elements: [], truncated: false }),
    listTabs: session => provider.listTabs(session),
    switchTab: (session, tabId) => provider.switchTab(session, tabId),
  }
  const tools = new Map()
  apply({
    tools: { register: tool => tools.set(tool.name, tool) },
    systemPrompt: { section() {} },
    effect() {},
    get: name => name === 'browser' ? browser : undefined,
  }, { surface: 'tools' })
  const exec = { signal: new AbortController().signal, agent: { id: 'session-task-owner' } }
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'panel' }, exec)
  const listed = await tools.get('dsh_browser_tabs').execute({ action: 'list' }, exec)
  assert.equal(listed.tabs.length, 1)
  assert.match(listed.tabs[0].id, /^dsh-tab:v1:/u, 'the listed tab id is a canonical tab handle')
  const switched = await tools.get('dsh_browser_tabs').execute({ action: 'switch', tabId: listed.tabs[0].id }, exec)
  assert.equal(switched.switched, true)
  assert.equal(switches.length, 1, 'switch reaches the Web panel provider with the same canonical tab handle')
})
