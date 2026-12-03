import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { once } from 'node:events'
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
