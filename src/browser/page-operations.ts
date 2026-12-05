/**
 * Typed readers over the carrier's fixed `pageOperation` port.
 *
 * The carrier port deliberately carries data plus an untyped result; these functions are the single
 * place that names each fixed operation, encodes its request, and validates/decodes its result.
 * Tool modules consume this typed seam instead of casting raw operation values themselves.
 * @module dsh-browser/browser/page-operations
 */

import type { PageEpoch } from './invocation.ts'
import type { BrowserContentRequest, BrowserContentResult, BrowserExecuteResult, BrowserGetValueRequest, BrowserGetValueResult, BrowserPageOperationRequest, BrowserScrapeRequest, BrowserScrapeResult, BrowserSessionId, BrowserSnapshotRequest, BrowserSnapshotResult, BrowserSetValueRequest, BrowserSetValueResult, BrowserClickRequest, BrowserElementTarget, BrowserClickSequenceRequest, BrowserClickSequenceResult, BrowserTypeRequest, BrowserTypeResult, BrowserScrollRequest, BrowserKeyRequest, BrowserNavigateRequest, BrowserCheckRequest, BrowserSelectRequest, BrowserSelectResult, BrowserClearRequest, BrowserFillRequest, BrowserFillResult, BrowserA11yRequest, BrowserA11yResult, BrowserWaitRequest, BrowserWaitResult, BrowserChallenge } from './types.ts'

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



/** Read the void result of a fixed operation that completes by effect rather than value. */
function operationVoid(result: BrowserExecuteResult, operation: string): void {
  const value = operationValue(result, operation)
  if (value !== undefined && value !== null) throw new Error(`browser: fixed page operation ${operation} returned an invalid result`)
}


/** Navigate through the fixed traversal operation. */
export async function navigatePage(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  request: BrowserNavigateRequest,
  signal?: AbortSignal,
): Promise<void> {
  operationVoid(await browser.pageOperation(session, { operation: 'navigate', ...request }, signal), 'navigate')
}

/** Reload through the fixed traversal operation. */
export async function reloadPage(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  signal?: AbortSignal,
): Promise<void> {
  operationVoid(await browser.pageOperation(session, { operation: 'reload' }, signal), 'reload')
}

/** Go back through the fixed traversal operation. */
export async function backPage(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  signal?: AbortSignal,
): Promise<void> {
  operationVoid(await browser.pageOperation(session, { operation: 'back' }, signal), 'back')
}

/** Go forward through the fixed traversal operation. */
export async function forwardPage(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  signal?: AbortSignal,
): Promise<void> {
  operationVoid(await browser.pageOperation(session, { operation: 'forward' }, signal), 'forward')
}

/** Click through the fixed input operation. */
export async function clickPage(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  request: BrowserClickRequest | { readonly target: BrowserElementTarget },
  signal?: AbortSignal,
): Promise<void> {
  operationVoid(await browser.pageOperation(session, { operation: 'click', ...request }, signal), 'click')
}

/** Click a coordinate sequence through the fixed input operation. */
export async function clickPageSequence(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  request: BrowserClickSequenceRequest,
  signal?: AbortSignal,
): Promise<BrowserClickSequenceResult> {
  const value = operationValue(await browser.pageOperation(session, { operation: 'clickSequence', ...request }, signal), 'clickSequence')
  const candidate = value as Partial<BrowserClickSequenceResult> | null
  if (candidate === null || typeof candidate !== 'object' || typeof candidate.clicked !== 'number') {
    throw new Error('browser: fixed page operation clickSequence returned an invalid result')
  }
  return candidate as BrowserClickSequenceResult
}

/** Type text through the fixed input operation. */
export async function typePageText(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  request: BrowserTypeRequest,
  signal?: AbortSignal,
): Promise<BrowserTypeResult> {
  const value = operationValue(await browser.pageOperation(session, { operation: 'type', ...request }, signal), 'type')
  if (value === undefined || value === null) return {}
  const candidate = value as Partial<BrowserTypeResult> | null
  if (candidate === null || typeof candidate !== 'object' || (candidate.sensitive !== undefined && typeof candidate.sensitive !== 'boolean') || (candidate.readbackVerified !== undefined && typeof candidate.readbackVerified !== 'boolean')) {
    throw new Error('browser: fixed page operation type returned an invalid result')
  }
  return candidate as BrowserTypeResult
}

/** Scroll through the fixed input operation. */
export async function scrollPage(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  request: BrowserScrollRequest,
  signal?: AbortSignal,
): Promise<void> {
  operationVoid(await browser.pageOperation(session, { operation: 'scroll', ...request }, signal), 'scroll')
}

/** Press one named key through the fixed input operation. */
export async function pressPageKey(
  browser: PageOperationRunner,
  session: BrowserSessionId,
  request: BrowserKeyRequest,
  signal?: AbortSignal,
): Promise<void> {
  operationVoid(await browser.pageOperation(session, { operation: 'key', ...request }, signal), 'key')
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
  request: BrowserSnapshotRequest = {},
  signal?: AbortSignal,
): Promise<BrowserSnapshotResult> {
  const value = operationValue(await browser.pageOperation(session, { operation: 'snapshot', ...request }, signal), 'snapshot')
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
