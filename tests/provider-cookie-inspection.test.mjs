import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { makeHost } from './helpers/provider-host.mjs'

test('carrier cookie inspection uses full browser-context metadata without exposing values', async () => {
  const nowSeconds = Math.floor(Date.now() / 1000)
  const calls = []
  const host = makeHost({
    command(method, params) {
      calls.push(method)
      if (method === 'Storage.getCookies') return {
        cookies: [
          { domain: 'example.com', path: '/', secure: true, expires: nowSeconds + 3600, name: 'secret-name', value: 'secret-value' },
          { domain: '.example.com', path: '/', secure: false, name: 'session-cookie', value: 'session-value' },
        ],
      }
      if (method === 'Network.getCookies') throw new Error('fallback must not be needed')
    },
  })
  const provider = new ElectronBrowserProvider(host)
  assert.deepEqual(await provider.inspectCookiesForOrigin('https://example.com'), { state: 'carrier-session-required', detail: 'open or adopt a browser page before inspecting the active carrier' })
  await provider.open('session-owner')
  const result = await provider.inspectCookiesForOrigin('https://example.com')
  assert.equal(result.coverage, 'browser-context')
  assert.equal(result.state, 'cookie-present')
  assert.equal(result.status.applicable, 2)
  assert.equal(result.status.matching, 2)
  assert.equal(result.status.secure, 1)
  assert.equal(JSON.stringify(result).includes('secret'), false)
  assert.deepEqual(calls, ['Storage.getCookies'])
  provider.dispose()
})

test('carrier cookie inspection falls back to page-url scope when browser-context inspection is unsupported', async () => {
  const calls = []
  const host = makeHost({
    command(method, params) {
      calls.push(method)
      if (method === 'Storage.getCookies') throw new Error('method unavailable')
      if (method === 'Network.getCookies') {
        assert.deepEqual(params, { urls: ['https://example.com/'] })
        return { cookies: [{ domain: 'example.com', path: '/', secure: false, name: 'secret-name', value: 'secret-value' }] }
      }
    },
  })
  const provider = new ElectronBrowserProvider(host)
  await provider.open('session-owner')
  const result = await provider.inspectCookiesForOrigin('https://example.com')
  assert.equal(result.coverage, 'page-url')
  assert.equal(result.state, 'cookie-present')
  assert.deepEqual(calls.slice(0, 2), ['Storage.getCookies', 'Network.getCookies'])
  assert.equal(JSON.stringify(result).includes('secret'), false)
  provider.dispose()
})

test('carrier cookie inspection skips closed materialization candidates and never initializes a page', async () => {
  const nowSeconds = Math.floor(Date.now() / 1000)
  const seen = []
  const host = makeHost({
    command(method, params, options) {
      seen.push([method, options])
      if (method === 'Storage.getCookies') return { cookies: [{ domain: 'example.com', path: '/', secure: false, expires: nowSeconds + 3600 }] }
    },
  })
  const provider = new ElectronBrowserProvider(host)
  const session = await provider.open('session-owner')
  await provider.openUrl(session, { url: 'https://example.com/', newTab: true })
  const handles = [...host.views.keys()]
  host.viewMaterialized = handle => handle.id === handles[1]
  const result = await provider.inspectCookiesForOrigin('https://example.com')
  assert.equal(result.state, 'cookie-present')
  assert.equal(seen.some(([method]) => method === 'Storage.getCookies'), true)
  for (const [, options] of seen.filter(([method]) => method === 'Storage.getCookies')) {
    assert.deepEqual(options, { present: false, initialize: false })
  }
  provider.dispose()
})
