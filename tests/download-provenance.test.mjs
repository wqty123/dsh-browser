import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SystemBrowserViewHost } from '../lib/browser-electron/system-browser.js'
import { downloadSystemBrowserPage } from '../lib/browser-electron/system-browser-download.js'
import { createFakeBrowser } from './fixtures/fake-cdp-browser.mjs'

test('system-browser downloads run in one isolated context and return network provenance', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'dsh-download-provenance-'))
  const payload = Buffer.from('abc')
  const evaluations = []
  let serviceWorkerControlled = false
  const browser = createFakeBrowser({
    browserName: 'Chrome/156',
    blanks: ['startup-blank'],
    respond: message => {
      if (message.method === 'Page.getFrameTree') {
        return { result: { frameTree: { frame: { id: 'frame-main', loaderId: 'document-main', url: 'https://example.test/' } } } }
      }
      if (message.method === 'Page.createIsolatedWorld') return { result: { executionContextId: 77 } }
      if (message.method !== 'Runtime.evaluate') return undefined
      evaluations.push(message.params)
      const expression = String(message.params?.expression ?? '')
      if (expression.includes('new AbortController')) {
        const jobId = /"([0-9a-f-]{36})"/u.exec(expression)?.[1]
        return { result: { result: { value: jobId } } }
      }
      if (expression.includes('job.blob.slice')) {
        return { result: { result: { value: payload.toString('base64') } } }
      }
      if (expression.includes('return { status: job.status')) {
        return { result: { result: { value: {
          status: 'ready',
          size: payload.length,
          error: '',
          responseUrl: 'https://cdn.example.test/final.bin?token=secret',
          httpStatus: 200,
          redirected: true,
          serviceWorkerControlled,
        } } } }
      }
      return { result: { result: { value: true } } }
    },
  })
  await browser.listen()
  writeFileSync(join(folder, 'DevToolsActivePort'), `${browser.port}\n`)
  const host = new SystemBrowserViewHost({ kind: 'chrome', path: 'never-spawned' }, folder)
  const target = join(folder, 'download.bin')
  try {
    await host.listPages()
    const transfer = await host.createView().download('https://example.test/download.bin', target)
    assert.deepEqual(transfer, {
      mechanism: 'isolated-browser-context',
      finalOrigin: 'https://cdn.example.test',
      status: 200,
      redirected: true,
      bytes: payload.length,
      sha256: createHash('sha256').update(payload).digest('hex'),
    })
    assert.deepEqual(readFileSync(target), payload)
    const secondTarget = join(folder, 'download-again.bin')
    await host.createView().download('https://example.test/download.bin', secondTarget)
    assert.deepEqual(readFileSync(secondTarget), payload)
    serviceWorkerControlled = true
    const syntheticTarget = join(folder, 'synthetic.bin')
    const syntheticTransfer = await host.createView().download('https://example.test/download.bin', syntheticTarget)
    assert.equal(syntheticTransfer, undefined, 'a service-worker-controlled page cannot supply network provenance')
    assert.deepEqual(readFileSync(syntheticTarget), payload, 'the browser-semantic synthetic download itself is still kept')
    for (let attempt = 0; attempt < 20 && evaluations.length < 12; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.ok(evaluations.length >= 12, 'start, status, chunk and discard evaluations all ran for both downloads')
    assert.ok(evaluations.every(params => params.contextId === 77), 'every download evaluation stays in the isolated context')
    assert.equal(evaluations.some(params => String(params.expression).includes('token=secret')), false, 'the host never evaluates the final URL back into the page')
    const worlds = browser.commands.filter(command => command.method === 'Page.createIsolatedWorld')
    assert.equal(worlds.length, 3)
    assert.ok(worlds.every(command => command.params.worldName === 'dsh-browser-download'), 'reused tabs reuse the document-scoped download world')
  } finally {
    host.dispose()
    await browser.kill()
    rmSync(folder, { recursive: true, force: true })
  }
})

test('a timeout after the final chunk prevents the file commit', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'dsh-download-timeout-'))
  const target = join(folder, 'download.bin')
  const payload = Buffer.from('abc')
  const controller = new AbortController()
  const handle = {
    async sendCommand(method, params = {}) {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'frame-main', loaderId: 'document-main', url: 'https://example.test/' } } }
      }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 77 }
      if (method !== 'Runtime.evaluate') return {}
      const expression = String(params.expression ?? '')
      if (expression.includes('new AbortController')) {
        return { result: { value: /"([0-9a-f-]{36})"/u.exec(expression)?.[1] } }
      }
      if (expression.includes('return { status: job.status')) {
        return { result: { value: {
          status: 'ready', size: payload.length, error: '', responseUrl: 'https://example.test/final',
          httpStatus: 200, redirected: false, serviceWorkerControlled: false,
        } } }
      }
      if (expression.includes('job.blob.slice')) {
        controller.abort(new Error('download timed out'))
        return { result: { value: payload.toString('base64') } }
      }
      return { result: { value: true } }
    },
  }
  try {
    await assert.rejects(
      () => downloadSystemBrowserPage(handle, 'https://example.test/download.bin', target, { signal: controller.signal }),
      /download timed out/,
    )
    assert.equal(existsSync(target), false, 'a timed-out download must not occupy the retry path')
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})


test('a real browser download is isolated from main-world fetch monkey-patching', {
  skip: !process.env.DSH_TEST_CHROME && 'set DSH_TEST_CHROME to a Chromium executable',
  timeout: 30000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-download-live-'))
  const payload = Buffer.from('real network bytes')
  const server = createServer((request, response) => {
    if (request.url === '/') {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end(`<script>
        window.fetch = () => Promise.resolve(new Response('patched main-world bytes'))
        window.__downloadPatchInstalled = true
      </script>patched page`)
      return
    }
    if (request.url === '/download') {
      response.writeHead(302, { location: '/final' })
      response.end()
      return
    }
    if (request.url === '/final') {
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length })
      response.end(payload)
      return
    }
    response.writeHead(404)
    response.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const host = new SystemBrowserViewHost(
    { kind: 'chrome', path: process.env.DSH_TEST_CHROME },
    join(root, 'profile'),
    process.platform === 'linux' ? ['--no-sandbox'] : [],
    undefined,
    undefined,
    'headless',
    undefined,
    undefined,
    { managed: true },
  )
  t.after(async () => {
    await host.dispose()
    server.closeAllConnections?.()
    await new Promise(done => server.close(() => done()))
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const view = host.createView()
  await view.sendCommand('Page.navigate', { url: `${base}/` })
  let patched = false
  for (let attempt = 0; attempt < 30 && !patched; attempt += 1) {
    const result = await view.sendCommand('Runtime.evaluate', {
      expression: 'window.__downloadPatchInstalled === true',
      returnByValue: true,
    }, { initialize: false }).catch(() => undefined)
    patched = result?.result?.value === true
    if (!patched) await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(patched, true, 'the main-world monkey patch was installed before downloading')
  const target = join(root, 'download.bin')
  const transfer = await view.download(`${base}/download`, target)
  assert.equal(readFileSync(target).toString(), payload.toString())
  assert.equal(transfer?.mechanism, 'isolated-browser-context')
  assert.equal(transfer?.finalOrigin, base)
  assert.equal(transfer?.status, 200)
  assert.equal(transfer?.redirected, true)
  assert.equal(transfer?.bytes, payload.length)
  assert.equal(transfer?.sha256, createHash('sha256').update(payload).digest('hex'))
})
