import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tabIn } from './canonical-fixtures.mjs'
import { readTabHandle, resolveSessionHandle } from '../lib/browser/handles.js'
import { a11yPage, snapshotPage } from '../lib/browser/page-operations.js'

const { ElectronBrowserProvider } = await import(process.env.BROWSER_PROVIDER_UNDER_TEST
  ?? new URL('../lib/browser-electron/provider.js', import.meta.url).href)

test('sidebar overlay queues have one client consumer; external carriers retain their provider pump', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  for (const owner of ['client', undefined]) {
    let discoveries = 0
    const provider = new ElectronBrowserProvider({
      referenceOverlayOwner: owner,
      createView: () => { throw new Error('unexpected view') }, destroyView() {}, showView() {},
      listPages: async () => { discoveries++; return [] },
      adoptPage: async () => { throw new Error('unexpected page') },
    }, { referenceLabel: () => 'reference-owner', history: { enabled: false } })
    try {
      t.mock.timers.tick(1200)
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(discoveries, owner === 'client' ? 0 : 1)
    } finally { provider.dispose() }
  }
})

function fixture({ listing = true, readFails = false } = {}) {
  const calls = { adopted: [], evaluated: [], destroyed: [] }
  const page = { id: 'native-55', url: 'https://example.test/adopted' }
  const handle = {
    id: page.id,
    async sendCommand(method, params) {
      calls.evaluated.push({ method, expression: params?.expression })
      if (params?.expression === 'location.href') {
        if (readFails) throw new Error('page disappeared during adoption')
        return { result: { value: page.url } }
      }
      return { result: { value: { url: page.url, elements: [], nodes: [], count: 1, truncated: false } } }
    },
  }
  const host = {
    createView: id => ({ id, sendCommand: async () => ({}) }),
    destroyView: value => calls.destroyed.push(value.id),
    showView() {},
    ...(listing ? { listPages: async scope => {
      assert.equal(resolveSessionHandle(scope).owner, 'session-adoption-test')
      return [{ ...page, id: tabIn(scope, `page:${page.id}`) }]
    } } : {}),
    adoptPage: async (id, scope) => {
      calls.adopted.push({ id: readTabHandle(id).tab.slice('page:'.length), owner: resolveSessionHandle(scope).owner })
      return { ...handle, id }
    },
  }
  const provider = new ElectronBrowserProvider(host, { history: { enabled: false } })
  return { calls, page, provider }
}

test('a carrier page is readable immediately after switching to it and is adopted once', async () => {
  const { provider, calls, page } = fixture()
  const session = await provider.open('session-adoption-test')
  await provider.switchTab(session, tabIn(session, `page:${page.id}`))
  const snapshot = await snapshotPage(provider, session)
  const a11y = await a11yPage(provider, session, {})
  assert.equal(snapshot.url, page.url)
  assert.notEqual(snapshot.blank, true)
  assert.equal(a11y.url, page.url)
  assert.ok(calls.evaluated.length >= 2, 'both readers evaluate the adopted document instead of short-circuiting')
  await provider.switchTab(session, tabIn(session, `page:${page.id}`))
  assert.deepEqual(calls.adopted, [{ id: page.id, owner: 'session-adoption-test' }])
  await provider.close(session)
})

test('an adoption without page metadata reads the committed URL before succeeding', async () => {
  const { provider, page } = fixture({ listing: false })
  const session = await provider.open('session-adoption-test')
  await provider.switchTab(session, tabIn(session, `page:${page.id}`))
  assert.equal((await snapshotPage(provider, session)).url, page.url)
  await provider.close(session)
})

test('a failed adopted-document read releases only the new handle and keeps the prior active tab', async () => {
  const { provider, page, calls } = fixture({ listing: false, readFails: true })
  const session = await provider.open('session-adoption-test')
  await assert.rejects(provider.switchTab(session, tabIn(session, `page:${page.id}`)), /page disappeared during adoption/)
  assert.deepEqual(calls.destroyed, [tabIn(session, `page:${page.id}`)])
  assert.equal((await snapshotPage(provider, session)).blank, true)
  await provider.close(session)
})
