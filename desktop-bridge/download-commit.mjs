import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, link, mkdir, open, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/**
 * Commit one bounded web stream to a new local file while hashing the bytes as they arrive.
 *
 * The network hash is computed before the bytes reach the filesystem; the caller hashes the
 * committed file again and compares the two digests. That comparison is what turns the digest
 * from "whatever is on disk now" into evidence tying the artifact to the response stream.
 * The commit itself keeps the existing no-replacement rule: a unique temporary file, then an
 * atomic hard-link commit with an exclusive-copy fallback for filesystems without hard links.
 *
 * @param {string} savePath - admitted final path; admission and directory confinement happen in the caller.
 * @param {ReadableStream<Uint8Array> | null | undefined} stream - response body stream.
 * @param {{ maxBytes: number, signal?: AbortSignal }} options - byte cap and optional cancellation.
 * @returns {Promise<{ bytes: number, sha256: string }>} byte count and digest of the response stream.
 */
export async function commitWebStreamNoReplace(savePath, stream, options) {
  const maxBytes = options?.maxBytes
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('download commit requires a byte limit')
  const signal = options?.signal
  signal?.throwIfAborted()
  await mkdir(dirname(savePath), { recursive: true })
  const temporary = join(dirname(savePath), `.dsh-download-${randomBytes(16).toString('hex')}.part`)
  let file = await open(temporary, 'wx', 0o600)
  const reader = stream && typeof stream.getReader === 'function' ? stream.getReader() : undefined
  const hash = createHash('sha256')
  let bytes = 0
  try {
    if (reader !== undefined) {
      for (;;) {
        signal?.throwIfAborted()
        const chunk = await reader.read()
        if (chunk.done) break
        const value = chunk.value
        if (!(value instanceof Uint8Array)) throw new Error('download response stream returned a non-binary chunk')
        bytes += value.byteLength
        if (bytes > maxBytes) throw new Error(`download too large (limit ${maxBytes} bytes)`)
        hash.update(value)
        for (let offset = 0; offset < value.byteLength;) {
          const written = await file.write(value, offset, value.byteLength - offset)
          if (written.bytesWritten === 0) throw new Error('download file write made no progress')
          offset += written.bytesWritten
        }
      }
    }
    signal?.throwIfAborted()
    await file.close()
    file = undefined
    try {
      await link(temporary, savePath)
    } catch (error) {
      if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV', 'ENOSYS'].includes(error?.code)) throw error
      await copyFile(temporary, savePath, constants.COPYFILE_EXCL)
    }
    return { bytes, sha256: hash.digest('hex') }
  } finally {
    await file?.close().catch(() => {})
    await reader?.cancel().catch(() => {})
    await unlink(temporary).catch(() => {})
  }
}
