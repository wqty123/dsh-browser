import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/tool-browser/index.js'
import { openCredentialVault, credentialVaultPath } from '../lib/browser-electron/credential-vault.js'

const root = await mkdtemp(join(tmpdir(), 'dsh-agent-fill-'))
process.env.DSH_HOME = root
const settingsFile = join(root, 'dsh-builtin-browser-host', 'settings.json')
const secretCanary = 'agent-fill-canary-9f27'

function mount(browser, approval) {
  const tools = new Map()
  const ctx = {
    get: name => name === 'browser' ? browser : name === 'approval' ? approval : undefined,
    tools: {
      register: tool => {
        tools.set(tool.name, tool)
        return () => { if (tools.get(tool.name) === tool) tools.delete(tool.name) }
      },
    },
    systemPrompt: { section() {} },
    effect: fn => { fn() },
    logger: { warn() {} },
  }
  apply(ctx, { surface: 'tools' })
  return tools
}

function fakeBrowser(fillResult = { filled: 2, username: true, password: true }) {
  const calls = []
  return {
    calls,
    open: async () => 'session-1',
    exists: () => true,
    openUrl: async () => {},
    snapshot: async () => ({ url: 'https://login.example/signin', title: 'Sign in', truncated: false, elements: [] }),
    pageEpoch: async () => ({ frame: 'frame-1', loader: 'loader-1' }),
    fillSavedLogin: async (_session, request) => {
      calls.push(request)
      return { ok: true, value: fillResult }
    },
  }
}

async function writeSettings(enabled) {
  await mkdir(join(root, 'dsh-builtin-browser-host'), { recursive: true })
  await writeFile(settingsFile, JSON.stringify({ actions: { allowExecute: false }, credentials: { allowRead: true, agentPasswordFill: enabled ? 'confirm' : 'off' } }))
}

async function execOpenThenFill(tools, exec) {
  await tools.get('dsh_browser_open').execute({ url: 'https://login.example/signin', surface: 'builtin' }, exec)
  return await tools.get('dsh_browser_fill_saved_login').execute({}, exec)
}

test('agent saved-password fill is hidden by default and visible in confirm mode', async () => {
  await writeSettings(false)
  assert.equal(mount(fakeBrowser()).has('dsh_browser_fill_saved_login'), false)
  await writeSettings(true)
  assert.equal(mount(fakeBrowser()).has('dsh_browser_fill_saved_login'), true)
})

test('approved fill passes only an opaque credential binding to the provider and exposes no secret', async () => {
  await writeSettings(true)
  const vault = await openCredentialVault()
  const meta = await vault.add({ origin: 'https://login.example', username: 'alice', password: secretCanary })
  const vaultText = await readFile(credentialVaultPath(), 'utf8')
  assert.equal(vaultText.includes(secretCanary), false)
  const approvals = []
  const browser = fakeBrowser()
  const tools = mount(browser, {
    request: async request => { approvals.push(request); return 'allowed-once' },
  })
  const exec = { signal: new AbortController().signal, agent: { id: 'agent-fill-task' }, callId: 'call-1' }
  const result = await execOpenThenFill(tools, exec)
  assert.deepEqual(result, { filled: true, fields: ['username', 'password'], submitted: false })
  assert.deepEqual(browser.calls, [{ credentialId: meta.id, origin: 'https://login.example', expectedEpoch: { frame: 'frame-1', loader: 'loader-1' } }])
  assert.equal(JSON.stringify(result).includes(secretCanary), false)
  assert.equal(JSON.stringify(browser.calls).includes(secretCanary), false)
  assert.equal(approvals.length, 1)
  assert.match(approvals[0].displayReason.en, /alice/)
  assert.equal(approvals[0].displayReason.en.includes(secretCanary), false)
})

test('rejected or ambiguous fills never reach the provider', async () => {
  await writeSettings(true)
  const vault = await openCredentialVault()
  await vault.add({ origin: 'https://login.example', username: 'second-account', password: 'second-secret' })
  const browser = fakeBrowser()
  const tools = mount(browser, { request: async () => 'rejected' })
  const exec = { signal: new AbortController().signal, agent: { id: 'agent-fill-task' }, callId: 'call-2' }
  await assert.rejects(execOpenThenFill(tools, exec), error => error.code === 'BROWSER_CREDENTIAL_FILL_AMBIGUOUS')
  assert.deepEqual(browser.calls, [])
})
