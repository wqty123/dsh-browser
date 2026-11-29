import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerWebGuest } from '../src/web-guest.ts'
import { guestPath } from '../src/browser-electron/guest-route.ts'
import { GUEST_ACCESS_GLOBAL, GUEST_ACCESS_PARAM, GUEST_ROUTE } from '../assets/browser-policy.mjs'

test('the host hook mints a document capability and owns only credentialed exact guest requests', async () => {
  const listeners = {}
  const routes = []
  registerWebGuest({ inject(names, install) {
    assert.deepEqual(names, ['webServer'])
    install({
      effect: callback => callback(),
      webServer: { register(route) { routes.push(route); return () => {} } },
      on(name, listener) { listeners[name] = listener; return () => { delete listeners[name] } },
    })
  } })
  assert.equal(routes.length, 1)
  assert.equal(typeof listeners['webserver/index-inject'], 'function')
  assert.equal(typeof listeners['webserver/request'], 'function')

  const table = []
  const lifetime = new AbortController()
  listeners['webserver/index-inject'](table, { signal: lifetime.signal })
  assert.equal(table.length, 1)
  assert.equal(table[0].kind, 'global')
  assert.equal(table[0].name, GUEST_ACCESS_GLOBAL)
  const token = table[0].value.token
  assert.match(token, /^[\w-]{32,}$/u)

  const makeRequest = url => ({ url, method: 'GET', headers: { host: 'dsh.example' }, socket: {} })
  const makeResponse = () => ({
    headers: {}, status: undefined, body: undefined,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value },
    writeHead(status, headers = {}) { this.status = status; Object.assign(this.headers, headers) },
    end(body) { this.body = body },
  })
  for (const [url, owned] of [
    [guestPath('http://127.0.0.1/private') + `&${GUEST_ACCESS_PARAM}=${encodeURIComponent(token)}`, true],
    [guestPath('http://127.0.0.1/private'), false],
    [guestPath('http://127.0.0.1/private') + `&${GUEST_ACCESS_PARAM}=forged`, false],
    [`/other?u=x&${GUEST_ACCESS_PARAM}=${encodeURIComponent(token)}`, false],
    [`${GUEST_ROUTE}x?u=x&${GUEST_ACCESS_PARAM}=${encodeURIComponent(token)}`, false],
  ]) {
    const response = makeResponse()
    let delegated = false
    await listeners['webserver/request'](makeRequest(url), response, async () => { delegated = true })
    assert.equal(!delegated, owned, url)
    if (owned) {
      assert.equal(response.status, 403)
      assert.match(String(response.body), /not allowed/u)
    } else assert.equal(response.status, undefined)
  }

  lifetime.abort()
  const revoked = makeResponse()
  let delegated = false
  await listeners['webserver/request'](
    makeRequest(guestPath('http://127.0.0.1/private') + `&${GUEST_ACCESS_PARAM}=${encodeURIComponent(token)}`),
    revoked,
    async () => { delegated = true },
  )
  assert.equal(delegated, true, 'disposing the owning Peer revokes the guest capability')
})
