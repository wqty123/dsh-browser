import type { ServerResponse } from 'node:http'

export interface CapturedBody {
  chunks: Uint8Array[]
  oversized: boolean
  reader?: ReadableStreamDefaultReader<Uint8Array>
}

/** Read through the rewrite cap, keeping the live reader so an oversized body can still finish or stream. */
export async function captureBody(response: Response, maxBytes: number): Promise<CapturedBody> {
  const reader = response.body?.getReader()
  if (reader === undefined) return { chunks: [], oversized: false }
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return { chunks, oversized: false }
    size += value.byteLength
    chunks.push(value)
    if (size > maxBytes) return { chunks, oversized: true, reader }
  }
}

async function writeResponseChunk(response: ServerResponse, chunk: Uint8Array): Promise<boolean> {
  if (chunk.byteLength === 0 || response.write(chunk)) return true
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

/** Write a captured body without waiting forever when the guest disconnects; closure cancels the upstream remainder. */
export async function pipeCapturedBody(captured: CapturedBody, response: ServerResponse): Promise<void> {
  let open = !response.destroyed
  let notifyClose = (): void => {}
  const closed = new Promise<void>(resolve => { notifyClose = resolve })
  const onClose = (): void => { open = false; notifyClose() }
  response.once('close', onClose)
  try {
    for (const chunk of captured.chunks) {
      if (!(await writeResponseChunk(response, chunk))) { open = false; break }
    }
    captured.chunks.length = 0
    while (open && captured.reader !== undefined) {
      const { done, value } = await Promise.race([
        captured.reader.read(),
        closed.then(() => ({ done: true, value: undefined })),
      ])
      if (done || value === undefined) break
      if (!(await writeResponseChunk(response, value))) { open = false; break }
    }
  } finally {
    response.off('close', onClose)
  }
  if (open) response.end()
  else await captured.reader?.cancel().catch(() => {})
}

/** Finish a captured body when the complete decoded bytes are required for a policy-preserving transform. */
export async function bufferedCapturedBody(captured: CapturedBody): Promise<Buffer> {
  const chunks = captured.chunks.splice(0)
  while (captured.reader !== undefined) {
    const { done, value } = await captured.reader.read()
    if (done) break
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}
