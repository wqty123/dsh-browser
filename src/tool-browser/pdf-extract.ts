import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { getDocumentProxy, getMeta } from 'unpdf'

const MAX_EXTRACTED_PAGES = 100
const PDF_EXTRACTION_TIMEOUT_MS = 5_000
const PDF_WORKER_MAX_OLD_GENERATION_MB = 256
const PDF_WORKER_MAX_YOUNG_GENERATION_MB = 32

export interface PdfTextExtraction {
  readonly text: string
  readonly pageCount: number
  readonly extractedPages: number
  readonly scannedPdf: boolean
  readonly encrypted: boolean
  readonly parseFailed: boolean
  readonly title?: string
}

interface PdfExtractionRequest {
  readonly bytes: Uint8Array
  readonly maxChars: number
}

interface PdfExtractionResponse {
  readonly result: PdfTextExtraction
}

function failedPdfExtraction(): PdfTextExtraction {
  return {
    text: '',
    pageCount: 0,
    extractedPages: 0,
    scannedPdf: false,
    encrypted: false,
    parseFailed: true,
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return
  throw signal.reason instanceof Error ? signal.reason : new DOMException('PDF text extraction aborted', 'AbortError')
}

function encryptedPdfError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'PasswordException' || /password/i.test(error.message)
}

function paginationOnlyText(pageText: string, pageNumber: number, pageCount: number): boolean {
  const compact = pageText.replace(/\s+/g, '').toLowerCase()
  return compact === String(pageNumber)
    || compact === `page${pageNumber}`
    || compact === `${pageNumber}/${pageCount}`
    || compact === `page${pageNumber}of${pageCount}`
}

async function extractPdfTextInWorker(bytes: Uint8Array, options: { maxChars: number }): Promise<PdfTextExtraction> {
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | undefined
  let pageCount = 0
  let extractedPages = 0
  let meaningfulEmbeddedTextLength = 0
  let parseFailed = false
  let encrypted = false
  let title: string | undefined
  const pages: string[] = []
  const pageTextLimit = Math.max(1, options.maxChars * 2)
  try {
    pdf = await getDocumentProxy(bytes, { verbosity: 0 })
    pageCount = pdf.numPages
    const meta = await getMeta(pdf).catch(() => undefined)
    const metaTitle = meta?.info?.Title
    if (typeof metaTitle === 'string' && metaTitle.trim() !== '') title = metaTitle.trim()
    const lastPage = Math.min(pageCount, MAX_EXTRACTED_PAGES)
    let outputLength = 0
    for (let pageNumber = 1; pageNumber <= lastPage; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber)
      const content = await page.getTextContent()
      const textParts: string[] = []
      for (const item of content.items) {
        if (!('str' in item) || typeof item.str !== 'string') continue
        textParts.push(`${item.str}${'hasEOL' in item && item.hasEOL ? '\n' : ''}`)
      }
      const pageText = textParts.join('')
        .replace(/[ \t]+\n/g, '\n')
        .trim()
      const compactPageText = pageText.replace(/\s/g, '')
      if (!paginationOnlyText(pageText, pageNumber, pageCount)) meaningfulEmbeddedTextLength += compactPageText.length
      extractedPages = pageNumber
      const renderedPage = `[Page ${pageNumber}/${pageCount}]${pageText === '' ? '' : `\n${pageText}`}`
      pages.push(renderedPage)
      outputLength += renderedPage.length
      if (outputLength > pageTextLimit) break
    }
  } catch (error) {
    if (encryptedPdfError(error)) encrypted = true
    else parseFailed = true
  } finally {
    if (pdf !== undefined) await pdf.loadingTask.destroy().catch(() => undefined)
  }
  const text = pages.join('\n\n')
  const scannedPdf = !encrypted && !parseFailed && pageCount > 0 && meaningfulEmbeddedTextLength === 0
  return {
    text: scannedPdf || encrypted || parseFailed ? '' : text,
    pageCount,
    extractedPages,
    scannedPdf,
    encrypted,
    parseFailed,
    ...title !== undefined ? { title } : {},
  }
}

/**
 * Extract embedded PDF text in an isolated worker so hostile or malformed input
 * cannot block the host event loop or exhaust the host process heap.
 */
export async function extractPdfText(bytes: Uint8Array, options: { maxChars: number; signal?: AbortSignal }): Promise<PdfTextExtraction> {
  throwIfAborted(options.signal)
  const worker = new Worker(new URL(import.meta.url), {
    execArgv: [],
    workerData: {
      bytes: new Uint8Array(bytes),
      maxChars: options.maxChars,
    } satisfies PdfExtractionRequest,
    resourceLimits: {
      maxOldGenerationSizeMb: PDF_WORKER_MAX_OLD_GENERATION_MB,
      maxYoungGenerationSizeMb: PDF_WORKER_MAX_YOUNG_GENERATION_MB,
    },
  })
  const terminate = (): void => { void worker.terminate() }
  const timeout = setTimeout(terminate, PDF_EXTRACTION_TIMEOUT_MS)
  options.signal?.addEventListener('abort', terminate, { once: true })
  try {
    const response = await new Promise<PdfExtractionResponse>((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', code => reject(new Error(`PDF extraction worker exited with code ${code}`)))
    })
    throwIfAborted(options.signal)
    return response.result
  } catch {
    throwIfAborted(options.signal)
    return failedPdfExtraction()
  } finally {
    clearTimeout(timeout)
    options.signal?.removeEventListener('abort', terminate)
    await worker.terminate().catch(() => 0)
  }
}

if (!isMainThread && parentPort !== null) {
  const port = parentPort
  const request = workerData as PdfExtractionRequest
  void extractPdfTextInWorker(request.bytes, { maxChars: request.maxChars }).then(
    result => { port.postMessage({ result } satisfies PdfExtractionResponse) },
    () => { port.postMessage({ result: failedPdfExtraction() } satisfies PdfExtractionResponse) },
  )
}
