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
    evaluate: (viewId, expression) => { delivered.push({ viewId, expression }) },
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

test('electron capture of a fresh login offers a save banner, never the password', async () => {
  await vaultReset()
  clearPairingMemory()
  const { host, banners, view } = harness()
  host.install(view.viewId)
  const token = host.install(view.viewId).token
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
  await host.handleMessage(view, { token, kind: 'capture-password', password: 'orphan-secret' })
  assert.equal(lastBanner(banners), undefined)
})

test('accounts replies carry metadata only; plaintext flows solely inside the fill reply', async () => {
  await vaultReset()
  const entry = await vaultAdd('https://login.example', 'alice', 'metadata-secret')
  const { host, delivered, view } = harness()
  const token = host.install(view.viewId).token
  await host.handleMessage(view, { token, kind: 'query', context: 'login', requestId: 7 })
  const accounts = JSON.parse(JSON.parse(delivered.at(-1).expression.match(/\((.*)\)$/s)[1]))
  assert.equal(accounts.accounts.length, 1)
  assert.equal(accounts.accounts[0].username, 'alice')
  assert.equal(JSON.stringify(accounts).includes('metadata-secret'), false)
  await host.handleMessage(view, { token, kind: 'fill', id: entry.id, requestId: 8 })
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
