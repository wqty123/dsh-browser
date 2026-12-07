import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { EventEmitter, once } from 'node:events'
import { bufferedCapturedBody, captureBody, pipeCapturedBody } from '../lib/host/guest-body.js'

test('closing the guest response cancels the upstream remainder instead of waiting for drain', { timeout: 3000 }, async t => {
  let cancelled = false
  let piping
  const server = createServer((req, res) => {
    piping = (async () => {
      const stream = new ReadableStream({
        pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)) },
        cancel() { cancelled = true },
      })
      const captured = await captureBody(new Response(stream), 1)
      res.writeHead(200)
      await pipeCapturedBody(captured, res)
    })()
    piping.catch(error => req.destroy(error))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await new Promise(resolve => {
    const req = httpRequest({ hostname: '127.0.0.1', port: server.address().port }, response => {
      response.destroy()
      resolve()
    })
    req.on('error', () => resolve())
    req.end()
  })
  await piping
  assert.equal(cancelled, true)
})

test('captureBody accepts an empty response and bufferedCapturedBody finishes an oversized stream', async () => {
  assert.deepEqual(await captureBody(new Response(null), 1), { chunks: [], oversized: false })
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2]))
      controller.enqueue(new Uint8Array([3]))
      controller.close()
    },
  })
  const captured = await captureBody(new Response(stream), 1)
  assert.equal(captured.oversized, true)
  assert.deepEqual([...await bufferedCapturedBody(captured)], [1, 2, 3])
})

test('pipeCapturedBody waits for drain, writes empty chunks safely and ends', async () => {
  const writes = []
  let writesOpened = true
  const response = {
    ended: false,
    write(chunk) { writes.push([...chunk]); const open = writesOpened; writesOpened = true; return open },
    once(event, callback) { if (event === 'drain') queueMicrotask(callback); return this },
    off() { return this },
    end() { this.ended = true },
  }
  writesOpened = false
  await pipeCapturedBody({ chunks: [new Uint8Array(), new Uint8Array([7])], oversized: false }, response)
  assert.deepEqual(writes, [[7]])
  assert.equal(response.ended, true)
})

test('closing the guest response also cancels a stalled upstream read', async () => {
  let cancelled = false
  let pulls = 0
  const stream = new ReadableStream({
    pull(controller) {
      pulls++
      if (pulls === 1) controller.enqueue(new Uint8Array([1, 2]))
    },
    cancel() { cancelled = true },
  })
  const response = new EventEmitter()
  response.write = () => true
  response.end = () => { response.ended = true }
  const captured = await captureBody(new Response(stream), 1)
  const piping = pipeCapturedBody(captured, response)
  await new Promise(resolve => setImmediate(resolve))
  response.emit('close')
  await piping
  assert.equal(cancelled, true)
  assert.equal(response.ended, undefined)
})

test('pipeCapturedBody cancels immediately when the guest already disconnected during capture', async () => {
  let cancelled = false
  let pulls = 0
  const stream = new ReadableStream({
    pull(controller) {
      pulls++
      if (pulls === 1) controller.enqueue(new Uint8Array([1, 2]))
    },
    cancel() { cancelled = true },
  })
  const response = new EventEmitter()
  response.destroyed = true
  response.write = () => false
  response.end = () => { response.ended = true }
  const captured = await captureBody(new Response(stream), 1)
  await pipeCapturedBody(captured, response)
  assert.equal(cancelled, true)
  assert.equal(response.ended, undefined)
})
