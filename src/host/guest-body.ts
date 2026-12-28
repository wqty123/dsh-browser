import type { ServerResponse } from 'node:http'

export interface CapturedBody {
  chunks: Uint8Array[]
  oversized: boolean
  reader?: ReadableStreamDefaultReader<Uint8Array>
}

export interface BodyTransform {
  write(chunk: Uint8Array): Uint8Array
  end(): Uint8Array
}

/** Read through the rewrite cap, keeping the live reader so an oversized body can stream instead of being buffered. */
export async function captureBody(response: Response, maxBytes: number, guestResponse?: ServerResponse): Promise<CapturedBody> {
  const reader = response.body?.getReader()
  if (reader === undefined) return { chunks: [], oversized: false }
  let notifyClosed = (): void => {}
  const guestClosed = guestResponse === undefined ? undefined : new Promise<void>(resolve => { notifyClosed = resolve })
  const onClose = (): void => notifyClosed()
  if (guestResponse !== undefined) {
    if (guestResponse.destroyed) notifyClosed()
    else guestResponse.once('close', onClose)
  }
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const reading = reader.read()
      const result = guestClosed === undefined
        ? await reading
        : await Promise.race([reading, guestClosed.then(() => 'closed' as const)])
      if (result === 'closed') {
        await reader.cancel().catch(() => {})
        throw new Error('guest proxy: guest disconnected')
      }
      const { done, value } = result
      if (done) return { chunks, oversized: false }
      size += value.byteLength
      chunks.push(value)
      if (size > maxBytes) return { chunks, oversized: true, reader }
    }
  } finally {
    guestResponse?.off('close', onClose)
  }
}

/**
 * One pending drain wait for a response. Compression middleware forwards
 * `response.on('drain', ...)` to its Gzip/Brotli stream but does not forward
 * `response.off('drain', ...)`: a listener added per write can therefore
 * never be removed and exhausts the stream's ten-listener warning budget.
 * Share one wait per backpressure cycle instead, and detach it from the
 * emitter that actually owns it when drain or close settles the wait.
 */
const pendingDrains = new WeakMap<ServerResponse, Promise<boolean>>()

function waitForDrain(response: ServerResponse): Promise<boolean> {
  const existing = pendingDrains.get(response)
  if (existing !== undefined) return existing
  const waiting = new Promise<boolean>(resolve => {
    let drainEmitter: ServerResponse | undefined
    let settled = false
    const settle = (open: boolean): void => {
      if (settled) return
      settled = true
      pendingDrains.delete(response)
      response.off('close', onClose)
      drainEmitter?.off('drain', onDrain)
      resolve(open)
    }
    const onDrain = (): void => settle(true)
    const onClose = (): void => settle(false)
    response.once('close', onClose)
    // `on` can return a different emitter (the compression stream). Its
    // return value is the only handle that can remove the forwarded listener.
    // Plain test doubles may expose only the legacy `once` shape.
    const withOn = response as Partial<ServerResponse>
    if (typeof withOn.on === 'function') {
      drainEmitter = withOn.on('drain', onDrain) as ServerResponse
    } else {
      response.once('drain', onDrain)
    }
  })
  pendingDrains.set(response, waiting)
  return waiting
}

async function writeResponseChunk(response: ServerResponse, chunk: Uint8Array): Promise<boolean> {
  if (response.destroyed) return false
  if (chunk.byteLength === 0 || response.write(chunk)) return true
  if (response.destroyed) return false
  return await waitForDrain(response)
}

async function writeBodyChunk(response: ServerResponse, chunk: Uint8Array, transform?: BodyTransform): Promise<boolean> {
  const output = transform === undefined ? chunk : transform.write(chunk)
  return await writeResponseChunk(response, output)
}

/** Write a captured body without waiting forever when the guest disconnects; closure cancels the upstream remainder. */
export async function pipeCapturedBody(captured: CapturedBody, response: ServerResponse, transform?: BodyTransform): Promise<void> {
  let open = !response.destroyed
  const onClose = (): void => {
    open = false
    void captured.reader?.cancel().catch(() => {})
  }
  response.once('close', onClose)
  try {
    while (captured.chunks.length > 0) {
      const chunk = captured.chunks.shift()!
      if (!open || !(await writeBodyChunk(response, chunk, transform))) { open = false; break }
    }
    while (open && captured.reader !== undefined) {
      const { done, value } = await captured.reader.read()
      if (done || value === undefined) break
      if (!(await writeBodyChunk(response, value, transform))) { open = false; break }
    }
    if (open && transform !== undefined) {
      if (!(await writeResponseChunk(response, transform.end()))) open = false
    }
  } catch (error) {
    open = false
    await captured.reader?.cancel().catch(() => {})
    throw error
  } finally {
    response.off('close', onClose)
  }
  if (open) response.end()
  else await captured.reader?.cancel().catch(() => {})
}
