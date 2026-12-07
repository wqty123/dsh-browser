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

async function writeResponseChunk(response: ServerResponse, chunk: Uint8Array): Promise<boolean> {
  if (response.destroyed) return false
  if (chunk.byteLength === 0 || response.write(chunk)) return true
  if (response.destroyed) return false
  return await new Promise(resolve => {
    const done = (open: boolean): void => {
      response.off('drain', openDrain).off('close', closed)
      resolve(open)
    }
    const openDrain = (): void => done(true)
    const closed = (): void => done(false)
    response.once('drain', openDrain).once('close', closed)
  })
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
