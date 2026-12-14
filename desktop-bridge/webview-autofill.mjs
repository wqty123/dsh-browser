import { randomBytes } from 'node:crypto'
import { embeddedSource } from './autofill-inpage-source.mjs'

const WORLD = 'dsh-browser-autofill'
const EVENT = 'dsh.browser.webview-autofill'
const FLUSH = 'dsh-browser-webview-autofill-flush'
const OUTBOX = '__dshBrowserWebviewAutofillOutbox'
const PAGES = '__dshBrowserWebviewAutofillPages'
const GESTURE_WINDOW_MS = 2000
const MAX_PAYLOAD = 65536
const COMMAND_TIMEOUT_MS = 15000

function token() {
  return randomBytes(16).toString('hex')
}

function record(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined
}

function bounded(value) {
  return typeof value === 'string' ? value.slice(0, 65536) : ''
}

function rotateToken(state) {
  state.token = token()
  // Webview guests have no separate native credential-capture host; full capture is
  // still gated by trusted submission evidence and browser-observed network bodies.
  state.source = embeddedSource({ transport: 'binding', token: state.token, capture: 'full' })
  state.pendingReplies.clear()
}

/**
 * Autofill host for Electron `<webview>` sidebar guests (DSH Tauri's electron-rs
 * carrier and legacy webview carriers). The renderer cannot reach CDP there, so
 * the bridge owns the isolated world and uses the trusted shell only as a
 * validated event/outbox relay. Secrets never pass through console messages.
 */
