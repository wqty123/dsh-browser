import './helpers/register-fixture-compat-probes.mjs'
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/tool-browser/index.js'
import { browserInvocations, samePageEpoch } from '../lib/browser/invocation.js'

const root = await mkdtemp(join(tmpdir(), 'dsh-invocation-receipts-'))
process.env.DSH_HOME = root
const workspace = join(root, 'task-workspace')
await mkdir(workspace)
await writeFile(join(workspace, 'allowed.txt'), 'task-file')

beforeEach(() => browserInvocations.clear())

async function mount(browser) {
  browser.openUrl ??= async () => {}
  browser.snapshot ??= async () => ({ url: 'https://fixture.test/page', elements: [], truncated: false })
  browser.exists ??= () => true
  browser.providerIdForSession ??= session => session === undefined ? undefined : 'fixture-provider'
  const tools = new Map()
  const ctx = {
    get: name => name === 'browser' ? browser : undefined,
    tools: { register: tool => tools.set(tool.name, tool) },
    systemPrompt: { section() {} }, effect() {}, logger: console,
  }
  apply(ctx, { surface: 'tools' })
  const exec = { signal: new AbortController().signal, agent: { id: 'receipt-task', session: { header: { cwd: workspace } } } }
  return { tools, exec, run: (name, args) => tools.get('dsh_browser_' + name).execute(args, exec) }
}

test('a successful open records one trace with owner, session, carrier, policy, feature and after epoch', async () => {
  let epoch = 0
  const browser = {
    open: async () => 'browser:receipt-open',
    pageEpoch: async () => ({ frameId: 'frame-a', loaderId: `loader-${++epoch}`, url: 'https://fixture.test/page' }),
  }
  const { run } = await mount(browser)
  await run('open', { url: 'https://fixture.test/page', surface: 'builtin' })
  const receipt = browserInvocations.list().find(entry => entry.tool === 'dsh_browser_open')
  assert.ok(receipt)
  assert.equal(receipt.schema, 'dsh.browser.action-receipt/v1')
  assert.match(receipt.traceId, /^[0-9a-f-]{36}$/)
  assert.equal(receipt.owner, 'receipt-task')
  assert.equal(receipt.session, 'browser:receipt-open')
  assert.equal(receipt.carrier, 'fixture-provider')
  assert.equal(typeof receipt.policyRevision, 'string')
  assert.equal(typeof receipt.executionRevision, 'string')
  assert.ok(receipt.feature.includes('browser.navigate'))
  assert.equal(receipt.pageBefore, undefined, 'open has no session before the carrier creates one')
  assert.deepEqual(receipt.pageAfter, { frameId: 'frame-a', loaderId: 'loader-1', url: 'https://fixture.test/page' })
  assert.equal(receipt.outcome, 'ok')
  assert.ok(receipt.startedAt <= receipt.finishedAt)
})

test('an open navigation receipt exposes before and after epochs for the same trace', async () => {
  let epoch = 0
  const browser = {
    open: async () => 'browser:receipt-navigation',
    openUrl: async () => { epoch += 1 },
    navigate: async () => { epoch += 1 },
    pageEpoch: async () => ({ frameId: 'frame-a', loaderId: `loader-${epoch}`, url: 'https://fixture.test/page' }),
  }
  const { run } = await mount(browser)
  await run('open', { url: 'https://fixture.test/page', surface: 'builtin' })
  browserInvocations.clear()
  await run('open', { url: 'https://fixture.test/next', surface: 'builtin' })
  const receipt = browserInvocations.list().find(entry => entry.tool === 'dsh_browser_open')
  assert.ok(receipt)
  assert.equal(receipt.outcome, 'ok')
  assert.notDeepEqual(receipt.pageBefore, receipt.pageAfter)
  assert.equal(receipt.pageBefore.frameId, receipt.pageAfter.frameId)
  assert.notEqual(receipt.pageBefore.loaderId, receipt.pageAfter.loaderId)
})

test('a refused invocation still records the same trace outcome and never stores arguments or result values', async () => {
  const secret = 'ReceiptSecretPassword!'
  const browser = {
    open: async () => 'browser:receipt-error',
    type: async () => { throw Object.assign(new Error('provider failed'), { code: 'BROWSER_PROVIDER_FAILED' }) },
  }
  const { run } = await mount(browser)
  await run('open', { url: 'https://fixture.test/page', surface: 'builtin' })
  browserInvocations.clear()
  await assert.rejects(run('input', { value: secret }), error => error.code === 'BROWSER_PROVIDER_FAILED')
  const receipt = browserInvocations.list().find(entry => entry.tool === 'dsh_browser_input')
  assert.ok(receipt)
  assert.equal(receipt.outcome, 'error')
  assert.equal(receipt.errorCode, 'BROWSER_PROVIDER_FAILED')
  assert.doesNotMatch(JSON.stringify(browserInvocations.list()), /ReceiptSecretPassword!/)
})

test('samePageEpoch never treats two missing epochs as the same document', () => {
  assert.equal(samePageEpoch(undefined, undefined), false)
  assert.equal(samePageEpoch({ frameId: 'f', loaderId: 'l', url: 'https://x.test' }, undefined), false)
  assert.equal(samePageEpoch({ frameId: 'f', loaderId: 'l', url: 'https://x.test' }, { frameId: 'f', loaderId: 'l', url: 'https://x.test' }), true)
})
