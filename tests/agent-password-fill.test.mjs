import './helpers/register-fixture-compat-probes.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/tool-browser/index.js'
import { openCredentialVault, credentialVaultKeyPath, credentialVaultPath } from '../lib/host/credential-vault.js'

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

async function writeSettings(enabled, keyProtection = 'auto') {
  await mkdir(join(root, 'dsh-builtin-browser-host'), { recursive: true })
  await writeFile(settingsFile, JSON.stringify({ actions: { allowExecute: false }, credentials: { allowRead: true, agentPasswordFill: enabled ? 'confirm' : 'off', keyProtection } }))
}


async function resetVault() {
  const vault = await openCredentialVault()
  for (const entry of vault.list()) await vault.remove(entry.id)
  return vault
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
  assert.deepEqual(result, {
    filled: true,
    fields: ['username', 'password'],
    submitted: false,
    ok: true,
    action: 'fill_saved_login',
    target: { origin: 'https://login.example' },
    dispatch: 'ok',
    outcome: 'unknown',
    next: 'continue',
  })
  assert.deepEqual(browser.calls, [{ credentialId: meta.id, origin: 'https://login.example', expectedEpoch: { frame: 'frame-1', loader: 'loader-1' } }])
  assert.equal(JSON.stringify(result).includes(secretCanary), false)
  assert.equal(JSON.stringify(browser.calls).includes(secretCanary), false)
  assert.equal(approvals.length, 1)
  assert.match(approvals[0].displayReason.en, /alice/)
  assert.equal(approvals[0].displayReason.en.includes(secretCanary), false)
})

test('rejected or ambiguous fills never reach the provider', async () => {
  await writeSettings(true)
  const vault = await resetVault()
  await vault.add({ origin: 'https://login.example', username: 'first-account', password: 'first-secret' })
  await vault.add({ origin: 'https://login.example', username: 'second-account', password: 'second-secret' })
  const browser = fakeBrowser()
  const tools = mount(browser, { request: async () => 'rejected' })
  const exec = { signal: new AbortController().signal, agent: { id: 'agent-fill-task' }, callId: 'call-2' }
  await assert.rejects(execOpenThenFill(tools, exec), error => error.code === 'BROWSER_CREDENTIAL_FILL_AMBIGUOUS')
  assert.deepEqual(browser.calls, [])
})

test('a stale invocation snapshot cannot roll live keychain protection back to a key file', async () => {
  if (process.platform !== 'linux') return
  const bin = await mkdtemp(join(tmpdir(), 'dsh-fake-secret-tool-bin-'))
  const secrets = await mkdtemp(join(tmpdir(), 'dsh-fake-secret-tool-store-'))
  await writeFile(join(bin, 'secret-tool'), `#!/bin/sh
account=''
previous=''
for arg in "$@"; do
  if [ "$previous" = account ]; then account="$arg"; fi
  previous="$arg"
done
case "$1" in
  store) IFS= read -r key; printf '%s' "$key" > "$DSH_FAKE_SECRET_STORE/$account" ;;
  lookup) cat "$DSH_FAKE_SECRET_STORE/$account" ;;
esac
`, { mode: 0o700 })
  const oldPath = process.env.PATH
  const oldStore = process.env.DSH_FAKE_SECRET_STORE
  process.env.PATH = `${bin}:${oldPath}`
  process.env.DSH_FAKE_SECRET_STORE = secrets
  try {
    await writeSettings(true, 'auto')
    const vault = await resetVault()
    assert.equal(vault.protection().backend, 'linux-secret-service')
    await vault.add({ origin: 'https://login.example', username: 'alice', password: secretCanary })
    assert.equal(existsSync(credentialVaultKeyPath()), false)

    await writeSettings(true, 'file-key')
    const browser = fakeBrowser()
    const originalSnapshot = browser.snapshot
    browser.snapshot = async (...args) => {
      await writeSettings(true, 'auto')
      return await originalSnapshot(...args)
    }
    const tools = mount(browser, { request: async () => 'rejected' })
    const exec = { signal: new AbortController().signal, agent: { id: 'agent-fill-task' }, callId: 'call-stale-protection' }
    await assert.rejects(execOpenThenFill(tools, exec), error => error.code === 'BROWSER_CREDENTIAL_FILL_CONFIRMATION_REQUIRED')
    assert.equal(existsSync(credentialVaultKeyPath()), false, 'the live operator setting wins over the stale invocation snapshot')
    await openCredentialVault(undefined, undefined, { keyProtection: 'file-key' })
  } finally {
    process.env.PATH = oldPath
    if (oldStore === undefined) delete process.env.DSH_FAKE_SECRET_STORE
    else process.env.DSH_FAKE_SECRET_STORE = oldStore
  }
})


test('rejected approval, navigation, disabling and expiry all stop before the provider', async () => {
  await writeSettings(true)
  const vault = await resetVault()
  await vault.add({ origin: 'https://login.example', username: 'alice', password: secretCanary })
  const exec = { signal: new AbortController().signal, agent: { id: 'agent-fill-task' }, callId: 'call-security-matrix' }

  const rejectedBrowser = fakeBrowser()
  await assert.rejects(execOpenThenFill(mount(rejectedBrowser, { request: async () => 'rejected' }), exec), error => error.code === 'BROWSER_CREDENTIAL_FILL_CONFIRMATION_REQUIRED')
  assert.deepEqual(rejectedBrowser.calls, [])

  let epoch = 0
  const navigatingBrowser = fakeBrowser()
  navigatingBrowser.pageEpoch = async () => ({ frame: 'frame-1', loader: `loader-${++epoch}` })
  await assert.rejects(execOpenThenFill(mount(navigatingBrowser, { request: async () => 'allowed-once' }), exec), error => error.code === 'BROWSER_CREDENTIAL_FILL_EXPIRED')
  assert.deepEqual(navigatingBrowser.calls, [])

  const disabledBrowser = fakeBrowser()
  await assert.rejects(execOpenThenFill(mount(disabledBrowser, {
    request: async () => { await writeSettings(false); return 'allowed-once' },
  }), exec), error => error.code === 'BROWSER_CREDENTIAL_FILL_DISABLED')
  assert.deepEqual(disabledBrowser.calls, [])
  await writeSettings(true)

  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  try {
    const expiredBrowser = fakeBrowser()
    let approved = false
    expiredBrowser.pageEpoch = async () => {
      if (approved) now += 31_000
      return { frame: 'frame-1', loader: 'loader-1' }
    }
    await assert.rejects(execOpenThenFill(mount(expiredBrowser, {
      request: async () => { approved = true; return 'allowed-once' },
    }), exec), error => error.code === 'BROWSER_CREDENTIAL_FILL_EXPIRED')
    assert.deepEqual(expiredBrowser.calls, [])
  } finally {
    Date.now = realNow
  }
})
