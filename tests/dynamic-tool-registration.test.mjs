import './helpers/register-fixture-compat-probes.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/tool-browser/index.js'

const root = await mkdtemp(join(tmpdir(), 'dsh-dynamic-tools-'))
process.env.DSH_HOME = root
const settingsFile = join(root, 'dsh-builtin-browser-host', 'settings.json')

function mount(surface = 'tools') {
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
  apply(ctx, { surface })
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
