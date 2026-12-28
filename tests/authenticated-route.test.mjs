import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { authenticatedRoute, pairedRoute, isDirectLoopback } from '../lib/host/authenticated-route.js'

async function withServer(connection, handler, run) {
  const server = createServer(authenticatedRoute(connection, handler))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  try {
    await run(base)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

async function withPeerServer(route, peer, run) {
  const server = createServer((request, response) => route(request, response, peer))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  try {
    await run(base)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

function hostSession(isValid = request => request.headers.cookie === 'dsh_session=signed-test-cookie') {
  return {
    authorizeIndex(request, response) {
      if (isValid(request)) return true
      response.writeHead(401, { 'cache-control': 'no-store' })
      response.end('unauthorized')
      return false
    },
  }
}

test('forged browser and desktop headers cannot bypass host authentication', async () => {
  let captures = 0
  await withServer(() => hostSession(), (_request, response) => {
    captures++
    response.writeHead(200, { 'content-type': 'image/jpeg' })
    response.end(Buffer.from([0xff, 0xd8]))
  }, async base => {
    for (const headers of [
      {},
      { origin: base },
      { 'user-agent': 'Mozilla/5.0', 'accept-language': 'en' },
      { origin: 'dsh-app://app' },
      { referer: 'dsh-desktop://app/' },
      { cookie: 'dsh_session=forged' },
    ]) {
      const response = await fetch(base + '/browser-view/frame?session=known-session', { headers })
      assert.equal(response.status, 401)
      assert.equal(await response.text(), 'unauthorized')
    }
  })
  assert.equal(captures, 0, 'authentication runs before any page capture')
})

test('the current host cookie is checked again for every request and method', async () => {
  let allowed = true
  let writes = 0
  await withServer(() => hostSession(request => allowed && request.headers.cookie === 'dsh_session=signed-test-cookie'), (_request, response) => {
    writes++
    response.writeHead(200)
    response.end('saved')
  }, async base => {
    const headers = { cookie: 'dsh_session=signed-test-cookie' }
    const first = await fetch(base + '/settings', { method: 'PUT', headers, body: '{}' })
    assert.equal(first.status, 200)
    assert.equal(await first.text(), 'saved')
    allowed = false
    const second = await fetch(base + '/settings', { method: 'PUT', headers, body: '{}' })
    assert.equal(second.status, 401)
    await second.text()
  })
  assert.equal(writes, 1, 'revoked access never reaches the write operation')
})

test('a missing or disposed connection service refuses the route', async () => {
  for (const connection of [
    () => undefined,
    () => ({}),
    () => { throw new Error('disposed') },
  ]) {
    await withServer(connection, () => assert.fail('must not run without host authentication'), async base => {
      const response = await fetch(base)
      assert.equal(response.status, 503)
      assert.deepEqual(await response.json(), { error: 'browser-auth-unavailable' })
    })
  }
})

test('the host owns an authentication redirect or denial response', async () => {
  await withServer(() => ({
    authorizeIndex(_request, response) {
      response.writeHead(303, { location: '/' })
      response.end()
      return false
    },
  }), () => assert.fail('must not overwrite the host response'), async base => {
    const response = await fetch(base + '/protected', { redirect: 'manual' })
    assert.equal(response.status, 303)
    assert.equal(response.headers.get('location'), '/')
    await response.text()
  })
})

test('legacy host 401 for compat-report keeps its auth challenge and JSON response headers intact', async () => {
  await withServer(() => ({
    authorizeIndex(_request, response) {
      response.writeHead(401, {
        'content-type': 'application/json; charset=utf-8',
        'www-authenticate': 'DSH-Session realm="compat-report"',
        'cache-control': 'no-store',
      })
      response.end(JSON.stringify({ error: 'unauthorized' }))
      return false
    },
  }), () => assert.fail('must not call compat-report without authorization'), async base => {
    const response = await fetch(base + '/compat-report')
    assert.equal(response.status, 401)
    assert.equal(response.headers.get('www-authenticate'), 'DSH-Session realm="compat-report"')
    assert.match(response.headers.get('content-type') ?? '', /^application\/json(?:\s*;|$)/u)
    assert.deepEqual(await response.json(), { error: 'unauthorized' })
  })
})

test('DSH 0.2.3 host-admitted live peer bypasses legacy connection lookup on authenticatedRoute and pairedRoute', async () => {
  for (const wrap of [authenticatedRoute, pairedRoute]) {
    const controller = new AbortController()
    const peer = { signal: controller.signal }
    let receivedPeer
    let legacyLookups = 0
    const route = wrap(
      () => { legacyLookups++; return undefined },
      (_request, response, admitted) => {
        receivedPeer = admitted
        response.writeHead(200)
        response.end('ok')
      },
    )
    await withPeerServer(route, peer, async base => {
      const response = await fetch(base + '/settings')
      assert.equal(response.status, 200)
      assert.equal(await response.text(), 'ok')
    })
    assert.equal(receivedPeer, peer)
    assert.equal(legacyLookups, 0)
  }
})

test('DSH 0.2.3 aborted peer returns 401 without calling handler or legacy connection', async () => {
  for (const wrap of [authenticatedRoute, pairedRoute]) {
    const controller = new AbortController()
    controller.abort()
    let calls = 0
    const route = wrap(
      () => { assert.fail('must not fall back to legacy connection when peer is supplied') },
      () => { calls++; assert.fail('must not invoke handler for aborted peer') },
    )
    await withPeerServer(route, { signal: controller.signal }, async base => {
      const response = await fetch(base + '/settings')
      assert.equal(response.status, 401)
      assert.match(response.headers.get('content-type') ?? '', /^application\/json(?:\s*;|$)/u, 'plugin-owned 401 is JSON even when the host asks for compat-report JSON')
      assert.deepEqual(await response.json(), { error: 'unauthorized' })
    })
    assert.equal(calls, 0)
  }
})

test('machine-wide bridge changes require a direct loopback request', () => {
  const request = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers })
  for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    assert.equal(isDirectLoopback(request(address)), true)
    for (const name of ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip']) {
      assert.equal(isDirectLoopback(request(address, { [name]: 'remote.example' })), false)
    }
  }
  assert.equal(isDirectLoopback(request('192.168.1.20')), false)
  assert.equal(isDirectLoopback(request(undefined)), false)
  assert.equal(isDirectLoopback({ headers: {} }), false)
})
