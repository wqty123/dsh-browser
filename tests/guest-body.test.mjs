import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { once } from 'node:events'
import { captureBody, pipeCapturedBody } from '../src/host/guest-body.ts'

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
