import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeBrowser } from './fixtures/fake-cdp-browser.mjs'
import { RemoteElectronViewHost } from '../lib/browser-electron/remote-host.js'
import { tabWireId } from '../lib/browser/handles.js'

function fakeChild() {
  const child = new EventEmitter()
  child.pid = 910001
  child.exitCode = null
  child.signalCode = null
  child.kill = () => true
  return child
}

test('system Chrome enables bounded Network events and keeps redacted cross-navigation failures', async () => {
  const profileDir = mkdtempSync(join(tmpdir(), 'dsh-cdp-network-system-'))
  const browser = createFakeBrowser()
  const port = await browser.listen()
  const { SystemBrowserViewHost } = await import('../lib/browser-electron/system-browser.js')
  const child = fakeChild()
  const launcher = () => {
    const portFile = join(profileDir, 'DevToolsActivePort')
    writeFileSync(portFile, `${port}\n`)
    const ahead = new Date(Date.now() + 1000)
    utimesSync(portFile, ahead, ahead)
    return child
  }
  const host = new SystemBrowserViewHost({ kind: 'chrome', path: process.execPath }, profileDir, [], undefined, launcher)
  const view = host.createView()
  try {
    await view.sendCommand('Runtime.evaluate', { expression: '1' })
    const enable = browser.commands.find(command => command.method === 'Network.enable')
    assert.ok(enable, 'Network.enable was sent for the attached page session')
    assert.equal(enable.params.maxResourceBufferSize, 0)
    assert.equal(enable.params.maxTotalBufferSize, 0)
    assert.equal(enable.sessionId, browser.sessionId)

    browser.emit('Network.requestWillBeSent', {
      requestId: 'doc1', loaderId: 'l1', timestamp: 1, wallTime: 1000, type: 'Document',
      request: { method: 'GET', url: 'https://example.test/one?token=secret' },
    }, browser.sessionId)
    browser.emit('Network.requestWillBeSent', {
      requestId: 'api1', loaderId: 'l1', timestamp: 2, wallTime: 1001, type: 'XHR',
      request: { method: 'GET', url: 'https://example.test/api?code=secret' },
    }, browser.sessionId)
    browser.emit('Network.loadingFailed', {
      requestId: 'api1', timestamp: 3, errorText: 'net::ERR_FAILED', type: 'XHR', corsErrorStatus: { corsError: 'MissingAllowOriginHeader' },
    }, browser.sessionId)
    browser.emit('Network.requestWillBeSent', {
      requestId: 'doc2', loaderId: 'l2', timestamp: 4, wallTime: 1002, type: 'Document',
      request: { method: 'GET', url: 'https://example.test/two' },
    }, browser.sessionId)

    await new Promise(resolve => setTimeout(resolve, 20))
    const entries = await view.getNetworkHistory()
    assert.equal(entries.length, 3)
    assert.deepEqual(entries.map(row => row.navigationSeq), [1, 1, 2])
    assert.equal(JSON.stringify(entries).includes('secret'), false)
    assert.equal(entries[1].errorText, 'net::ERR_FAILED')
    assert.equal(entries[1].blockedReason, 'cors')
    assert.equal(entries[1].failed, true)
    assert.equal(entries[1].durationMs, 1000)

    const reset = await view.getNetworkHistory({ reset: true })
    assert.equal(reset.length, 0)
    assert.deepEqual(await view.getNetworkHistory(), [])
  } finally {
    host.dispose()
    await browser.kill()
    rmSync(profileDir, { recursive: true, force: true })
  }
})

test('deferred built-in Electron views forward network history through recovery', async () => {
  const host = new RemoteElectronViewHost('missing-host-main.js', process.execPath, () => {})
  try {
    const view = host.createView(tabWireId({ owner: 'task', session: 'main', tab: 'network' }))
    const expected = [{ requestId: 'r', navigationSeq: 1, timestamp: 1, method: 'GET', url: 'https://example.test/', resourceType: 'Document' }]
    view.materialize = async () => ({ getNetworkHistory: async () => expected })
    assert.deepEqual(await view.getNetworkHistory(), expected)
  } finally {
    host.dispose()
  }
})
