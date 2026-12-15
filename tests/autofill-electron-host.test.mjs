import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ElectronAutofillHost } from '../src/browser-electron/autofill-host.ts'
import { openCredentialVault } from '../src/host/credential-vault.ts'
import { clearPairingMemory } from '../src/browser/credential-pairing.ts'

const root = await mkdtemp(join(tmpdir(), 'dsh-autofill-host-'))
process.env.DSH_HOME = root

function harness() {
  const banners = []
  const delivered = []
  const host = new ElectronAutofillHost({
    openVault: () => openCredentialVault(),
    evaluate: (viewId, expression, contextId) => { delivered.push({ viewId, expression, contextId }) },
    showBanner: (windowId, banner) => { banners.push({ windowId, banner }) },
  })
  const view = { viewId: 'view-1', windowId: 'win-1', url: 'https://login.example/signin' }
  return { host, banners, delivered, view }
}

async function vaultAdd(origin, username, password) {
  const vault = await openCredentialVault()
  return await vault.add({ origin, username, password })
}

async function vaultReset() {
  const vault = await openCredentialVault()
  for (const entry of vault.list()) await vault.purge(entry.id)
}

function lastBanner(banners) {
  return [...banners].reverse().find(row => row.banner !== null)?.banner
}

function activateIsolatedWorld(host, view, contextId = 42) {
  const handled = host.handleDebuggerEvent(view, 'Runtime.executionContextCreated', {
    context: { id: contextId, name: 'dsh-browser-autofill', auxData: { frameId: 'main-frame' } },
  })
  assert.equal(handled, true)
}

test('electron capture of a fresh login offers a save banner, never the password', async () => {
  await vaultReset()
  clearPairingMemory()
  const { host, banners, view } = harness()
  host.install(view.viewId)
  const token = host.install(view.viewId).token
  activateIsolatedWorld(host, view)
  await host.handleMessage(view, { token, kind: 'capture', username: 'alice', password: 'first-secret' })
  const banner = lastBanner(banners)
  assert.equal(banner.kind, 'save')
  assert.equal(banner.origin, 'https://login.example')
  assert.equal(banner.username, 'alice')
  assert.equal(JSON.stringify(banner).includes('first-secret'), false)
})

test('electron capture matching an existing login offers an update banner', async () => {
  await vaultReset()
  const existing = await vaultAdd('https://login.example', 'alice', 'old-secret')
  const { host, banners, view } = harness()
  const token = host.install(view.viewId).token
  activateIsolatedWorld(host, view)
  await host.handleMessage(view, { token, kind: 'capture', username: 'alice', password: 'new-secret' })
  const banner = lastBanner(banners)
  assert.equal(banner.kind, 'update')
  const confirmed = await host.bannerAction(view.windowId, { id: banner.id, choice: 'confirm' })
  assert.equal(confirmed, true)
  const vault = await openCredentialVault()
  const used = await vault.use(existing.id, 'https://login.example')
  assert.equal(used.password, 'new-secret')
  used.password = ''
})

test('two-step login pairing: a step-1 username and a step-2 password pair into one banner', async () => {
  await vaultReset()
  clearPairingMemory()
  const { host, banners, view } = harness()
  const token = host.install(view.viewId).token
  activateIsolatedWorld(host, view)
  await host.handleMessage(view, { token, kind: 'capture-username', username: 'alice@example.test' })
  assert.equal(lastBanner(banners), undefined)
  await host.handleMessage(view, { token, kind: 'capture-password', password: 'step2-secret' })
  const banner = lastBanner(banners)
  assert.equal(banner.kind, 'save')
  assert.equal(banner.username, 'alice@example.test')
})

test('a password-only submission without a remembered username stays silent', async () => {
  await vaultReset()
  clearPairingMemory()
  const { host, banners, view } = harness()
  const token = host.install(view.viewId).token
  activateIsolatedWorld(host, view)
  await host.handleMessage(view, { token, kind: 'capture-password', password: 'orphan-secret' })
  assert.equal(lastBanner(banners), undefined)
})

