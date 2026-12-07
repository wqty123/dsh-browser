import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import { downloadReferrer, downloadWithElectronNetwork } from '../desktop-bridge/download-electron-network.mjs'

function fakeNet(scenario) {
  const requests = []
  return {
    requests,
    request(options) {
      requests.push(options)
      const request = new EventEmitter()
      request.followed = 0
      request.followRedirect = () => { request.followed += 1 }
      request.abort = () => request.emit('abort')
      request.end = () => queueMicrotask(() => scenario(request))
      return request
    },
  }
}

function responseOf(bytes, statusCode = 200) {
  const response = Readable.from([bytes], { objectMode: false })
  response.statusCode = statusCode
  response.headers = { 'content-length': [String(bytes.length)] }
  return response
}

test('Electron network downloads follow manual redirects and report only the final origin', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-electron-network-'))
  const target = join(root, 'download.bin')
  const payload = Buffer.from('abc')
  const net = fakeNet(request => {
    request.emit('redirect', 302, 'GET', '/final.bin?token=secret')
    const response = responseOf(payload)
    request.emit('response', response)
  })
  try {
    const evidence = await downloadWithElectronNetwork(net, { session: true }, 'https://example.test/start', target, { maxBytes: 16, referrerUrl: 'https://app.example.test/inbox?x=1#frag' })
    assert.equal(net.requests[0].redirect, 'manual')
    assert.equal(net.requests[0].credentials, 'include')
    assert.equal(net.requests[0].session?.session, true)
    assert.equal(net.requests[0].referrerPolicy, 'strict-origin-when-cross-origin')
    assert.deepEqual(net.requests[0].headers, { referer: 'https://app.example.test/' })
    assert.deepEqual(evidence, {
      mechanism: 'browser-session-network',
      finalOrigin: 'https://example.test',
      status: 200,
      redirected: true,
      bytes: payload.length,
      sha256: createHash('sha256').update(payload).digest('hex'),
    })
    assert.deepEqual(readFileSync(target), payload)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Electron network downloads refuse a redirect outside HTTP(S) before committing bytes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-electron-network-'))
  const target = join(root, 'download.bin')
  const net = fakeNet(request => {
    request.emit('redirect', 302, 'GET', 'file:///etc/passwd')
    request.emit('response', responseOf(Buffer.from('must-not-commit')))
  })
  try {
    await assert.rejects(
      () => downloadWithElectronNetwork(net, {}, 'https://example.test/start', target, { maxBytes: 1024 }),
      /refusing redirect to file:/,
    )
    assert.equal(existsSync(target), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Electron network downloads enforce the byte cap while streaming', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-electron-network-'))
  const target = join(root, 'download.bin')
  const net = fakeNet(request => request.emit('response', responseOf(Buffer.from('abc'))))
  try {
    await assert.rejects(
      () => downloadWithElectronNetwork(net, {}, 'https://example.test/file', target, { maxBytes: 2 }),
      /download too large/,
    )
    assert.equal(existsSync(target), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the Electron download referrer matches strict-origin-when-cross-origin page fetch semantics', () => {
  assert.equal(downloadReferrer('https://user:pass@app.example.test/inbox?x=1#frag', 'https://app.example.test/file'), 'https://app.example.test/inbox?x=1')
  assert.equal(downloadReferrer('https://app.example.test/inbox', 'https://cdn.example.test/file'), 'https://app.example.test/')
  assert.equal(downloadReferrer('https://app.example.test/inbox', 'http://app.example.test/file'), undefined)
  assert.equal(downloadReferrer('dsh-app://app/', 'https://app.example.test/file'), undefined)
  assert.equal(downloadReferrer(undefined, 'https://app.example.test/file'), undefined)
})
