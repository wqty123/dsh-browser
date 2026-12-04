/**
 * Passive fetch/XHR network instrumentation embedded in the page probe.
 * @module dsh-browser/browser/probe-network
 */

export const NETWORK_INSTRUMENTATION_SOURCE = `
  const note = (entry) => { state.lastNetworkAt = Date.now(); entry.receivedAt = state.lastNetworkAt; entry.sequence = ++state.networkSequence; cap(state.network, entry, 300) }
  const nativeFetch = globalThis.fetch
  if (typeof nativeFetch === 'function') {
    replace(globalThis, 'fetch', function (input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || String(input)
      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase()
      const started = Date.now()
      state.pending += 1
      const settle = (status, type, response) => {
        state.pending = Math.max(0, state.pending - 1); const entry = {
          at: started, kind: 'fetch', method: method, url: short(url, 300), status: status,
          type: short(type || '', 80), ms: Date.now() - started,
          bytes: response ? headerBytes(response.headers) : 0,
          responseType: response ? short(response.type || '', 30) : '',
          redirected: response ? response.redirected === true : false,
        }
        if (state.networkBodyCapture && init && init.body != null) entry.requestBodySnippet = bodySnippet(init.body, 1000)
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
    replace(XHR.prototype, 'send', function () {
      const meta = this.__dshNetwork || { method: 'GET', url: '', at: Date.now() }
      if (state.networkBodyCapture && arguments.length > 0) meta.requestBodySnippet = bodySnippet(arguments[0], 1000)
      state.pending += 1
      const done = () => {
        state.pending = Math.max(0, state.pending - 1)
        let type = ''
        try { type = this.getResponseHeader('content-type') || '' } catch (error) { /* not readable */ }
        const entry = {
          at: meta.at, kind: 'xhr', method: meta.method, url: short(meta.url, 300), status: this.status || 0,
          type: short(type, 80), ms: Date.now() - meta.at,
          bytes: positive((() => { try { return this.getResponseHeader('content-length') } catch (error) { return 0 } })()),
          finalUrl: (() => {
            if (!this.responseURL || this.responseURL === meta.url) return ''
            try { if (this.responseURL === new URL(meta.url, document.baseURI || location.href).href) return '' } catch (error) { /* compare literally below */ }
            return short(this.responseURL, 300)
          })(),
        }
        if (state.networkBodyCapture) {
          if (meta.requestBodySnippet) entry.requestBodySnippet = meta.requestBodySnippet
          try { entry.responseBodySnippet = bodySnippet(this.responseText || '', 4000); entry.responseBodyTruncated = String(this.responseText || '').length > 4000 } catch (error) { /* binary response */ } }
        note(entry); this.removeEventListener('loadend', done)
      }
      this.addEventListener('loadend', done)
      return send.apply(this, arguments)
    })
  }


`