test('accounts replies carry metadata only; plaintext flows solely inside the fill reply', async () => {
  await vaultReset()
  const entry = await vaultAdd('https://login.example', 'alice', 'metadata-secret')
  const { host, delivered, view } = harness()
  const token = host.install(view.viewId).token
  activateIsolatedWorld(host, view)
  await host.handleMessage(view, { token, kind: 'query', context: 'login', requestId: 7 })
  const accounts = JSON.parse(JSON.parse(delivered.at(-1).expression.match(/\((.*)\)$/s)[1]))
  assert.equal(accounts.accounts.length, 1)
  assert.equal(accounts.accounts[0].username, 'alice')
  assert.equal(JSON.stringify(accounts).includes('metadata-secret'), false)
  const beforeForgedFill = delivered.length
  await host.handleMessage(view, { token, kind: 'fill', id: entry.id, requestId: 8 })
  assert.equal(delivered.length, beforeForgedFill, 'no plaintext without a trusted gesture')
  host.noteUserGesture(view.viewId)
  await host.handleMessage(view, { token, kind: 'fill', id: entry.id, requestId: 8, userGesture: true })
  const fill = JSON.parse(JSON.parse(delivered.at(-1).expression.match(/\((.*)\)$/s)[1]))
  assert.equal(fill.kind, 'fill')
  assert.equal(fill.password, 'metadata-secret')
  assert.equal(fill.origin, 'https://login.example')
})

test('messages with a foreign token are ignored entirely', async () => {
  await vaultReset()
  await vaultAdd('https://login.example', 'alice', 'token-secret')
  const { host, banners, delivered, view } = harness()
  host.install(view.viewId)
  await host.handleMessage(view, { token: 'forged', kind: 'query', context: 'login', requestId: 1 })
  await host.handleMessage(view, { token: 'forged', kind: 'capture', username: 'alice', password: 'x' })
  assert.equal(delivered.length, 0)
  assert.equal(lastBanner(banners), undefined)
})

test('otpauth detection offers to attach the secret to the saved login', async () => {
  await vaultReset()
  const entry = await vaultAdd('https://login.example', 'alice', 'pw')
  const { host, banners, view } = harness()
  const token = host.install(view.viewId).token
  activateIsolatedWorld(host, view)
  await host.handleMessage(view, { token, kind: 'otpauth', uri: 'otpauth://totp/Example:alice?secret=JBSWY3DPEHPK3PXP&issuer=Example' })
  const banner = lastBanner(banners)
  assert.equal(banner.kind, 'otpauth')
  await host.bannerAction(view.windowId, { id: banner.id, choice: 'confirm' })
  const vault = await openCredentialVault()
  const totp = await vault.totp(entry.id)
  assert.match(totp.code, /^\d{6}$/)
})

test('totp query answers the live code for the exact-origin login', async () => {
  await vaultReset()
  const entry = await vaultAdd('https://login.example', 'alice', 'pw')
  const vault = await openCredentialVault()
  await vault.update(entry.id, { totpSecret: 'JBSWY3DPEHPK3PXP' })
  const { host, delivered, view } = harness()
  const token = host.install(view.viewId).token
  activateIsolatedWorld(host, view)
  await host.handleMessage(view, { token, kind: 'query', context: 'otp', requestId: 3 })
  const reply = JSON.parse(JSON.parse(delivered.at(-1).expression.match(/\((.*)\)$/s)[1]))
  assert.match(reply.code, /^\d{6}$/)
  assert.equal(reply.username, 'alice')
})

test('electron profile queries, records allowed values, and deletes inline choices', async () => {
  const { openAutofillProfile } = await import('../src/host/autofill-profile.ts')
  const profile = openAutofillProfile()
  profile.clear()
  const { host, delivered, view } = harness()
  const token = host.install(view.viewId).token
  activateIsolatedWorld(host, view)
  await host.handleMessage(view, {
    token,
    kind: 'profile-record',
    entries: [
      { kind: 'email', value: 'person@example.test', inputType: 'email' },
      { kind: 'tel', value: '4111111111111111', autocomplete: 'cc-number' },
      { kind: 'name', value: 'Alice Example', autocomplete: 'name' },
    ],
  })
  assert.equal(profile.list('email').length, 1)
  assert.equal(profile.list('tel').length, 0)
  assert.equal(profile.list('name').length, 1)
  await host.handleMessage(view, { token, kind: 'query', context: 'profile', profileKind: 'email', requestId: 11 })
  const reply = JSON.parse(JSON.parse(delivered.at(-1).expression.match(/\((.*)\)$/s)[1]))
  assert.equal(reply.kind, 'profile')
  assert.equal(reply.entries[0].value, 'person@example.test')
  await host.handleMessage(view, { token, kind: 'profile-delete', id: reply.entries[0].id })
  assert.equal(profile.list('email').length, 0)
  profile.clear()
})

