/**
 * Typed readers over the carrier's fixed `pageOperation` port.
 *
 * The carrier port deliberately carries data plus an untyped result; these functions are the single
 * place that names each fixed operation, encodes its request, and validates/decodes its result.
 * Tool modules consume this typed seam instead of casting raw operation values themselves.
 * @module dsh-browser/browser/page-operations
 */

import type { PageEpoch } from './invocation.ts'
import type { BrowserContentRequest, BrowserContentResult, BrowserExecuteResult, BrowserGetValueRequest, BrowserGetValueResult, BrowserPageOperationRequest, BrowserScrapeRequest, BrowserScrapeResult, BrowserSessionId, BrowserSnapshotResult, BrowserSetValueRequest, BrowserSetValueResult, BrowserCheckRequest, BrowserSelectRequest, BrowserSelectResult, BrowserClearRequest, BrowserFillRequest, BrowserFillResult, BrowserA11yRequest, BrowserA11yResult, BrowserWaitRequest, BrowserWaitResult, BrowserChallenge } from './types.ts'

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


/** Set one element value through the fixed form operation. */
export async function setPageValue(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  request: BrowserSetValueRequest,
  signal?: AbortSignal,
): Promise<BrowserSetValueResult> {
  const value = operationValue(await browser.pageOperation(session, { operation: 'setValue', ...request }, signal), 'setValue')
  const candidate = value as Partial<BrowserSetValueResult> | null
  if (candidate === null || typeof candidate !== 'object' || typeof candidate.method !== 'string' || typeof candidate.value !== 'string') {
    throw new Error('browser: fixed page operation setValue returned an invalid result')
  }
  return candidate as BrowserSetValueResult
}

/** Check or uncheck one control through the fixed form operation. */
export async function checkPageControl(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  request: BrowserCheckRequest,
  signal?: AbortSignal,
): Promise<{ readonly checked: boolean }> {
  const value = operationValue(await browser.pageOperation(session, { operation: 'check', ...request }, signal), 'check')
  const candidate = value as Partial<{ readonly checked: boolean }> | null
  if (candidate === null || typeof candidate !== 'object' || typeof candidate.checked !== 'boolean') {
    throw new Error('browser: fixed page operation check returned an invalid result')
  }
  return candidate as { readonly checked: boolean }
}

/** Select one option through the fixed form operation. */
export async function selectPageOption(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  request: BrowserSelectRequest,
  signal?: AbortSignal,
): Promise<BrowserSelectResult> {
  const value = operationValue(await browser.pageOperation(session, { operation: 'selectOption', ...request }, signal), 'selectOption')
  const candidate = value as Partial<BrowserSelectResult> | null
  if (candidate === null || typeof candidate !== 'object' || typeof candidate.value !== 'string' || typeof candidate.text !== 'string') {
    throw new Error('browser: fixed page operation selectOption returned an invalid result')
  }
  return candidate as BrowserSelectResult
}

/** Clear one field through the fixed form operation. */
export async function clearPageField(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  request: BrowserClearRequest,
  signal?: AbortSignal,
): Promise<{ readonly cleared: boolean }> {
  const value = operationValue(await browser.pageOperation(session, { operation: 'clearField', ...request }, signal), 'clearField')
  const candidate = value as Partial<{ readonly cleared: boolean }> | null
  if (candidate === null || typeof candidate !== 'object' || typeof candidate.cleared !== 'boolean') {
    throw new Error('browser: fixed page operation clearField returned an invalid result')
  }
  return candidate as { readonly cleared: boolean }
}

/** Fill a form batch through the fixed form operation. */
export async function fillPageForm(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  request: BrowserFillRequest,
  signal?: AbortSignal,
): Promise<BrowserFillResult> {
  const value = operationValue(await browser.pageOperation(session, { operation: 'fillForm', ...request }, signal), 'fillForm')
  const candidate = value as Partial<BrowserFillResult> | null
  if (candidate === null || typeof candidate !== 'object' || !Array.isArray(candidate.fields) || typeof candidate.submitted !== 'boolean') {
    throw new Error('browser: fixed page operation fillForm returned an invalid result')
  }
  return candidate as BrowserFillResult
}

/** Produce an AI-friendly page inventory through the fixed snapshot operation. */
export async function snapshotPage(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  signal?: AbortSignal,
): Promise<BrowserSnapshotResult> {
  const value = operationValue(await browser.pageOperation(session, { operation: 'snapshot' }, signal), 'snapshot')
  const candidate = value as Partial<BrowserSnapshotResult> | null
  if (candidate === null || typeof candidate !== 'object'
    || typeof candidate.url !== 'string' || !Array.isArray(candidate.elements) || typeof candidate.truncated !== 'boolean') {
    throw new Error('browser: fixed page operation snapshot returned an invalid result')
  }
  return candidate as BrowserSnapshotResult
}

/** Read the accessibility projection through the fixed a11y operation. */
export async function a11yPage(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  request: BrowserA11yRequest,
  signal?: AbortSignal,
): Promise<BrowserA11yResult> {
  const value = operationValue(await browser.pageOperation(session, { operation: 'a11y', ...request }, signal), 'a11y')
  const candidate = value as Partial<BrowserA11yResult> | null
  if (candidate === null || typeof candidate !== 'object'
    || typeof candidate.count !== 'number' || !Array.isArray(candidate.nodes) || typeof candidate.truncated !== 'boolean') {
    throw new Error('browser: fixed page operation a11y returned an invalid result')
  }
  return candidate as BrowserA11yResult
}

/** Wait for page readiness through the fixed waitFor operation. */
export async function waitForPage(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  request: BrowserWaitRequest,
  signal?: AbortSignal,
): Promise<BrowserWaitResult> {
  const value = operationValue(await browser.pageOperation(session, { operation: 'waitFor', ...request }, signal), 'waitFor')
  const candidate = value as Partial<BrowserWaitResult> | null
  if (candidate === null || typeof candidate !== 'object'
    || typeof candidate.ready !== 'boolean' || typeof candidate.reason !== 'string') {
    throw new Error('browser: fixed page operation waitFor returned an invalid result')
  }
  return candidate as BrowserWaitResult
}

/** Detect a human-verification challenge through the fixed challenge operation. */
export async function detectPageChallenge(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  signal?: AbortSignal,
): Promise<BrowserChallenge> {
  const value = operationValue(await browser.pageOperation(session, { operation: 'detectChallenge' }, signal), 'detectChallenge')
  const candidate = value as Partial<BrowserChallenge> | null
  if (candidate === null || typeof candidate !== 'object' || typeof candidate.blocked !== 'boolean') {
    throw new Error('browser: fixed page operation detectChallenge returned an invalid result')
  }
  return candidate as BrowserChallenge
}

/** Read the active document epoch through the fixed pageEpoch operation. */
export async function readPageEpoch(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  signal?: AbortSignal,
): Promise<PageEpoch | undefined> {
  const value = operationValue(await browser.pageOperation(session, { operation: 'pageEpoch' }, signal), 'pageEpoch')
  if (value === undefined) return undefined
  const candidate = value as Partial<PageEpoch> | null
  if (candidate === null || typeof candidate !== 'object'
    || typeof candidate.frameId !== 'string' || typeof candidate.loaderId !== 'string' || typeof candidate.url !== 'string') {
    throw new Error('browser: fixed page operation pageEpoch returned an invalid result')
  }
  return candidate as PageEpoch
}
