/**
 * Bounded, redacted cross-navigation network history collected from CDP events.
 * Bodies and headers are deliberately not retained; the ring keeps only compact metadata.
 * @module dsh-browser/browser-electron/cdp-network-buffer
 */

export interface CdpNetworkHistoryEntry {
  readonly requestId: string
  readonly navigationSeq: number
  readonly timestamp: number
  readonly method: string
  readonly url: string
  readonly resourceType: string
  status?: number
  mimeType?: string
  durationMs?: number
  encodedDataLength?: number
  failed?: boolean
  errorText?: string
  blockedReason?: string
}

interface MutableNetworkHistoryEntry {
  requestId: string
  navigationSeq: number
  timestamp: number
  method: string
  url: string
  resourceType: string
  status?: number
  mimeType?: string
  durationMs?: number
  encodedDataLength?: number
  failed?: boolean
  errorText?: string
  blockedReason?: string
  startedAt?: number
}

interface ViewNetworkState {
  readonly entries: MutableNetworkHistoryEntry[]
  readonly byRequestId: Map<string, MutableNetworkHistoryEntry>
  navigationSeq: number
  documentLoaderId?: string
}

export const CDP_NETWORK_EVENTS: ReadonlySet<string> = new Set([
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.loadingFinished',
  'Network.loadingFailed',
])

const URL_MAX_CHARS = 1200
const TEXT_MAX_CHARS = 300

