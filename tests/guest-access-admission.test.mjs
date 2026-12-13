import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { registerWebGuest, GUEST_ACCESS_IDLE_TIMEOUT_MS, MAX_GUEST_ACCESS_TOKENS } from '../src/web-guest.ts'
import { guestPath } from '../src/host/guest-route.ts'
import { GUEST_ACCESS_GLOBAL, GUEST_ACCESS_PARAM, GUEST_ACCESS_ROUTE, GUEST_ACCESS_REVOKE_ROUTE, GUEST_DOCUMENT_ROUTE, GUEST_ROUTE } from '../assets/browser-policy.mjs'

function mount() {
  const listeners = {}
  const routes = []
  registerWebGuest({
    inject(names, install) {
      assert.deepEqual(names, ['webServer'])
      install({
        effect: callback => callback(),
        webServer: { register(route) { routes.push(route); return () => {} } },
        on(name, listener) { listeners[name] = listener; return () => { delete listeners[name] } },
      })
    },
    get() { return undefined },
  })
  return { listeners, routes }
}

function mint(listeners, peer) {
  const table = []
  listeners['webserver/index-inject'](table, peer)
  assert.equal(table.length, 1)
  assert.equal(table[0].kind, 'global')
  assert.equal(table[0].name, GUEST_ACCESS_GLOBAL)
  assert.match(table[0].value.token, /^[\w-]{32,}$/u)
  return table[0].value
}

const makeRequest = url => ({ url, method: 'GET', headers: { host: 'dsh.example' }, socket: {} })

function makePost(body) {
  return Object.assign(Readable.from([JSON.stringify(body)]), {
    url: GUEST_ACCESS_ROUTE,
    method: 'POST',
    headers: { host: 'dsh.example', 'content-type': 'application/json' },
    socket: {},
  })
}

const makeResponse = () => ({
  headers: {}, status: undefined, body: undefined,
  setHeader(name, value) { this.headers[name.toLowerCase()] = value },
  writeHead(status, headers = {}) { this.status = status; Object.assign(this.headers, headers) },
  end(body) { this.body = body },
  json() { return JSON.parse(String(this.body)) },
})

async function guestDelegated(listeners, token) {
  const response = makeResponse()
  let delegated = false
  await listeners['webserver/request'](
    makeRequest(guestPath('http://127.0.0.1/private') + `&${GUEST_ACCESS_PARAM}=${encodeURIComponent(token)}`),
    response,
    async () => { delegated = true },
  )
  return delegated
}

test('the host hook mints a document capability and owns only credentialed exact guest requests', async () => {
  const { listeners, routes } = mount()
  assert.equal(routes.length, 4)
  assert.equal(routes[0].path, GUEST_ACCESS_REVOKE_ROUTE)
  assert.equal(routes[1].path, GUEST_DOCUMENT_ROUTE)
  assert.equal(routes[2].path, GUEST_ACCESS_ROUTE)
  assert.equal(routes[3].path, GUEST_ROUTE)
  assert.equal(typeof listeners['webserver/index-inject'], 'function')
  assert.equal(typeof listeners['webserver/request'], 'function')

  const lifetime = new AbortController()
  const { token } = mint(listeners, { signal: lifetime.signal })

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
  assert.equal(await guestDelegated(listeners, token), true, 'disposing the owning Peer revokes the guest capability')
})

test('guest traffic does not renew the bearer capability', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { listeners } = mount()
  const lifetime = new AbortController()
  const { token } = mint(listeners, { signal: lifetime.signal })

  t.mock.timers.tick(GUEST_ACCESS_IDLE_TIMEOUT_MS - 1)
  assert.equal(await guestDelegated(listeners, token), false, 'capability is live before its idle expiry')
  t.mock.timers.tick(1)
  assert.equal(await guestDelegated(listeners, token), true, 'using the capability as a guest did not extend it')
})

test('the authenticated renewal route extends only the owning peer capability', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { listeners, routes } = mount()
  const access = routes.find(route => route.path === GUEST_ACCESS_ROUTE)
  const lifetime = new AbortController()
  const peer = { signal: lifetime.signal }
  const { token, revocation } = mint(listeners, peer)

  const impostor = makeResponse()
  await access.handler(makePost({ token, revocation: 'forged' }), impostor, peer)
  assert.equal(impostor.status, 401, 'the bearer token alone cannot renew or rotate the capability')

  const renewal = makeResponse()
  await access.handler(makePost({ token, revocation }), renewal, peer)
  assert.equal(renewal.status, 200)
  assert.equal(renewal.json().token, token)

  t.mock.timers.tick(GUEST_ACCESS_IDLE_TIMEOUT_MS - 1)
  assert.equal(await guestDelegated(listeners, token), false, 'renewed capability remains live')
  t.mock.timers.tick(1)
  assert.equal(await guestDelegated(listeners, token), true, 'renewal expiry is bounded')

  const rotated = makeResponse()
  await access.handler(makePost({ token, revocation }), rotated, peer)
  assert.equal(rotated.status, 200)
  const replacement = rotated.json().token
  assert.equal(rotated.json().revocation, revocation, 'rotation keeps the document control key stable')
  assert.notEqual(replacement, token, 'an expired capability rotates instead of becoming valid again')
  assert.equal(await guestDelegated(listeners, replacement), false)
})

