import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { pipeCapturedBody } from '../lib/host/guest-body.js'

// Mimic the shape `compression` gives ServerResponse: drain subscriptions made
// through response.on/once are forwarded to the Gzip stream, while removeListener
// still acts on the response object. This is what used to strand once() wrappers.
class Gzip extends EventEmitter {}
class CompressionLikeResponse extends EventEmitter {
  constructor() {
    super()
    this.stream = new Gzip()
    this.writes = []
    this.ends = 0
    this.destroyed = false
  }

  on(type, listener) {
    return type === 'drain' ? this.stream.on(type, listener) : super.on(type, listener)
  }

  write(chunk) {
    this.writes.push(Buffer.from(chunk))
    queueMicrotask(() => this.stream.emit('drain'))
    return false
  }

  end() {
    this.ends += 1
  }
}

function collectGzipDrainWarnings(t) {
  const warnings = []
  const onWarning = warning => {
    if (warning.name === 'MaxListenersExceededWarning' && /drain listeners.*Gzip/u.test(warning.message)) warnings.push(warning)
  }
  process.on('warning', onWarning)
  t.after(() => process.off('warning', onWarning))
  return warnings
}

test('pipeCapturedBody keeps at most one drain waiter per backpressure cycle and warns for none of 14 chunks', async t => {
  const warnings = collectGzipDrainWarnings(t)
  const response = new CompressionLikeResponse()
  const chunks = Array.from({ length: 14 }, (_, i) => Buffer.from(`chunk-${i}-${'x'.repeat(128)}\n`))
  await pipeCapturedBody({ chunks: [...chunks], oversized: false }, response)
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(Buffer.concat(response.writes).compare(Buffer.concat(chunks)), 0, 'all chunks arrive intact and in order')
  assert.equal(response.ends, 1)
  assert.equal(response.stream.listenerCount('drain'), 0, 'the completed wait leaves no drain listener behind')
  assert.equal(response.listenerCount('close'), 0, 'the completed wait also removes its close listener')
  assert.deepEqual(warnings.map(w => w.message), [], 'no [Gzip] MaxListenersExceededWarning')
})

test('closing a stalled response settles the drain wait without leaving a listener', async () => {
  const response = new CompressionLikeResponse()
  const stopped = new Promise((resolve, reject) => {
    response.write = chunk => { response.writes.push(Buffer.from(chunk)); return false } // never drains
    void pipeCapturedBody({ chunks: [new Uint8Array([1, 2, 3])], oversized: false }, response).then(resolve, reject)
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(response.stream.listenerCount('drain'), 1)
  response.destroyed = true
  response.emit('close')
  await stopped
  assert.equal(response.stream.listenerCount('drain'), 0)
  assert.equal(response.listenerCount('close'), 0)
  assert.equal(response.ends, 0)
})

test('a reader error is rethrown after the last drain wait is cleaned up', async () => {
  const response = new CompressionLikeResponse()
  const failure = new Error('upstream read failed')
  let reads = 0
  let cancelled = false
  const reader = {
    async read() {
      if (reads++ === 0) return { done: false, value: new Uint8Array([9, 8, 7]) }
      throw failure
    },
    async cancel() { cancelled = true },
  }
  await assert.rejects(pipeCapturedBody({ chunks: [], oversized: true, reader }, response), error => error === failure)
  assert.equal(cancelled, true)
  assert.equal(response.ends, 0)
  assert.equal(response.stream.listenerCount('drain'), 0)
})
