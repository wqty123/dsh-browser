import './helpers/register-fixture-compat-probes.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebPanelAutomationHub } from '../src/host/web-panel-automation.ts'
import { WebPanelProvider } from '../src/host/web-panel-provider.ts'
import { mountCodeTools } from './helpers/mount-code-tools.mjs'

function installPage(hub, over = {}) {
  const page = {
    owner: 'owner', pageId: 'iframe:one', url: 'https://example.test/', documentId: 'doc-1', loadId: 1,
    ready: true, seenAt: Date.now(), ...over,
  }
  hub.pages.set(page.owner + '' + page.pageId, page)
  return page
}

function replaceDocument(hub, page, over = {}) {
  const next = { ...page, documentId: 'doc-2', loadId: 2, url: 'https://example.test/final', seenAt: Date.now(), ...over }
  hub.pages.set(next.owner + '' + next.pageId, next)
  return next
}

async function pageSession(provider) {
  const session = await provider.open('owner')
  const state = provider.sessions.get(session)
  state.pageId = 'iframe:one'
  state.documentId = 'doc-1'
  state.url = 'https://example.test/'
  return session
}

// BUG-3: a multi-hop redirect can acknowledge the first snapshot from the replaced document.
// A snapshot is a read: adopt the replacement page identity and ask it again.
test('web panel snapshot read retries after an acknowledgement from the replaced document', async () => {
  const hub = new WebPanelAutomationHub()
  const page = installPage(hub)
  const provider = new WebPanelProvider(hub)
  const session = await pageSession(provider)
  let calls = 0
  hub.command = async (_owner, requested) => {
    calls += 1
    if (calls === 1) {
      replaceDocument(hub, page)
      throw new Error('GUEST_REFERENCE_IDENTITY_MISMATCH: source iframe acknowledgement belongs to another document')
    }
    assert.equal(requested.documentId, 'doc-2', 'the retry addresses the replacement document')
    return { value: JSON.stringify({ url: 'https://example.test/final', title: 'Final', elements: [], truncated: false }) }
  }
  const result = await provider.pageOperation(session, { operation: 'snapshot' })
  assert.equal(result.ok, true, result.ok ? '' : result.exception)
  assert.equal(calls, 2)
  assert.equal(provider.sessions.get(session).documentId, 'doc-2')
})

// BUG-2's Web-provider half: between documents, the guest refuses the probe with the preflight
// 'source iframe document is not ready'. The read must wait for the replacement document.
test('web panel probe read retries when the old document says the source iframe is not ready', async () => {
  const hub = new WebPanelAutomationHub()
  const page = installPage(hub)
  const provider = new WebPanelProvider(hub)
  const session = await pageSession(provider)
  let calls = 0
  hub.command = async (_owner, requested) => {
    calls += 1
    if (calls === 1) {
      replaceDocument(hub, page)
      throw new Error('source iframe document is not ready')
    }
    assert.equal(requested.documentId, 'doc-2', 'the retry addresses the replacement document')
    return { value: JSON.stringify({ pending: 0, quietMs: 400, readyState: 'complete' }) }
  }
  const result = await provider.pageOperation(session, { operation: 'probe', method: 'settle', args: [] })
  assert.equal(result.ok, true, result.ok ? '' : result.exception)
  assert.equal(calls, 2)
})

test('a mutating Web page operation is never retried after an identity mismatch', async () => {
  const hub = new WebPanelAutomationHub()
  installPage(hub)
  const provider = new WebPanelProvider(hub)
  const session = await pageSession(provider)
  let calls = 0
  hub.command = async () => {
    calls += 1
    throw new Error('GUEST_REFERENCE_IDENTITY_MISMATCH: source iframe acknowledgement belongs to another document')
  }
  const result = await provider.pageOperation(session, { operation: 'click', target: { by: 'css', value: '#go' } })
  assert.equal(result.ok, false)
  assert.equal(calls, 1, 'a click is ambiguous after a document swap and must not be replayed')
})

// BUG-2's tool-layer half: a poll during a document swap must not abort the whole batch.
test('dsh_browser_do wait_idle polls through a document swap after a ref-first tap', async () => {
  let settleFailureUntil = 0
  let clicked = false
  const { tools, exec } = mountCodeTools({
    click: async () => { clicked = true; settleFailureUntil = Date.now() + 450; return { clicked: true } },
    pageOperation: async (_session, request) => {
      if (request.operation === 'probe' && request.method === 'settle') {
        if (Date.now() < settleFailureUntil) return { ok: false, exception: 'source iframe document is not ready' }
        return { ok: true, value: JSON.stringify({ pending: 0, longPollPending: 0, quietMs: 400, readyState: 'complete' }) }
      }
      if (request.operation === 'probe' && request.method === 'summary') return { ok: true, value: JSON.stringify({}) }
      return { ok: true, value: '1' }
    },
  })
  await tools.get('dsh_browser_open').execute({ url: 'https://example.test/', surface: 'builtin' }, exec)
  const value = await tools.get('dsh_browser_do').execute({ steps: [{ tap: 'Go' }, { wait_idle: {} }], timeoutMs: 4000 }, exec)
  assert.equal(value.ok, true, JSON.stringify(value))
  assert.equal(clicked, true)
  assert.equal(value.completed, 2)
})

// BUG-3's tool-layer half: the first open snapshot can throw while the redirect replaces the
// document, then succeed once the page is stable.
test('dsh_browser_open retries its initial snapshot after a document swap', async () => {
  let snapshotCalls = 0
  let swapping = false
  const { tools, exec } = mountCodeTools({
    openUrl: async () => { swapping = true },
    snapshot: async () => {
      snapshotCalls += 1
      if (swapping) {
        swapping = false
        throw new Error('GUEST_REFERENCE_IDENTITY_MISMATCH: source iframe acknowledgement belongs to another document')
      }
      return { url: 'https://example.test/final', title: 'Final', truncated: false, elements: [] }
    },
  })
  const opened = await tools.get('dsh_browser_open').execute({ url: 'https://weibo.com/', surface: 'builtin' }, exec)
  assert.equal(opened.title, 'Final')
  assert.equal(snapshotCalls, 2)
})
