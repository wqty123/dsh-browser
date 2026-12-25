import './helpers/register-fixture-compat-probes.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, WORKER_ONLY_TOOLS } from '../lib/tool-browser/index.js'

const root = await mkdtemp(join(tmpdir(), 'dsh-dynamic-tools-'))
process.env.DSH_HOME = root
const settingsFile = join(root, 'dsh-builtin-browser-host', 'settings.json')

function mount(surface = 'tools', config = {}) {
  const tools = new Map()
  const disposers = []
  const ctx = {
    get: () => undefined,
    tools: {
      register: tool => {
        tools.set(tool.name, tool)
        return () => { if (tools.get(tool.name) === tool) tools.delete(tool.name) }
      },
    },
    systemPrompt: { section() {} },
    effect: fn => { disposers.push(fn()) },
    logger: { warn() {} },
  }
  apply(ctx, { ...config, surface })
  return { tools, dispose: () => { for (const dispose of disposers.splice(0)) dispose?.() } }
}

async function waitFor(assertion, label) {
  const deadline = Date.now() + 3500
  for (;;) {
    if (assertion()) return
    if (Date.now() >= deadline) assert.fail(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

test('credential gate changes unregister and restore the auth tool without restarting the plugin', async () => {
  await mkdir(join(root, 'dsh-builtin-browser-host'), { recursive: true })
  await writeFile(settingsFile, JSON.stringify({ credentials: { allowRead: false }, actions: { allowCredentialWrite: false } }))
  const mounted = mount()
  try {
    assert.equal(mounted.tools.has('dsh_browser_auth'), false)

    await writeFile(settingsFile, JSON.stringify({ credentials: { allowRead: false }, actions: { allowCredentialWrite: true } }))
    await waitFor(() => mounted.tools.has('dsh_browser_auth'), 'dsh_browser_auth re-registration')
    const auth = mounted.tools.get('dsh_browser_auth')
    assert.ok(auth !== undefined)
    assert.match(auth.description, /in-memory handle/)
    assert.match(auth.description, /do not survive a host restart/)
    assert.doesNotMatch(auth.description, /restore[^\n]*after the host restarted/)

    await writeFile(settingsFile, JSON.stringify({ credentials: { allowRead: false }, actions: { allowCredentialWrite: false } }))
    await waitFor(() => !mounted.tools.has('dsh_browser_auth'), 'dsh_browser_auth unregistration')
    await assert.rejects(
      auth.execute({ action: 'flush' }, { agent: { id: 'dynamic-registration-task' } }),
      error => error.code === 'BROWSER_AUTH_DISABLED',
    )
  } finally {
    mounted.dispose()
  }
})

test('navigation loads only consolidated tools, history/replay stay in more, and tab validation is explicit', async () => {
  await mkdir(join(root, 'dsh-builtin-browser-host'), { recursive: true })
  await writeFile(settingsFile, JSON.stringify({ actions: { allowCredentialWrite: true } }))
  const mounted = mount('core')
  try {
    const exec = { agent: { id: 'navigation-consolidation-task' } }
    await mounted.tools.get('dsh_browser_load_tools').execute({ groups: ['navigation'] }, exec)
    assert.equal(mounted.tools.has('dsh_browser_navigate'), true)
    assert.equal(mounted.tools.has('dsh_browser_tabs'), true)
    assert.equal(mounted.tools.has('dsh_browser_download'), true)
    assert.equal(mounted.tools.has('dsh_browser_visited'), true)
    for (const removed of ['dsh_browser_back', 'dsh_browser_forward', 'dsh_browser_refresh', 'dsh_browser_list_tabs', 'dsh_browser_switch_tab', 'dsh_browser_close_tab']) {
      assert.equal(mounted.tools.has(removed), false, `${removed} must not remain a standalone tool`)
    }
    assert.equal(mounted.tools.has('dsh_browser_history'), false, 'history does not load with navigation')
    assert.equal(mounted.tools.has('dsh_browser_replay'), false, 'replay does not load with navigation')

    await mounted.tools.get('dsh_browser_load_tools').execute({ groups: ['more'] }, exec)
    assert.equal(mounted.tools.has('dsh_browser_history'), true)
    assert.equal(mounted.tools.has('dsh_browser_replay'), true)

    await assert.rejects(
      mounted.tools.get('dsh_browser_tabs').execute({ action: 'switch' }, exec),
      /requires tabId/,
    )
    await assert.rejects(
      mounted.tools.get('dsh_browser_navigate').execute({ action: 'sideways' }, exec),
      /must be one of/,
    )
  } finally {
    mounted.dispose()
  }

  const withoutTabs = mount('tools', { tabTools: false })
  try {
    assert.equal(withoutTabs.tools.has('dsh_browser_tabs'), false, 'tabTools=false still gates the consolidated tab tool')
  } finally {
    withoutTabs.dispose()
  }
})

test('a group loaded while a tool is compatibility-hidden restores that tool when policy re-enables it', async () => {
  await mkdir(join(root, 'dsh-builtin-browser-host'), { recursive: true })
  await writeFile(settingsFile, JSON.stringify({ actions: { allowDownload: false, allowCredentialWrite: true } }))
  const mounted = mount('core')
  try {
    const exec = { agent: { id: 'dynamic-loader-task' } }
    const result = await mounted.tools.get('dsh_browser_load_tools').execute({ groups: ['navigation'] }, exec)
    assert.equal(mounted.tools.has('dsh_browser_download'), false)
    assert.equal(result.loaded.includes('dsh_browser_download'), false)

    await writeFile(settingsFile, JSON.stringify({ actions: { allowDownload: true, allowCredentialWrite: true } }))
    await waitFor(() => mounted.tools.has('dsh_browser_download'), 'dsh_browser_download restoration after its group was loaded')
  } finally {
    mounted.dispose()
  }
})

test('the worker-only task question gate never registers on either agent surface', async () => {
  await mkdir(join(root, 'dsh-builtin-browser-host'), { recursive: true })
  await writeFile(settingsFile, JSON.stringify({ actions: { allowCredentialWrite: true } }))
  for (const surface of ['core', 'tools']) {
    const mounted = mount(surface)
    try {
      // Wait for a session-group tool so the projection has settled, then confirm the
      // worker gate is still absent: its schema is noise the main agent cannot act on.
      await waitFor(() => mounted.tools.has(surface === 'tools' ? 'dsh_browser_reset' : 'dsh_browser_open'), `tool registration settled on ${surface}`)
      assert.equal(mounted.tools.has('dsh_browser_task_question'), false, `${surface} surface must not expose the worker-only gate`)
    } finally {
      mounted.dispose()
    }
  }
  // Loading every group on the core surface must not expose it either.
  const mounted = mount('core')
  try {
    const exec = { agent: { id: 'dynamic-loader-task' } }
    await mounted.tools.get('dsh_browser_load_tools').execute({ groups: ['interaction', 'forms', 'navigation', 'debug', 'auth', 'reference', 'tasks', 'session', 'more'] }, exec)
    await waitFor(() => mounted.tools.has('dsh_browser_task_start'), 'dsh_browser_task_start registration after loading tasks')
    assert.equal(mounted.tools.has('dsh_browser_task_question'), false, 'a loaded tasks group must not expose the worker-only gate')
  } finally {
    mounted.dispose()
  }
})

test("the more group filters worker-only tools out of its members and result", async () => {
  await mkdir(join(root, 'dsh-builtin-browser-host'), { recursive: true })
  await writeFile(settingsFile, JSON.stringify({ actions: { allowCredentialWrite: true } }))
  const mounted = mount('core')
  try {
    const exec = { agent: { id: 'more-worker-only-filter-task' } }
    const result = await mounted.tools.get('dsh_browser_load_tools').execute({ groups: ['more'] }, exec)
    assert.ok(result.loaded.includes('dsh_browser_history'), 'more still loads its normal tools')
    const exposed = [
      ...result.loaded,
      ...result.available,
      ...result.unavailable.map(row => row.name),
    ]
    assert.deepEqual(exposed.filter(name => WORKER_ONLY_TOOLS.has(name)), [], 'members(\'more\') must filter WORKER_ONLY_TOOLS')
    for (const name of WORKER_ONLY_TOOLS) {
      assert.equal(mounted.tools.has(name), false, `${name} must never leak through more`)
    }
  } finally {
    mounted.dispose()
  }
})