test('tokens rotate on navigation and the previous token is invalidated', async () => {
  await vaultReset()
  await vaultAdd('https://login.example', 'alice', 'rotation-secret')
  const { host, delivered, view } = harness()
  const first = host.install(view.viewId).token
  const commands = []
  host.rotateView(view.viewId, async (method, params) => {
    commands.push({ method, params })
    return method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: 'next-script' } : {}
  })
  const second = host.install(view.viewId).token
  assert.notEqual(second, first)
  activateIsolatedWorld(host, view)
  const baseline = delivered.length
  await host.handleMessage(view, { token: first, kind: 'query', context: 'login', requestId: 1 })
  assert.equal(delivered.length, baseline)
  await host.handleMessage(view, { token: second, kind: 'query', context: 'login', requestId: 2 })
  assert.equal(delivered.length, baseline + 1)
})

test('CDP post data is forwarded only into the tracked isolated autofill world', async () => {
  const { host, delivered, view } = harness()
  host.install(view.viewId)
  host.handleDebuggerEvent(view, 'Page.frameNavigated', { frame: { id: 'main-frame' } })
  activateIsolatedWorld(host, view)
  host.handleNetworkEvent(view.viewId, 'Network.requestWillBeSent', {
    requestId: 'request-1',
    request: { method: 'POST', postData: 'username=alice&password=network-secret', hasPostData: true, headers: { 'content-type': 'application/x-www-form-urlencoded' } },
  }, async () => ({}))
  assert.equal(delivered.at(-1).contextId, 42)
  const network = JSON.parse(JSON.parse(delivered.at(-1).expression.match(/\((.*)\)$/s)[1]))
  assert.equal(network.kind, 'network')
  assert.equal(network.method, 'POST')
  assert.equal(network.body, 'username=alice&password=network-secret')
  assert.equal(network.contentType, 'application/x-www-form-urlencoded')
  const before = delivered.length
  host.handleNetworkEvent(view.viewId, 'Network.requestWillBeSent', {
    requestId: 'request-2',
    request: { method: 'GET' },
  }, async () => ({}))
  host.handleNetworkEvent(view.viewId, 'Network.requestWillBeSent', {
    requestId: 'request-3',
    frameId: 'subframe',
    request: { method: 'POST', postData: 'password=subframe-secret', hasPostData: true },
  }, async () => ({}))
  assert.equal(delivered.length, before)
})

test('binding calls outside the tracked isolated execution context are ignored', async () => {
  await vaultReset()
  await vaultAdd('https://login.example', 'alice', 'context-secret')
  const { host, delivered, view } = harness()
  const token = host.install(view.viewId).token
  activateIsolatedWorld(host, view, 42)
  const payload = JSON.stringify({ token, kind: 'query', context: 'login', requestId: 4 })
  assert.equal(host.handleDebuggerEvent(view, 'Runtime.bindingCalled', { name: '__dshBrowserAutofill', executionContextId: 99, payload }), true)
  await new Promise(resolve => setImmediate(resolve))
  const before = delivered.length
  assert.equal(host.handleDebuggerEvent(view, 'Runtime.bindingCalled', { name: '__dshBrowserAutofill', executionContextId: 42, payload }), true)
  for (let index = 0; index < 100 && delivered.length === before; index += 1) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(delivered.length, before + 1, 'only the valid isolated-world binding produces a reply')
})

test('CDP installation declares the isolated world and never evaluates the script in the main world', async () => {
  const { host, view } = harness()
  const commands = []
  host.attachView(view.viewId, async (method, params = {}) => {
    commands.push({ method, params })
    if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 77 }
    return {}
  })
  for (let index = 0; index < 10; index += 1) await new Promise(resolve => setImmediate(resolve))
  const binding = commands.find(row => row.method === 'Runtime.addBinding')
  assert.equal(binding.params.executionContextName, 'dsh-browser-autofill')
  const script = commands.find(row => row.method === 'Page.addScriptToEvaluateOnNewDocument')
  assert.equal(script.params.worldName, 'dsh-browser-autofill')
  const created = commands.find(row => row.method === 'Page.createIsolatedWorld')
  assert.equal(created.params.worldName, 'dsh-browser-autofill')
  const evaluation = commands.find(row => row.method === 'Runtime.evaluate')
  assert.equal(evaluation.params.contextId, 77)
  assert.equal(commands.some(row => row.method === 'Runtime.evaluate' && row.params.contextId === undefined), false)
})
