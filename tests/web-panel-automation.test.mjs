import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebPanelAutomationHub } from '../src/host/web-panel-automation.ts'
import { WebPanelProvider } from '../src/host/web-panel-provider.ts'
import { a11yScript, snapshotScript } from '../src/host/web-panel-page-scripts.ts'

function installPage(hub, over = {}) {
  const page = {
    owner: 'owner', pageId: 'iframe:one', url: 'https://example.test/', documentId: 'doc-1', loadId: 1,
    ready: true, seenAt: Date.now(), ...over,
  }
  hub.pages.set(page.owner + '' + page.pageId, page)
  return page
}

async function settleCommands(hub) {
  for (let i = 0; i < 20 && hub.commands.size === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(hub.commands.size, 1)
  return [...hub.commands.values()][0]
}

test('web panel provider evaluates scripts through the authenticated page command hub', async () => {
  const hub = new WebPanelAutomationHub()
  installPage(hub)
  const provider = new WebPanelProvider(hub)
  const session = await provider.open('owner')
  provider.sessions.get(session).pageId = 'iframe:one'
  provider.sessions.get(session).documentId = 'doc-1'

  const pending = provider.execute(session, { script: 'document.title', args: ['unused'] })
  const command = await settleCommands(hub)
  assert.equal(command.owner, 'owner')
  assert.equal(command.pageId, 'iframe:one')
  assert.equal(command.documentId, 'doc-1')
  assert.equal(command.spec.kind, 'evaluate')
  assert.equal(command.spec.script, 'document.title')
  command.resolve({ value: 'Example' })
  assert.deepEqual(await pending, { ok: true, value: 'Example' })
})

test('web panel provider returns page exceptions as execute failures', async () => {
  const hub = new WebPanelAutomationHub()
  installPage(hub)
  const provider = new WebPanelProvider(hub)
  const session = await provider.open('owner')
  provider.sessions.get(session).pageId = 'iframe:one'
  provider.sessions.get(session).documentId = 'doc-1'

  const pending = provider.execute(session, { script: 'missing()' })
  const command = await settleCommands(hub)
  command.resolve({ exception: 'ReferenceError: missing is not defined' })
  const result = await pending
  assert.equal(result.ok, false)
  assert.match(result.exception, /missing is not defined/)
})

test('web panel pageEpoch uses the server-minted document and load identities', async () => {
  const hub = new WebPanelAutomationHub()
  installPage(hub, { documentId: 'doc-epoch', loadId: 9, url: 'https://example.test/final' })
  const provider = new WebPanelProvider(hub)
  const session = await provider.open('owner')
  provider.sessions.get(session).pageId = 'iframe:one'
  const result = await provider.pageOperation(session, { operation: 'pageEpoch' })
  assert.deepEqual(result, { ok: true, value: { frameId: 'doc-epoch', loaderId: '9', url: 'https://example.test/final' } })
})

test('web panel observations use implicit wrapping label text for controls', () => {
  for (const script of [snapshotScript({}, 80), a11yScript({}, 500)]) {
    assert.match(script, /el\.closest\('label'\)/)
    assert.ok(script.includes('labelText || el.name'), 'the wrapping label is considered before the control name fallback')
  }
})

test('web panel provider explicitly refuses newTab instead of silently reusing its single tab', async () => {
  const provider = new WebPanelProvider(new WebPanelAutomationHub())
  const session = await provider.open('owner')
  await assert.rejects(provider.openUrl(session, { url: 'https://example.test/next', newTab: true }), error => {
    assert.equal(error.code, 'BROWSER_TAB_UNSUPPORTED')
    assert.match(error.message, /one browsing tab/)
    return true
  })
  assert.equal(provider.capabilities.carrier.nativeTabs, false)
  assert.ok(provider.capabilities.limitations.includes('single-tab'))
})
