/**
 * Passive fetch/XHR network instrumentation embedded in the page probe.
 * @module dsh-browser/browser/probe-network
 */

export const NETWORK_INSTRUMENTATION_SOURCE = `
  const note = (entry) => { state.lastNetworkAt = Date.now(); entry.receivedAt = state.lastNetworkAt; entry.sequence = ++state.networkSequence; cap(state.network, entry, 300) }
  const startRequest = () => {
    if (!Array.isArray(state.pendingStarts)) state.pendingStarts = []
    const started = { at: Date.now() }
    state.pendingStarts.push(started)
    state.pending = state.pendingStarts.length
    return started
  }
  const finishRequest = (started) => {
    const index = Array.isArray(state.pendingStarts) ? state.pendingStarts.indexOf(started) : -1
    if (index >= 0) state.pendingStarts.splice(index, 1)
    state.pending = Array.isArray(state.pendingStarts) ? state.pendingStarts.length : 0
  }
  const headerSnippet = (entries) => {
    const out = {}
    const sensitive = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)$/i
    const useful = /^(content-type|content-length|content-encoding|content-language|cache-control|etag|last-modified|location|www-authenticate|retry-after)$/i
    for (const pair of entries || []) {
      const key = String(pair[0] || ''); if (!key) continue
      const lower = key.toLowerCase()
      if (sensitive.test(key)) out[lower] = '[redacted]'
      else if (useful.test(key)) out[lower] = short(pair[1], 300)
    }
    const text = JSON.stringify(out)
    return text === '{}' ? '' : short(text, 1200)
  }
  const fetchHeaderEntries = (headers) => {
    if (!headers) return []
    try {
      if (typeof headers.forEach === 'function') { const out = []; headers.forEach((value, key) => out.push([key, value])); return out }
      if (Array.isArray(headers)) return headers
      if (typeof headers === 'object') return Object.keys(headers).map(key => [key, headers[key]])
    } catch (error) { return [] }
    return []
  }
  const nativeFetch = globalThis.fetch
  if (typeof nativeFetch === 'function') {
    replace(globalThis, 'fetch', function (input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || String(input)
      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase()
      const started = Date.now()
      const pendingStart = startRequest()
      const settle = (status, type, response) => {
        finishRequest(pendingStart); const entry = {
          at: started, kind: 'fetch', method: method, url: short(url, 2048), status: status,
          type: short(type || '', 80), ms: Date.now() - started,
          bytes: response ? headerBytes(response.headers) : 0,
          responseType: response ? short(response.type || '', 30) : '',
          redirected: response ? response.redirected === true : false,
        }
        if (state.networkBodyCapture) {
          const requestHeaders = headerSnippet(fetchHeaderEntries((init && init.headers) || (input && input.headers)))
          if (requestHeaders) entry.requestHeadersSnippet = requestHeaders
          if (response && response.headers) { const responseHeaders = headerSnippet(fetchHeaderEntries(response.headers)); if (responseHeaders) entry.responseHeadersSnippet = responseHeaders }
          if (init && init.body != null) { const requestBody = bodyCapture(init.body, 8192); entry.requestBodySnippet = bodySnippet(requestBody, 1000); entry.requestBody = requestBody; entry.requestBodyTruncated = bodyText(init.body).length > 8192 }
        }
        note(entry); captureResponseBody(response, entry)
      }
      return nativeFetch.apply(this, arguments).then(
        (response) => { let type = ''; try { type = response.headers.get('content-type') || '' } catch (error) { /* opaque */ } settle(response.status, type, response); return response },
        (error) => { settle(0); throw error },
      )
    })
  }

  const XHR = globalThis.XMLHttpRequest
  if (XHR && XHR.prototype && typeof XHR.prototype.send === 'function') {
    const open = XHR.prototype.open
    const send = XHR.prototype.send
    replace(XHR.prototype, 'open', function (method, url) {
      this.__dshNetwork = { method: String(method || 'GET').toUpperCase(), url: String(url || ''), at: Date.now() }
      return open.apply(this, arguments)
    })
    if (typeof XHR.prototype.setRequestHeader === 'function') {
      const setRequestHeader = XHR.prototype.setRequestHeader
      replace(XHR.prototype, 'setRequestHeader', function (key, value) {
        if (!this.__dshRequestHeaders) this.__dshRequestHeaders = []
        this.__dshRequestHeaders.push([key, value])
        return setRequestHeader.apply(this, arguments)
      })
    }
    replace(XHR.prototype, 'send', function () {
      const meta = this.__dshNetwork || { method: 'GET', url: '', at: Date.now() }
      if (state.networkBodyCapture && arguments.length > 0) { meta.requestBody = bodyCapture(arguments[0], 8192); meta.requestBodySnippet = bodySnippet(meta.requestBody, 1000); meta.requestBodyTruncated = bodyText(arguments[0]).length > 8192 }
      const pendingStart = startRequest()
      const done = () => {
        finishRequest(pendingStart)
        let type = ''
        try { type = this.getResponseHeader('content-type') || '' } catch (error) { /* not readable */ }
        const entry = {
          at: meta.at, kind: 'xhr', method: meta.method, url: short(meta.url, 2048), status: this.status || 0,
          type: short(type, 80), ms: Date.now() - meta.at,
          bytes: positive((() => { try { return this.getResponseHeader('content-length') } catch (error) { return 0 } })()),
          finalUrl: (() => {
            if (!this.responseURL || this.responseURL === meta.url) return ''
            try { if (this.responseURL === new URL(meta.url, document.baseURI || location.href).href) return '' } catch (error) { /* compare literally below */ }
            return short(this.responseURL, 300)
          })(),
        }
        if (state.networkBodyCapture) {
          const requestHeaders = headerSnippet(this.__dshRequestHeaders)
          if (requestHeaders) entry.requestHeadersSnippet = requestHeaders
          try { const all = this.getAllResponseHeaders().trim().split(/[\\r\\n]+/).filter(Boolean).map(line => { const at = line.indexOf(':'); return [line.slice(0, at), line.slice(at + 1).trim()] }); const responseHeaders = headerSnippet(all); if (responseHeaders) entry.responseHeadersSnippet = responseHeaders } catch (error) { /* not readable */ }
          if (meta.requestBodySnippet) entry.requestBodySnippet = meta.requestBodySnippet
          if (meta.requestBody) { entry.requestBody = meta.requestBody; entry.requestBodyTruncated = meta.requestBodyTruncated === true }
          try { const responseBody = bodyCapture(this.responseText || '', 65536); entry.responseBodySnippet = bodySnippet(responseBody, 4000); entry.responseBody = responseBody; entry.responseBodyTruncated = bodyText(this.responseText || '').length > 65536 } catch (error) { /* binary response */ } }
        note(entry); this.removeEventListener('loadend', done)
      }
      this.addEventListener('loadend', done)
      return send.apply(this, arguments)
    })
  }


`
