import { getDocumentProxy, getMeta } from 'unpdf'

const MAX_EXTRACTED_PAGES = 100

export interface PdfTextExtraction {
  readonly text: string
  readonly pageCount: number
  readonly extractedPages: number
  readonly scannedPdf: boolean
  readonly encrypted: boolean
  readonly parseFailed: boolean
  readonly title?: string
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return
  throw signal.reason instanceof Error ? signal.reason : new DOMException('PDF text extraction aborted', 'AbortError')
}

function encryptedPdfError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'PasswordException' || /password/i.test(error.message)
}

/**
 * Extract embedded PDF text with PDF.js' serverless pure-JavaScript build.
 * The input is copied because PDF.js takes ownership of transferred bytes.
 */
export async function extractPdfText(bytes: Uint8Array, options: { maxChars: number; signal?: AbortSignal }): Promise<PdfTextExtraction> {
  throwIfAborted(options.signal)
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | undefined
  let pageCount = 0
  let extractedPages = 0
  let embeddedTextLength = 0
  let parseFailed = false
  let encrypted = false
  let title: string | undefined
  const pages: string[] = []
  const pageTextLimit = Math.max(1, options.maxChars * 2)
  try {
    pdf = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0 })
    pageCount = pdf.numPages
    const meta = await getMeta(pdf).catch(() => undefined)
    const metaTitle = meta?.info?.Title
    if (typeof metaTitle === 'string' && metaTitle.trim() !== '') title = metaTitle.trim()
    const lastPage = Math.min(pageCount, MAX_EXTRACTED_PAGES)
    let outputLength = 0
    for (let pageNumber = 1; pageNumber <= lastPage; pageNumber += 1) {
      throwIfAborted(options.signal)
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
      embeddedTextLength += pageText.replace(/\s/g, '').length
      extractedPages = pageNumber
      const renderedPage = `[Page ${pageNumber}/${pageCount}]${pageText === '' ? '' : `\n${pageText}`}`
      pages.push(renderedPage)
      outputLength += renderedPage.length
      if (outputLength > pageTextLimit) break
    }
  } catch (error) {
    if (options.signal?.aborted === true) throwIfAborted(options.signal)
    if (encryptedPdfError(error)) encrypted = true
    else parseFailed = true
  } finally {
    if (pdf !== undefined) await pdf.loadingTask.destroy().catch(() => undefined)
  }
  const text = pages.join('\n\n')
  const scannedPdf = !encrypted && !parseFailed && pageCount > 0 && (
    embeddedTextLength < 30 || embeddedTextLength / Math.max(1, extractedPages) < 10
  )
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
