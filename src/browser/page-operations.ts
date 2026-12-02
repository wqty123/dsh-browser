/**
 * Typed readers over the carrier's fixed `pageOperation` port.
 *
 * The carrier port deliberately carries data plus an untyped result; these functions are the single
 * place that names each fixed operation, encodes its request, and validates/decodes its result.
 * Tool modules consume this typed seam instead of casting raw operation values themselves.
 * @module dsh-browser/browser/page-operations
 */

import type { BrowserContentRequest, BrowserContentResult, BrowserExecuteResult, BrowserGetValueRequest, BrowserGetValueResult, BrowserPageOperationRequest, BrowserScrapeRequest, BrowserScrapeResult, BrowserSessionId } from './types.ts'

/** The narrow runtime surface needed by typed fixed operations. */
export interface PageOperationRunner {
  pageOperation(session: BrowserSessionId, request: BrowserPageOperationRequest, signal?: AbortSignal): Promise<BrowserExecuteResult>
}

function operationValue(result: BrowserExecuteResult, operation: string): unknown {
  if (!result.ok) throw new Error(`browser: fixed page operation ${operation} failed: ${result.exception}`)
  return result.value
}

/** Extract repeated DOM items through the fixed scrape operation. */
export async function scrapePage(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  request: BrowserScrapeRequest,
  signal?: AbortSignal,
): Promise<BrowserScrapeResult> {
  const value = operationValue(await browser.pageOperation(session, { operation: 'scrape', ...request }, signal), 'scrape')
  const candidate = value as Partial<BrowserScrapeResult> | null
  if (candidate === null || typeof candidate !== 'object'
    || typeof candidate.count !== 'number' || !Array.isArray(candidate.items)) {
    throw new Error('browser: fixed page operation scrape returned an invalid result')
  }
  return candidate as BrowserScrapeResult
}

/** Fetch a page content projection through the fixed content operation. */
export async function contentPage(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  request: BrowserContentRequest,
  signal?: AbortSignal,
): Promise<BrowserContentResult> {
  const value = operationValue(await browser.pageOperation(session, { operation: 'content', ...request }, signal), 'content')
  const candidate = value as Partial<BrowserContentResult> | null
  if (candidate === null || typeof candidate !== 'object'
    || typeof candidate.content !== 'string' || typeof candidate.truncated !== 'boolean') {
    throw new Error('browser: fixed page operation content returned an invalid result')
  }
  return candidate as BrowserContentResult
}

/** Read one element value through the fixed getValue operation. */
export async function readPageValue(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  request: BrowserGetValueRequest,
  signal?: AbortSignal,
): Promise<BrowserGetValueResult> {
  const value = operationValue(await browser.pageOperation(session, { operation: 'getValue', ...request }, signal), 'getValue')
  const candidate = value as Partial<BrowserGetValueResult> | null
  if (candidate === null || typeof candidate !== 'object' || !('value' in candidate)) {
    throw new Error('browser: fixed page operation getValue returned an invalid result')
  }
  return candidate as BrowserGetValueResult
}
