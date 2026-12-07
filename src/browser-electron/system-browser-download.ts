import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'

import type { BrowserDownloadNetworkEvidence } from '../browser/types.ts'
import type { CommandOptions, ElectronViewHandle } from './provider.ts'
import { mainDocument } from './document-readiness.ts'
import { writeFileNoReplace } from './file-write.ts'
import {
  DOWNLOAD_JOB_CHUNK_BYTES,
  MAX_DOWNLOAD_BYTES,
  pageDownloadChunkBytes,
  pageDownloadChunkExpression,
  pageDownloadDiscardExpression,
  pageDownloadResponseFacts,
  pageDownloadServiceWorkerControlled,
  pageDownloadSize,
  pageDownloadStartExpression,
  pageDownloadStatusExpression,
  pageDownloadValue,
  type PageDownloadStatus,
} from './page-download.ts'

/**
 * Download through the system browser's network stack in a fresh isolated JavaScript world.
 * Main-world page JavaScript can replace fetch, Blob, streams and even Map, so it is not a
 * provenance boundary. An isolated world has separate intrinsics while still using the browser's
 * network stack, origin rules and cookie jar. Downloads never fall back to the main world:
 * weaker evidence would be presented as the same guarantee.
 */
export async function downloadSystemBrowserPage(
  handle: Pick<ElectronViewHandle, 'sendCommand'>,
  url: string,
  savePath: string,
  options?: CommandOptions,
): Promise<BrowserDownloadNetworkEvidence | void> {
  const jobId = randomUUID()
  const tree = await handle.sendCommand('Page.getFrameTree', undefined, options)
  const frame = mainDocument(tree)
  const world = await handle.sendCommand('Page.createIsolatedWorld', {
    frameId: frame.id,
    // Chromium keys an isolated world by frame and worldName. Keeping the name stable lets a
    // reused tab reuse one execution context across downloads; unique names would retain one
    // context per file for the document's lifetime. Jobs still have unique ids inside that world.
    worldName: 'dsh-browser-download',
  }, options) as { executionContextId?: unknown }
  if (!Number.isSafeInteger(world.executionContextId) || Number(world.executionContextId) <= 0) {
    throw new Error('download failed: the browser did not acknowledge an isolated download context')
  }
  const contextId = Number(world.executionContextId)
  // The source page must already exist for every subsequent read. Passing initialize:false
  // keeps a user-closed tab closed instead of letting the transport recreate it as a blank tab.
  const attached = { ...options, initialize: false }
  let ready: PageDownloadStatus | undefined
  try {
    const started = await handle.sendCommand('Runtime.evaluate', {
      expression: pageDownloadStartExpression(url, jobId),
      contextId,
      returnByValue: true,
    }, options)
    const id = pageDownloadValue<string>(started)
    if (id !== jobId) throw new Error('download failed: the browser acknowledged the wrong download job')
    let size = 0
    for (;;) {
      options?.signal?.throwIfAborted()
      if (options?.deadline !== undefined && Date.now() >= options.deadline) throw new Error('dsh-builtin-browser: download timed out')
      const polled = await handle.sendCommand('Runtime.evaluate', {
        expression: pageDownloadStatusExpression(id),
        contextId,
        returnByValue: true,
      }, attached)
      const status = pageDownloadValue<PageDownloadStatus>(polled)
      if (status.status === 'ready') {
        size = pageDownloadSize(status, MAX_DOWNLOAD_BYTES)
        ready = status
        break
      }
      if (status.status === 'error') throw new Error(`download failed: ${status.error || 'page download failed'}`)
      if (status.status === 'missing') throw new Error('download failed: page download job disappeared (the page may have navigated)')
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    const chunks: Buffer[] = []
    const networkHash = createHash('sha256')
    for (let offset = 0; offset < size; offset += DOWNLOAD_JOB_CHUNK_BYTES) {
      options?.signal?.throwIfAborted()
      const expected = Math.min(DOWNLOAD_JOB_CHUNK_BYTES, size - offset)
      const chunk = await handle.sendCommand('Runtime.evaluate', {
        expression: pageDownloadChunkExpression(id, offset),
        contextId,
        awaitPromise: true,
        returnByValue: true,
      }, attached)
      const bytes = pageDownloadChunkBytes(chunk, expected)
      networkHash.update(bytes)
      chunks.push(bytes)
    }
    options?.signal?.throwIfAborted()
    if (options?.deadline !== undefined && Date.now() >= options.deadline) throw new Error('dsh-builtin-browser: download timed out')
    writeFileNoReplace(savePath, Buffer.concat(chunks, size))
    if (ready === undefined) throw new Error('download failed: page download did not complete')
    // A service worker can synthesize the response without any server bytes. The download itself
    // is still correct browser behavior, but those bytes must not be stamped as network provenance.
    if (pageDownloadServiceWorkerControlled(ready)) return undefined
    return {
      mechanism: 'isolated-browser-context',
      ...pageDownloadResponseFacts(ready),
      bytes: size,
      sha256: networkHash.digest('hex'),
    }
  } finally {
    void handle.sendCommand('Runtime.evaluate', {
      expression: pageDownloadDiscardExpression(jobId),
      contextId,
      returnByValue: true,
    }, { ...options, initialize: false }).catch(() => {})
  }
}