test('explicit revocation invalidates the capability immediately', async () => {
  const { listeners, routes } = mount()
  const revocation = routes.find(route => route.path === GUEST_ACCESS_REVOKE_ROUTE)
  const lifetime = new AbortController()
  const { token, revocation: key } = mint(listeners, { signal: lifetime.signal })

  const ignored = makeResponse()
  await revocation.handler(makePost({ token, revocation: 'forged' }), ignored)
  assert.equal(ignored.status, 200)
  assert.equal(await guestDelegated(listeners, token), false, 'a forged revocation key cannot revoke the capability')

  const revoked = makeResponse()
  await revocation.handler(makePost({ token, revocation: key }), revoked)
  assert.equal(revoked.status, 200)
  assert.equal(await guestDelegated(listeners, token), true, 'owning document revocation is immediate')
})


test('explicit revocation wins close and renewal races across rotation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { listeners, routes } = mount()
  const access = routes.find(route => route.path === GUEST_ACCESS_ROUTE)
  const revocationRoute = routes.find(route => route.path === GUEST_ACCESS_REVOKE_ROUTE)
  const lifetime = new AbortController()
  const peer = { signal: lifetime.signal }
  const { token, revocation } = mint(listeners, peer)

  t.mock.timers.tick(GUEST_ACCESS_IDLE_TIMEOUT_MS + 1)
  const rotated = makeResponse()
  await access.handler(makePost({ token, revocation }), rotated, peer)
  assert.equal(rotated.status, 200)
  const replacement = rotated.json().token
  assert.notEqual(replacement, token)

  const revoked = makeResponse()
  await revocationRoute.handler(makePost({ token, revocation }), revoked)
  assert.equal(revoked.status, 200)
  assert.equal(await guestDelegated(listeners, replacement), true, 'a superseded-token close revocation revokes the rotated replacement')

  const renewed = makeResponse()
  await access.handler(makePost({ token, revocation }), renewed, peer)
  assert.equal(renewed.status, 401, 'an in-flight renewal cannot recreate an explicitly revoked document capability')
})


test('explicit revocation tombstones an already expired document key', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { listeners, routes } = mount()
  const access = routes.find(route => route.path === GUEST_ACCESS_ROUTE)
  const revocationRoute = routes.find(route => route.path === GUEST_ACCESS_REVOKE_ROUTE)
  const peer = { signal: new AbortController().signal }
  const { token, revocation } = mint(listeners, peer)

  t.mock.timers.tick(GUEST_ACCESS_IDLE_TIMEOUT_MS + 1)
  const revoked = makeResponse()
  await revocationRoute.handler(makePost({ token, revocation }), revoked)
  assert.equal(revoked.status, 200)

  const renewed = makeResponse()
  await access.handler(makePost({ token, revocation }), renewed, peer)
  assert.equal(renewed.status, 401, 'a close racing the expiry cannot recreate the document capability')
})


test('anonymous revocation noise cannot evict a validated close tombstone', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { listeners, routes } = mount()
  const access = routes.find(route => route.path === GUEST_ACCESS_ROUTE)
  const revocationRoute = routes.find(route => route.path === GUEST_ACCESS_REVOKE_ROUTE)
  const peer = { signal: new AbortController().signal }
  const { token, revocation } = mint(listeners, peer)

  t.mock.timers.tick(GUEST_ACCESS_IDLE_TIMEOUT_MS + 1)
  const revoked = makeResponse()
  await revocationRoute.handler(makePost({ token, revocation }), revoked)
  assert.equal(revoked.status, 200)

  for (let index = 0; index < MAX_GUEST_ACCESS_TOKENS + 1; index++) {
    const noise = makeResponse()
    await revocationRoute.handler(makePost({ token: `noise-token-${index}`, revocation: `noise-key-${index}` }), noise)
    assert.equal(noise.status, 200)
  }

  const renewed = makeResponse()
  await access.handler(makePost({ token, revocation }), renewed, peer)
  assert.equal(renewed.status, 401, 'unverified anonymous keys must not evict the validated revocation tombstone')
})
