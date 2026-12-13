import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CdpNetworkBuffer, redactNetworkUrl, CDP_NETWORK_ENABLE_PARAMS, CDP_NETWORK_EVENTS } from '../lib/browser-electron/cdp-network-buffer.js'

function request(buffer, viewId, requestId, url, options = {}) {
  buffer.handleEvent(viewId, 'Network.requestWillBeSent', {
    requestId,
    loaderId: options.loaderId ?? `loader-${requestId}`,
    timestamp: options.timestamp ?? 1,
    wallTime: options.wallTime ?? 1000,
    type: options.type ?? 'XHR',
    request: {
      url,
      method: options.method ?? 'GET',
      headers: { Authorization: 'Bearer secret', Cookie: 'session=secret' },
    },
  })
}

test('ring buffer evicts beyond 200 entries', () => {
  const buffer = new CdpNetworkBuffer()
  for (let index = 0; index < 205; index += 1) {
    request(buffer, 'view', `r${index}`, `https://example.test/${index}`)
  }
  const entries = buffer.entries('view')
  assert.equal(entries.length, 200)
  assert.equal(entries[0].requestId, 'r5')
  assert.equal(entries.at(-1).requestId, 'r204')
})

test('entries survive navigation and document loader increments navigationSeq', () => {
  const buffer = new CdpNetworkBuffer()
  request(buffer, 'view', 'doc1', 'https://example.test/one', { type: 'Document', loaderId: 'l1', timestamp: 1 })
  request(buffer, 'view', 'api1', 'https://example.test/api/one', { timestamp: 2 })
  request(buffer, 'view', 'doc2', 'https://example.test/two', { type: 'Document', loaderId: 'l2', timestamp: 3 })
  request(buffer, 'view', 'api2', 'https://example.test/api/two', { timestamp: 4 })
  const entries = buffer.entries('view')
  assert.equal(entries.length, 4)
  assert.equal(entries[0].navigationSeq, 1)
  assert.equal(entries[1].navigationSeq, 1)
  assert.equal(entries[2].navigationSeq, 2)
  assert.equal(entries[3].navigationSeq, 2)
  buffer.clear('view')
  assert.deepEqual(buffer.entries('view'), [])
})

test('data URLs keep only their media type', () => {
  assert.equal(redactNetworkUrl('data:text/html,<script>secret</script>'), 'data:text/html,[redacted]')
  assert.equal(redactNetworkUrl('data:image/png;base64,c2VjcmV0'), 'data:image/png;base64,[redacted]')
  assert.equal(redactNetworkUrl('data:,secret'), 'data:,[redacted]')
  assert.equal(redactNetworkUrl('data:text/html'), 'data:,[redacted]')
})

test('query values are redacted by default and sensitive headers are never stored', () => {
  assert.equal(redactNetworkUrl('http://[::1?token=abc').includes('abc'), false)
  assert.equal(
    redactNetworkUrl('https://user:pw@example.test/a?token=abc&key=def&code=ghi&password=x&sig=y&auth=z&other=ok#frag'),
    'https://example.test/a?token=%5Bredacted%5D&key=%5Bredacted%5D&code=%5Bredacted%5D&password=%5Bredacted%5D&sig=%5Bredacted%5D&auth=%5Bredacted%5D&other=%5Bredacted%5D',
  )
  const buffer = new CdpNetworkBuffer()
  request(buffer, 'view', 'r', 'https://example.test/?token=abc&other=ok')
  const [entry] = buffer.entries('view')
  const serialized = JSON.stringify(entry)
  assert.equal(serialized.includes('abc'), false)
  assert.equal(serialized.includes('other=ok'), false)
  assert.equal('headers' in entry, false)
  assert.equal(serialized.includes('Cookie'), false)
  assert.equal(serialized.includes('Authorization'), false)
})

test('real CDP failure reasons and blocked reasons are preserved', () => {
  const buffer = new CdpNetworkBuffer()
  for (const [requestId, errorText, blockedReason] of [
    ['dns', 'net::ERR_NAME_NOT_RESOLVED', undefined],
    ['cert', 'net::ERR_CERT_AUTHORITY_INVALID', undefined],
    ['cors', 'net::ERR_FAILED', undefined],
    ['csp', 'net::ERR_BLOCKED_BY_CLIENT', 'csp'],
  ]) {
    request(buffer, 'view', requestId, `https://example.test/${requestId}`, { timestamp: 10 })
    buffer.handleEvent('view', 'Network.loadingFailed', {
      requestId,
      timestamp: 11,
      errorText,
      ...blockedReason === undefined ? {} : { blockedReason },
      ...requestId === 'cors' ? { corsErrorStatus: { corsError: 'MissingAllowOriginHeader' } } : {},
      type: 'XHR',
    })
  }
  const entries = buffer.entries('view')
  assert.deepEqual(entries.map(row => [row.requestId, row.errorText, row.blockedReason, row.failed, row.durationMs]), [
    ['dns', 'net::ERR_NAME_NOT_RESOLVED', undefined, true, 1000],
    ['cert', 'net::ERR_CERT_AUTHORITY_INVALID', undefined, true, 1000],
    ['cors', 'net::ERR_FAILED', 'cors', true, 1000],
    ['csp', 'net::ERR_BLOCKED_BY_CLIENT', 'csp', true, 1000],
  ])
})



test('a failed redirect destination does not inherit the redirect status', () => {
  const buffer = new CdpNetworkBuffer()
  request(buffer, 'view', 'r', 'https://example.test/old', { type: 'Document', loaderId: 'l1', timestamp: 1 })
  buffer.handleEvent('view', 'Network.responseReceived', {
    requestId: 'r', timestamp: 2, type: 'Document',
    response: { status: 301, mimeType: 'text/html' },
  })
  buffer.handleEvent('view', 'Network.requestWillBeSent', {
    requestId: 'r', loaderId: 'l1', timestamp: 3, wallTime: 1001, type: 'Document',
    redirectResponse: { status: 301 },
    request: { method: 'GET', url: 'https://example.test/new' },
  })
  buffer.handleEvent('view', 'Network.loadingFailed', {
    requestId: 'r', timestamp: 4, type: 'Document', errorText: 'net::ERR_NAME_NOT_RESOLVED',
  })
  const [entry] = buffer.entries('view')
  assert.equal(entry.url, 'https://example.test/new')
  assert.equal(entry.status, undefined)
  assert.equal(entry.errorText, 'net::ERR_NAME_NOT_RESOLVED')
  assert.equal(entry.failed, true)
})

test('network enable keeps Chromium resource buffering at zero', () => {
  assert.equal(CDP_NETWORK_ENABLE_PARAMS.maxResourceBufferSize, 0)
  assert.equal(CDP_NETWORK_ENABLE_PARAMS.maxTotalBufferSize, 0)
  assert.equal(Object.isFrozen(CDP_NETWORK_ENABLE_PARAMS), true)
  assert.deepEqual([...CDP_NETWORK_EVENTS], [
    'Network.requestWillBeSent',
    'Network.responseReceived',
    'Network.loadingFinished',
    'Network.loadingFailed',
  ])
})
