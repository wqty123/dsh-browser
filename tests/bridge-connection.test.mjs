import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BridgeConnection } from '../lib/browser-electron/bridge-connection.js'

test('a correlated request timeout does not fail unrelated in-flight bridge calls', async t => {
  const sockets = new Set()
  const server = createServer(socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    let pending = ''
    socket.on('data', chunk => {
      pending += chunk
      let index
      while ((index = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, index)
        pending = pending.slice(index + 1)
        const request = JSON.parse(line)
        if (request.op === undefined) continue
        if (request.method === 'slow') continue
        socket.write(JSON.stringify({ ok: true, result: { method: request.method }, bridgeRequestId: request.bridgeRequestId }) + '\n')
      }
    })
    socket.on('error', () => {})
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const wire = new BridgeConnection({ port: server.address().port, token: 'fixture', pid: process.pid })
  t.after(() => {
    wire.close()
    for (const socket of sockets) socket.destroy()
    server.close()
  })

  await wire.call({ op: 'version' }, 1_000)
  const slow = wire.call({ op: 'cdp', handle: 'fixture', method: 'slow' }, 25)
  const independent = wire.call({ op: 'cdp', handle: 'fixture', method: 'fast' }, 1_000)
  await assert.rejects(slow, /bridge timed out after 25ms/)
  assert.deepEqual(await independent, { ok: true, result: { method: 'fast' }, bridgeRequestId: 3 })
})

for (const op of ['version', 'list']) {
  test(`${op} retries once when a reused bridge socket drops`, async t => {
    const sockets = []
    const server = createServer(socket => {
      sockets.push(socket)
      let pending = ''
      socket.on('data', chunk => {
        pending += chunk
        let index
        while ((index = pending.indexOf('\n')) !== -1) {
          const line = pending.slice(0, index)
          pending = pending.slice(index + 1)
          const request = JSON.parse(line)
          if (request.op === undefined) continue
          if (sockets.length === 1) {
            if (request.bridgeRequestId === 1) {
              socket.write(JSON.stringify({ ok: true, first: true, bridgeRequestId: request.bridgeRequestId }) + '\n')
            } else {
              socket.destroy()
            }
          } else {
            socket.write(JSON.stringify({ ok: true, retried: true, bridgeRequestId: request.bridgeRequestId }) + '\n')
          }
        }
      })
      socket.on('error', () => {})
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const wire = new BridgeConnection({ port: server.address().port, token: 'fixture', pid: process.pid })
    t.after(() => {
      wire.close()
      for (const socket of sockets) socket.destroy()
      server.close()
    })

    assert.equal((await wire.call({ op }, 1_000)).first, true)
    assert.equal((await wire.call({ op }, 1_000)).retried, true)
    assert.equal(sockets.length, 2, 'the dropped socket is retried on exactly one replacement connection')
  })
}

test('a write request is not retried after its bridge socket drops', async t => {
  const sockets = []
  let writes = 0
  const server = createServer(socket => {
    sockets.push(socket)
    let pending = ''
    socket.on('data', chunk => {
      pending += chunk
      let index
      while ((index = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, index)
        pending = pending.slice(index + 1)
        const request = JSON.parse(line)
        if (request.op === undefined) continue
        if (request.op === 'version') {
          socket.write(JSON.stringify({ ok: true, bridgeRequestId: request.bridgeRequestId }) + '\n')
        } else {
          writes += 1
          socket.destroy()
        }
      }
    })
    socket.on('error', () => {})
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const wire = new BridgeConnection({ port: server.address().port, token: 'fixture', pid: process.pid })
  t.after(() => {
    wire.close()
    for (const socket of sockets) socket.destroy()
    server.close()
  })

  await wire.call({ op: 'version' }, 1_000)
  await assert.rejects(
    wire.call({ op: 'cdp', handle: 'fixture', method: 'Runtime.evaluate' }, 1_000),
    /bridge connection closed|ECONNRESET/,
  )
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(writes, 1)
  assert.equal(sockets.length, 1, 'a non-idempotent request is never replayed')
})

test('a read-only probe follows a rotated bridge endpoint after its socket drops', async t => {
  const endpointPath = join(mkdtempSync(join(tmpdir(), 'bridge-rotation-')), 'endpoint.json')
  const sockets = []
  let rotatedPort
  const writeEndpoint = port => writeFileSync(endpointPath, JSON.stringify({
    port,
    token: 'fixture',
    pid: process.pid,
    updatedAt: new Date().toISOString(),
  }))
  const replacement = createServer(socket => {
    sockets.push(socket)
    let pending = ''
    socket.on('data', chunk => {
      pending += chunk
      let index
      while ((index = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, index)
        pending = pending.slice(index + 1)
        const request = JSON.parse(line)
        if (request.op !== undefined) socket.write(JSON.stringify({ ok: true, rotated: true, bridgeRequestId: request.bridgeRequestId }) + '\n')
      }
    })
    socket.on('error', () => {})
  })
  replacement.listen(0, '127.0.0.1')
  await once(replacement, 'listening')
  rotatedPort = replacement.address().port

  const original = createServer(socket => {
    sockets.push(socket)
    let pending = ''
    socket.on('data', chunk => {
      pending += chunk
      let index
      while ((index = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, index)
        pending = pending.slice(index + 1)
        const request = JSON.parse(line)
        if (request.op === undefined) continue
        writeEndpoint(rotatedPort)
        socket.destroy()
      }
    })
    socket.on('error', () => {})
  })
  original.listen(0, '127.0.0.1')
  await once(original, 'listening')
  writeEndpoint(original.address().port)
  const wire = new BridgeConnection(
    { port: original.address().port, token: 'fixture', pid: process.pid },
    endpointPath,
  )
  t.after(() => {
    wire.close()
    for (const socket of sockets) socket.destroy()
    original.close()
    replacement.close()
  })

  assert.equal((await wire.call({ op: 'version' }, 1_000)).rotated, true)
  assert.equal(sockets.length, 2, 'one connection serves the old port and one the rotated port')
})

test('a read-only retry is attempted at most once', async t => {
  const sockets = []
  const server = createServer(socket => {
    sockets.push(socket)
    let pending = ''
    socket.on('data', chunk => {
      pending += chunk
      let index
      while ((index = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, index)
        pending = pending.slice(index + 1)
        const request = JSON.parse(line)
        if (request.op === undefined) continue
        if (request.bridgeRequestId === 1) socket.write(JSON.stringify({ ok: true, bridgeRequestId: request.bridgeRequestId }) + '\n')
        else socket.destroy()
      }
    })
    socket.on('error', () => {})
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const wire = new BridgeConnection({ port: server.address().port, token: 'fixture', pid: process.pid })
  t.after(() => {
    wire.close()
    for (const socket of sockets) socket.destroy()
    server.close()
  })

  await wire.call({ op: 'version' }, 1_000)
  await assert.rejects(wire.call({ op: 'version' }, 1_000), /bridge connection closed|ECONNRESET/)
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(sockets.length, 2, 'the first retry is the only retry')
})

test('a read retries on a rotated endpoint another call already adopted', async t => {
  const endpointPath = join(mkdtempSync(join(tmpdir(), 'bridge-adopted-rotation-')), 'endpoint.json')
  const sockets = []
  let firstRequestSeen
  const firstRequest = new Promise(resolve => { firstRequestSeen = resolve })
  const writeEndpoint = port => writeFileSync(endpointPath, JSON.stringify({
    port,
    token: 'fixture',
    pid: process.pid,
    updatedAt: new Date().toISOString(),
  }))
  const answerRotated = socket => {
    let pending = ''
    socket.on('data', chunk => {
      pending += chunk
      let index
      while ((index = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, index)
        pending = pending.slice(index + 1)
        const request = JSON.parse(line)
        if (request.op !== undefined) socket.write(JSON.stringify({ ok: true, rotated: true, bridgeRequestId: request.bridgeRequestId }) + '\n')
      }
    })
  }
  const replacement = createServer(socket => {
    sockets.push(socket)
    answerRotated(socket)
    socket.on('error', () => {})
  })
  replacement.listen(0, '127.0.0.1')
  await once(replacement, 'listening')

  const original = createServer(socket => {
    sockets.push(socket)
    let pending = ''
    socket.on('data', chunk => {
      pending += chunk
      let index
      while ((index = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, index)
        pending = pending.slice(index + 1)
        const request = JSON.parse(line)
        if (request.op !== undefined) firstRequestSeen()
      }
    })
    socket.on('error', () => {})
  })
  original.listen(0, '127.0.0.1')
  await once(original, 'listening')
  writeEndpoint(original.address().port)
  const wire = new BridgeConnection(
    { port: original.address().port, token: 'fixture', pid: process.pid },
    endpointPath,
  )
  t.after(() => {
    wire.close()
    for (const socket of sockets) socket.destroy()
    original.close()
    replacement.close()
  })

  const first = wire.call({ op: 'version' }, 1_000)
  await firstRequest
  writeEndpoint(replacement.address().port)
  const second = wire.call({ op: 'list' }, 1_000)
  assert.equal((await first).rotated, true, 'the call displaced by the adoption reaches the rotated bridge')
  assert.equal((await second).rotated, true)
})

test('a read retry keeps the caller\'s original timeout budget', async t => {
  const sockets = []
  const server = createServer(socket => {
    sockets.push(socket)
    let pending = ''
    socket.on('data', chunk => {
      pending += chunk
      let index
      while ((index = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, index)
        pending = pending.slice(index + 1)
        const request = JSON.parse(line)
        if (request.op === undefined) continue
        if (request.bridgeRequestId === 1) {
          socket.write(JSON.stringify({ ok: true, bridgeRequestId: request.bridgeRequestId }) + '\n')
        } else if (sockets.length === 1) {
          setTimeout(() => socket.destroy(), 100).unref()
        } else {
          setTimeout(() => {
            socket.write(JSON.stringify({ ok: true, tooLate: true, bridgeRequestId: request.bridgeRequestId }) + '\n')
          }, 220).unref()
        }
      }
    })
    socket.on('error', () => {})
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const wire = new BridgeConnection({ port: server.address().port, token: 'fixture', pid: process.pid })
  t.after(() => {
    wire.close()
    for (const socket of sockets) socket.destroy()
    server.close()
  })

  await wire.call({ op: 'version' }, 1_000)
  await assert.rejects(wire.call({ op: 'version' }, 250), /bridge timed out/)
})