function boundedText(value: unknown, max = TEXT_MAX_CHARS): string {
  const text = typeof value === 'string' ? value : ''
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * Redact every query value by default. Keys stay visible for diagnosis, but values are
 * credentials often enough (tokens, signed URLs, auth codes) that none of them belong in history.
 */
export function redactNetworkUrl(raw: unknown): string {
  const input = boundedText(raw, URL_MAX_CHARS * 2)
  if (input === '') return ''
  if (/^data:/iu.test(input)) {
    const comma = input.indexOf(',')
    if (comma < 0) return 'data:,[redacted]'
    return boundedText(`data:${input.slice(5, comma)},[redacted]`, URL_MAX_CHARS)
  }
  try {
    const url = new URL(input)
    url.username = ''
    url.password = ''
    url.hash = ''
    for (const key of [...url.searchParams.keys()]) url.searchParams.set(key, '[redacted]')
    return boundedText(url.toString(), URL_MAX_CHARS)
  } catch {
    const hashless = input.split('#', 1)[0]
    const query = hashless.indexOf('?')
    return boundedText(query >= 0 ? `${hashless.slice(0, query)}?[redacted]` : hashless, URL_MAX_CHARS)
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

function millisBetween(startedAt: number | undefined, timestamp: unknown): number | undefined {
  if (startedAt === undefined || typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return undefined
  return Math.max(0, Math.round((timestamp - startedAt) * 1000))
}

/** One bounded ring-buffer store, keyed by the provider's stable view id. */
export class CdpNetworkBuffer {
  private readonly states = new Map<string, ViewNetworkState>()
  private readonly maxEntries: number

  constructor(maxEntries = 200) {
    this.maxEntries = maxEntries
  }

  /** Consume one CDP event for one view. Unknown methods and malformed events are ignored. */
  handleEvent(viewId: string, method: string, params: unknown): void {
    if (!CDP_NETWORK_EVENTS.has(method)) return
    const state = this.stateFor(viewId)
    const event = asRecord(params)
    const requestId = boundedText(event.requestId, 200)
    if (requestId === '') return

    if (method === 'Network.requestWillBeSent') {
      const request = asRecord(event.request)
      const resourceType = boundedText(event.type, 80)
      const loaderId = boundedText(event.loaderId, 200)
      if (resourceType === 'Document' && (event.redirectResponse === undefined || event.redirectResponse === null) && loaderId !== '' && loaderId !== state.documentLoaderId) {
        state.documentLoaderId = loaderId
        state.navigationSeq += 1
      }
      const existing = state.byRequestId.get(requestId)
      const redirecting = event.redirectResponse !== undefined && event.redirectResponse !== null
      const timestamp = typeof event.wallTime === 'number' && Number.isFinite(event.wallTime)
        ? Math.round(event.wallTime * 1000)
        : Date.now()
      const row = existing ?? {
        requestId,
        navigationSeq: state.navigationSeq,
        timestamp,
        method: boundedText(request.method, 30) || 'GET',
        url: redactNetworkUrl(request.url),
        resourceType,
        startedAt: typeof event.timestamp === 'number' ? event.timestamp : undefined,
      }
      row.method = boundedText(request.method, 30) || row.method
      row.url = redactNetworkUrl(request.url)
      if (existing !== undefined && redirecting) {
        delete row.status
        delete row.mimeType
        delete row.durationMs
        delete row.encodedDataLength
      }
      if (resourceType !== '') row.resourceType = resourceType
      if (typeof event.timestamp === 'number') row.startedAt = event.timestamp
      if (existing === undefined) {
        state.entries.push(row)
        state.byRequestId.set(requestId, row)
        this.evict(state)
      }
      return
    }

    const row = state.byRequestId.get(requestId)
    if (row === undefined) return
    if (method === 'Network.responseReceived') {
      const response = asRecord(event.response)
      if (typeof response.status === 'number') row.status = response.status
      const resourceType = boundedText(event.type, 80)
      if (resourceType !== '') row.resourceType = resourceType
      const mimeType = boundedText(response.mimeType, 120)
      if (mimeType !== '') row.mimeType = mimeType
      row.durationMs = millisBetween(row.startedAt, event.timestamp) ?? row.durationMs
      return
    }
    if (method === 'Network.loadingFinished') {
      row.durationMs = millisBetween(row.startedAt, event.timestamp) ?? row.durationMs
      if (typeof event.encodedDataLength === 'number' && Number.isFinite(event.encodedDataLength)) {
        row.encodedDataLength = Math.max(0, Math.round(event.encodedDataLength))
      }
      return
    }
    if (method === 'Network.loadingFailed') {
      row.failed = true
      row.durationMs = millisBetween(row.startedAt, event.timestamp) ?? row.durationMs
      const failedResourceType = boundedText(event.type, 80)
      if (failedResourceType !== '') row.resourceType = failedResourceType
      const errorText = boundedText(event.errorText)
      if (errorText !== '') row.errorText = errorText
      const blockedReason = boundedText(event.blockedReason, 120)
      if (blockedReason !== '') row.blockedReason = blockedReason
      else if (boundedText(asRecord(event.corsErrorStatus).corsError, 120) !== '') row.blockedReason = 'cors'
    }
  }

  /** Snapshot this view's entries in request order. */
  entries(viewId: string): readonly CdpNetworkHistoryEntry[] {
    return (this.states.get(viewId)?.entries ?? []).map(row => {
      const { startedAt: _startedAt, ...publicRow } = row
      return { ...publicRow }
    })
  }

  /** Explicit reset, and the only retention boundary besides view destruction. */
  clear(viewId?: string): void {
    if (viewId === undefined) this.states.clear()
    else this.states.delete(viewId)
  }

  private stateFor(viewId: string): ViewNetworkState {
    let state = this.states.get(viewId)
    if (state === undefined) {
      state = { entries: [], byRequestId: new Map(), navigationSeq: 0 }
      this.states.set(viewId, state)
    }
    return state
  }

  private evict(state: ViewNetworkState): void {
    while (state.entries.length > this.maxEntries) {
      const oldest = state.entries.shift()
      if (oldest !== undefined && state.byRequestId.get(oldest.requestId) === oldest) state.byRequestId.delete(oldest.requestId)
    }
  }
}

/** Network.enable parameters that keep Chromium from retaining resource bodies for us. */
export const CDP_NETWORK_ENABLE_PARAMS = Object.freeze({
  maxResourceBufferSize: 0,
  maxTotalBufferSize: 0,
})