export function createWebviewAutofill({ resolveShell, listContents = () => [] }) {
  const guests = new Map()
  const shellListeners = new Map()
  const shellDrains = new Set()

  const send = (state, method, params = {}) => {
    const running = state.queue.then(async () => {
      if (state.destroyed || state.contents.isDestroyed()) throw new Error('guest closed')
      const debugger_ = state.contents.debugger
      if (!debugger_.isAttached()) debugger_.attach('1.3')
      const running = debugger_.sendCommand(method, params)
      let timer
      try {
        return await Promise.race([running, new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('webview autofill command timeout')), COMMAND_TIMEOUT_MS)
        })])
      } finally {
        clearTimeout(timer)
      }
    })
    state.queue = running.catch(() => {})
    return running
  }

  const shellOutboxScript = `(() => { const q = window[${JSON.stringify(OUTBOX)}]; if (!Array.isArray(q) || q.length === 0) return []; window[${JSON.stringify(OUTBOX)}] = []; return q.slice(0, 100); })()`

  const deliverReply = async reply => {
    const state = guests.get(String(reply.guestId))
    const message = record(reply.message)
    if (state === undefined || message === undefined || reply.token !== state.token) return
    const requestId = Number.isSafeInteger(message.requestId) ? Number(message.requestId) : 0
    const key = `${String(reply.token)}:${requestId}`
    const contextId = state.pendingReplies.get(key)
    if (contextId === undefined) return
    state.pendingReplies.delete(key)
    const expression = `window.__dshAutofillDeliver && window.__dshAutofillDeliver(${JSON.stringify(JSON.stringify(message))})`
    await send(state, 'Runtime.evaluate', { expression, returnByValue: true, contextId }).catch(() => {})
  }

  const drainShell = async shell => {
    if (shell === undefined || shell.isDestroyed()) return
    let replies
    try { replies = await shell.executeJavaScript(shellOutboxScript, true) } catch { return }
    if (!Array.isArray(replies)) return
    for (const reply of replies.slice(0, 100)) await deliverReply(record(reply) ?? {})
  }

  const scheduleDrain = shell => {
    if (shell === undefined || shell.isDestroyed() || shellDrains.has(shell)) return
    shellDrains.add(shell)
    void (async () => {
      try {
        // Chrome answers are asynchronous (profile/vault fetches), so the immediate
        // outbox drain after dispatch is normally empty. Console flush is only a fast
        // path: Electron versions differ in console-message delivery, especially for
        // shell WebContentsView carriers, so poll briefly while validated requests
        // are waiting instead of making the reply path depend on that event.
        for (let attempt = 0; attempt < 200; attempt += 1) {
          await new Promise(resolve => setTimeout(resolve, 25))
          await drainShell(shell)
          if (![...guests.values()].some(state => state.pendingReplies.size > 0)) break
        }
      } finally {
        shellDrains.delete(shell)
      }
    })()
  }

  const shellConsole = shell => (...args) => {
    const event = record(args[0])
    const message = typeof event?.message === 'string' ? event.message : args.find(value => typeof value === 'string')
    if (message !== FLUSH) return
    void drainShell(shell).catch(() => {})
    scheduleDrain(shell)
  }

  const watchShell = shell => {
    if (shell === undefined || shell.isDestroyed() || shellListeners.has(shell)) return
    const listener = shellConsole(shell)
    shellListeners.set(shell, listener)
    shell.on('console-message', listener)
  }

  const live = contents => contents !== undefined && contents !== null && contents.isDestroyed?.() !== true

  const registrationProbe = guestId => `(() => { const pages = window[${JSON.stringify(PAGES)}]; return !!pages && Number(pages[${JSON.stringify(guestId)}]) > 0 })()`

  const probe = async (contents, guestId) => {
    if (!live(contents) || typeof contents.executeJavaScript !== 'function') return false
    try { return await contents.executeJavaScript(registrationProbe(guestId), true) === true } catch { return false }
  }

  const trustedShellDocument = contents => {
    try {
      const url = new URL(contents.getURL?.() ?? '')
      if (url.protocol === 'dsh-app:' || url.protocol === 'dsh-desktop:') return true
      return url.protocol === 'http:' && ['ipc.localhost', 'tauri.localhost'].includes(url.hostname.toLowerCase())
    } catch {
      return false
    }
  }

  const chromeFor = async state => {
    const guestId = String(state.contents.id)
    const cached = state.chromeTarget
    if (live(cached) && await probe(cached, guestId)) return cached
    state.chromeTarget = undefined

    const host = state.contents.hostWebContents
    const shell = live(host) ? host : await resolveShell()
    const preferred = [...new Set([host, shell].filter(live))]
    for (const candidate of preferred) {
      if (await probe(candidate, guestId)) {
        state.chromeTarget = candidate
        return candidate
      }
    }

    // electron-rs does not always expose a usable hostWebContents for a webview guest. The
    // panel advertises its guest ids in a chrome-local registry, but that registry is only
    // a hint inside a document already confined to a trusted shell URL. Probing every
    // non-webview would let a native guest window register the victim id and receive passwords.
    let extras = []
    try { extras = await listContents() } catch { extras = [] }
    for (const candidate of Array.isArray(extras) ? extras : []) {
      if (!live(candidate) || candidate === state.contents || preferred.includes(candidate)) continue
      if (!trustedShellDocument(candidate)) continue
      if (await probe(candidate, guestId)) {
        state.chromeTarget = candidate
        return candidate
      }
    }
    return shell
  }

  const forwardToChrome = async (state, payload, contextId) => {
    const shell = await chromeFor(state)
    if (shell === undefined || shell.isDestroyed() || state.destroyed) return
    watchShell(shell)
    if (typeof payload.requestId === 'number' && Number.isSafeInteger(payload.requestId)) {
      state.pendingReplies.set(`${state.token}:${Number(payload.requestId)}`, contextId)
      if (state.pendingReplies.size > 100) state.pendingReplies.delete(state.pendingReplies.keys().next().value)
    }
    const detail = {
      guestId: String(state.contents.id),
      token: state.token,
      url: state.contents.getURL(),
      message: payload,
    }
    const script = `(() => { const detail = ${JSON.stringify(detail)}; window.dispatchEvent(new CustomEvent(${JSON.stringify(EVENT)}, { detail })); const q = window[${JSON.stringify(OUTBOX)}]; if (!Array.isArray(q) || q.length === 0) return []; window[${JSON.stringify(OUTBOX)}] = []; return q.slice(0, 100); })()`
    let replies
    scheduleDrain(shell)
    try { replies = await shell.executeJavaScript(script, true) } catch { return }
    if (!Array.isArray(replies)) return
    for (const reply of replies.slice(0, 100)) await deliverReply(record(reply) ?? {})
  }

  const deliverNetwork = (state, method, body, contentType) => {
    if (state.autofillContextId === undefined) return
    const message = { kind: 'network', token: state.token, method, body: bounded(body), contentType }
    const expression = `window.__dshAutofillDeliver && window.__dshAutofillDeliver(${JSON.stringify(JSON.stringify(message))})`
    void send(state, 'Runtime.evaluate', { expression, returnByValue: true, contextId: state.autofillContextId }).catch(() => {})
  }

  const forwardNetwork = (state, params) => {
    const request = record(params?.request)
    const frameId = typeof params?.frameId === 'string' ? params.frameId : undefined
    const mainFrameId = state.mainFrameId ?? state.frameId
    if (frameId !== undefined && mainFrameId !== undefined && frameId !== mainFrameId) return
    const method = String(request?.method ?? 'GET').toUpperCase()
    if (!['POST', 'PUT', 'PATCH'].includes(method)) return
    const headers = record(request?.headers) ?? {}
    const contentType = String(headers['Content-Type'] ?? headers['content-type'] ?? '')
    if (typeof request?.postData === 'string') {
      deliverNetwork(state, method, request.postData, contentType)
      return
    }
    if (request?.hasPostData === true && typeof params?.requestId === 'string') {
      void send(state, 'Network.getRequestPostData', { requestId: params.requestId })
        .then(result => deliverNetwork(state, method, typeof result?.postData === 'string' ? result.postData : '', contentType))
        .catch(() => deliverNetwork(state, method, '', contentType))
      return
    }
    deliverNetwork(state, method, '', contentType)
  }

  const installSource = async state => {
    if (state.autofillContextId === undefined) return
    await send(state, 'Runtime.evaluate', {
      expression: `window.__dshAutofillRotate && window.__dshAutofillRotate(${JSON.stringify(state.token)})`,
      returnByValue: true,
      contextId: state.autofillContextId,
    }).catch(() => {})
    await send(state, 'Runtime.evaluate', { expression: state.source, returnByValue: true, contextId: state.autofillContextId })
  }

  const ensureWorld = async state => {
    if (state.autofillContextId !== undefined || typeof state.frameId !== 'string') return
    const created = await send(state, 'Page.createIsolatedWorld', { frameId: state.frameId, worldName: WORLD })
    if (Number.isSafeInteger(created?.executionContextId)) {
      state.autofillContextId = Number(created.executionContextId)
      state.worldFrameId = state.frameId
    }
  }

  const installDocumentScript = async state => {
    if (state.scriptSource === state.source) return
    const added = await send(state, 'Page.addScriptToEvaluateOnNewDocument', { source: state.source, worldName: WORLD })
    if (typeof added?.identifier === 'string') {
      const previous = state.scriptIdentifier
      state.scriptIdentifier = added.identifier
      state.scriptSource = state.source
      state.scriptInstalled = true
      if (typeof previous === 'string' && previous !== added.identifier) {
        await send(state, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: previous }).catch(() => {})
      }
    }
  }

  const install = async state => {
    await send(state, 'Page.enable')
    await send(state, 'Runtime.enable')
    if (state.networkEnabled !== true) {
      await send(state, 'Network.enable', { maxResourceBufferSize: 0, maxTotalBufferSize: 0 })
      state.networkEnabled = true
    }
    if (state.bindingInstalled !== true) {
      await send(state, 'Runtime.addBinding', { name: '__dshBrowserAutofill', executionContextName: WORLD })
      state.bindingInstalled = true
    }
    await installDocumentScript(state)
    if (state.frameId === undefined) {
      const tree = await send(state, 'Page.getFrameTree')
      const frame = record(record(record(tree)?.frameTree)?.frame)
      if (typeof frame?.id === 'string') {
        state.frameId = frame.id
        state.mainFrameId = frame.id
      }
    }
    await ensureWorld(state)
    await installSource(state)
  }

  const bindingMessage = (state, params) => {
    if (state.autofillContextId === undefined || params?.executionContextId !== state.autofillContextId) return
    if (typeof params?.payload !== 'string' || params.payload.length > MAX_PAYLOAD) return
    let payload
    try { payload = JSON.parse(params.payload) } catch { return }
    payload = record(payload)
    if (payload === undefined || payload.token !== state.token) return
    if (typeof payload.kind !== 'string' || payload.kind.length > 64) return
    if (payload.kind === 'fill') {
      if (payload.userGesture !== true || typeof state.userGestureAt !== 'number' || Date.now() - state.userGestureAt > GESTURE_WINDOW_MS) return
      state.userGestureAt = 0
    }
    void forwardToChrome(state, payload, state.autofillContextId)
  }

  const debuggerMessage = (state, _event, method, params) => {
    if (method === 'Network.requestWillBeSent') forwardNetwork(state, params)
    else if (method === 'Page.frameNavigated' && typeof params?.frame?.id === 'string' && params.frame.parentId === undefined) {
      // Runtime events are ordered on this channel: binding calls made by the
      // submitting document before the commit have already been accepted. Retire
      // that world and rotate only at the commit; Electron's did-start-navigation
      // is outside this ordering and races those final capture events away.
      const hadDocument = state.frameId !== undefined || state.autofillContextId !== undefined
      state.autofillContextId = undefined
      state.worldFrameId = undefined
      if (hadDocument) {
        rotateToken(state)
        void installDocumentScript(state).catch(() => {})
      }
      state.mainFrameId = params.frame.id
      state.frameId = params.frame.id
      void ensureWorld(state).then(() => installSource(state)).catch(() => {})
    } else if (method === 'Runtime.executionContextCreated' && params?.context?.name === WORLD) {
      const context = params.context
      const frameId = context.auxData?.frameId
      const mainFrameId = state.mainFrameId ?? state.frameId
      if (Number.isSafeInteger(context.id) && typeof frameId === 'string' && frameId === mainFrameId) {
        state.autofillContextId = Number(context.id)
        state.worldFrameId = frameId
        void installSource(state)
      }
    } else if (method === 'Runtime.bindingCalled' && params?.name === '__dshBrowserAutofill') bindingMessage(state, params)
  }

  const attach = contents => {
    if (contents.getType() !== 'webview' || typeof contents.debugger?.on !== 'function' || guests.has(String(contents.id))) return
    const state = {
      contents,
      token: '',
      source: '',
      queue: Promise.resolve(),
      pendingReplies: new Map(),
      autofillContextId: undefined,
      worldFrameId: undefined,
      frameId: undefined,
      mainFrameId: undefined,
      userGestureAt: undefined,
      bindingInstalled: false,
      scriptInstalled: false,
      scriptIdentifier: undefined,
      scriptSource: undefined,
      networkEnabled: false,
      destroyed: false,
    }
    rotateToken(state)
    guests.set(String(contents.id), state)
    state.debuggerListener = (...args) => debuggerMessage(state, ...args)
    contents.debugger.on('message', state.debuggerListener)
    state.onInput = (_event, input) => {
      if (['mouseDown', 'keyDown', 'rawKeyDown'].includes(input?.type)) state.userGestureAt = Date.now()
    }
    contents.on('input-event', state.onInput)
    state.onBeforeInput = (_event, input) => {
      if (['keyDown', 'rawKeyDown'].includes(input?.type)) state.userGestureAt = Date.now()
    }
    contents.on('before-input-event', state.onBeforeInput)
    state.onDestroyed = () => {
      release(state)
    }
    contents.once('destroyed', state.onDestroyed)
    state.onDomReady = () => { void install(state).catch(error => console.error('[dsh-browser-bridge] webview autofill install failed:', error)) }
    contents.once('dom-ready', state.onDomReady)
    if (contents.getURL() !== '' && contents.isLoading?.() !== true) state.onDomReady()
  }

  const release = state => {
    if (!guests.has(String(state.contents.id))) return
    state.destroyed = true
    state.pendingReplies.clear()
    try { state.contents.debugger.off('message', state.debuggerListener) } catch {}
    try { state.contents.off('input-event', state.onInput) } catch {}
    try { state.contents.off('before-input-event', state.onBeforeInput) } catch {}
    try { state.contents.off('dom-ready', state.onDomReady) } catch {}
    guests.delete(String(state.contents.id))
  }

  const stop = () => {
    for (const state of [...guests.values()]) release(state)
    for (const [shell, listener] of shellListeners) {
      if (!shell.isDestroyed()) shell.off('console-message', listener)
    }
    shellListeners.clear()
  }

  return {
    attach,
    stop,
    size: () => guests.size,
    _testing: { guests, deliverReply, forwardToChrome, shellOutboxScript, flush: FLUSH, event: EVENT, outbox: OUTBOX },
  }
}
