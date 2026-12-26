/**
 * The page-side probe: one script that makes a page observable without touching the host.
 *
 * WHY THIS EXISTS
 * Three capabilities the model needs are not tools here yet: what the console said, which network
 * responses arrived, and what happened to a JavaScript dialog. All three live *inside* the page, and
 * a dialog blocks the page until someone answers it — which is why a `confirm()` used to hang a whole
 * tool call with no explanation.
 *
 * The obvious implementation is CDP event capture (`Runtime.consoleAPICalled`, `Network.*`,
 * `Page.javascriptDialogOpening`) inside the host. That would mean a new capability in all three
 * carriers — the self-hosted child, the driven Chrome and the sidebar bridge — plus a protocol
 * version for the bridge. This probe instead installs itself with the `execute` path every carrier
 * already has, so it works everywhere on day one and cannot drift per carrier.
 *
 * What it costs, stated plainly:
 * - `console` and `network` see what the PAGE can see. A response that never reached `fetch`/`XHR`
 *   (a document navigation, an `<img>` failure the browser handled internally) appears only as a
 *   resource-timing entry, with no status code. CDP would know more.
 * - Dialog capture works by replacing `window.alert/confirm/prompt` BEFORE they are called. A dialog
 *   produced by the browser itself (`beforeunload`, HTTP auth, permission prompts) is not covered.
 * - It is an override, so a page that captured `window.fetch` earlier keeps its own copy. Installed
 *   at first use, which is early enough for every ordinary page and honest about the rest.
 *
 * Idempotent by version: installing twice keeps the buffers that already exist.
 * @module dsh-browser/browser/page-probe
 */
import type { BrowserPageOperationRequest, BrowserProbeMethod } from '../browser/types.ts'
import { DEEP_DOM_SOURCE } from '../browser/deep-dom.ts'
import { TARGET_RESOLUTION_SOURCE } from '../browser/target-resolution.ts'
import { UNICODE_TEXT_SOURCE } from './unicode-text-source.ts'
import { fetchScript } from './page-probe-fetch.ts'
import { NETWORK_INSTRUMENTATION_SOURCE } from './probe-network.ts'
import { BODY_REDACTION_SOURCE } from './body-redaction.ts'
import { HUMAN_ACTIVITY_SOURCE, LAYOUT_EPOCH_SOURCE } from './page-probe-activity.ts'
/** Bumped when the probe's shape changes; an older probe is replaced rather than trusted. */
export const PROBE_VERSION = 24
/** Where the probe keeps itself, and the only global it adds. */
const PROBE_KEY = '__dshProbe'
/**
 * The installer, as one expression that returns the installed version.
 *
 * Written as a string because it runs in the page, not here. Keep it dependency-free and ES5-safe:
 * a page may be older than the harness.
 */
export const PROBE_INSTALL_SCRIPT = `(() => {${DEEP_DOM_SOURCE}
${TARGET_RESOLUTION_SOURCE}${UNICODE_TEXT_SOURCE}
  const frameOffset = (node) => {
    let x = 0, y = 0
    let doc = node && node.ownerDocument
    while (doc && doc.defaultView && doc.defaultView.frameElement) {
      const frame = doc.defaultView.frameElement
      const r = frame.getBoundingClientRect()
      x += r.left + (Number(frame.clientLeft) || 0)
      y += r.top + (Number(frame.clientTop) || 0)
      doc = frame.ownerDocument
    }
    return { x: x, y: y }
  }
  const KEY = ${JSON.stringify(PROBE_KEY)}
  const VERSION = ${PROBE_VERSION}
  const previous = globalThis[KEY]
  if (previous && previous.version === VERSION) return VERSION
  if (previous) {
    if (typeof previous.dispose !== 'function') throw new Error('reload this page to replace the older browser probe')
    previous.dispose()
  }
  const restore = []
  const replace = (target, key, value) => {
    const original = target[key]
    target[key] = value
    restore.push(() => { if (target[key] === value) target[key] = original })
  }
  const state = {
    version: VERSION,
    startedAt: Date.now(),
    console: [],
    network: [],
    dialogs: [],
    dialogPolicy: 'native',
    networkSequence: 0,
    networkBodyCapture: false,
    pending: 0,
    pendingStarts: [],
    lastNetworkAt: Date.now(),
    lastMutationAt: 0,
    mutationGeneration: 0, layoutEpoch: Date.now(),
    human: { generation: 0, kind: '', at: 0, events: [] },
    agentMouseAt: 0,
    agentKeyAt: 0,
  }
${LAYOUT_EPOCH_SOURCE}  const cap = (list, item, limit) => { list.push(item); if (list.length > limit) list.splice(0, list.length - limit) }
  const asText = (value) => {
    try { return typeof value === 'string' ? value : JSON.stringify(value) } catch (error) { return String(value) }
  }
  const positive = (value) => {
    const number = Number(value)
    return Number.isFinite(number) && number > 0 ? Math.round(number) : 0
  }
  const headerBytes = (headers) => {
    try {
      const raw = headers && typeof headers.get === 'function' ? headers.get('content-length') : null
      return raw === null || raw === '' ? 0 : positive(raw)
    } catch (error) { return 0 }
  }
${BODY_REDACTION_SOURCE}
  const bodyText = (value) => {
    if (value == null) return ''; if (typeof value !== 'string') {
      try { value = JSON.stringify(value) } catch (error) { value = String(value) }
    }
    return redactBodyText(value)
  }
  const bodyCapture = (value, limit) => truncateText(bodyText(value), limit || 65536, '')
  const bodySnippet = (value, limit) => short(bodyText(value), limit || 4000)
  const captureResponseBody = (response, entry) => {
    if (!state.networkBodyCapture || !response || typeof response.clone !== 'function') return
    try { const copy = response.clone(); if (!copy.body || typeof copy.body.getReader !== 'function') return
      ;(async () => {
        const reader = copy.body.getReader()
        const chunks = []
        let total = 0
        try {
          for (;;) {
            const part = await reader.read()
            if (part.done) break
            total += part.value.byteLength
            chunks.push(part.value)
            if (total > 65536) { try { await reader.cancel() } catch (error) {} break }
          }
          const bytes = new Uint8Array(Math.min(total, 65536)); let offset = 0
          for (const chunk of chunks) {
            const slice = chunk.subarray(0, Math.max(0, Math.min(chunk.byteLength, bytes.byteLength - offset)))
            bytes.set(slice, offset); offset += slice.byteLength
            if (offset >= bytes.byteLength) break
          }
          const responseBody = bodyCapture(new TextDecoder().decode(bytes), 65536); entry.responseBodySnippet = bodySnippet(responseBody, 4000); entry.responseBody = responseBody; entry.responseBodyTruncated = total > 65536
        } catch (error) { /* body capture is optional evidence */ }
      })()
    } catch (error) { /* a locked/consumed response still has metadata */ } }
${HUMAN_ACTIVITY_SOURCE}  const humanEvent = (event) => {
    if (!event || event.isTrusted !== true) return
    // CDP Input.* is trusted too. Carrier actions mark the probe immediately before dispatch;
    // without this short suppression window every agent click/type would look like the human.
    const mouseEvent = ['click', 'wheel', 'scroll'].indexOf(String(event.type)) !== -1
    const keyEvent = ['keydown', 'input', 'change'].indexOf(String(event.type)) !== -1
    const mouseMs = Date.now() - (Number(state.agentMouseAt) || 0)
    const keyMs = Date.now() - (Number(state.agentKeyAt) || 0)
    const type = String(event.type || '')
    const target = event.target
    const toggleType = target && String(target.type || '').toLowerCase()
    // Activation is cascaded: a click on a checkbox emits trusted input/change, and Enter on a
    // button emits a trusted click. Suppress only the cascade shape, not a person's text edit.
    const mouseCascade = mouseMs < 300 && (type === 'input' || type === 'change') && (toggleType === 'checkbox' || toggleType === 'radio')
    const keyCascade = keyMs < 300 && type === 'click'
    if ((type === 'scroll' && (mouseMs < 300 || keyMs < 1500)) || (mouseEvent && type !== 'scroll' && mouseMs < 300) || (keyEvent && keyMs < 300) || mouseCascade || keyCascade) return
    state.human.generation += 1
    state.human.kind = String(event.type || 'input')
    state.human.at = Date.now(); recordHumanActivityShape(event, type, target)
  }
  const humanTypes = ['click', 'keydown', 'input', 'change', 'wheel', 'scroll']
  const humanDocs = []
  const attachHumanEvents = (doc) => {
    if (!doc || typeof doc.addEventListener !== 'function' || humanDocs.indexOf(doc) !== -1) return
    humanDocs.push(doc)
    for (const type of humanTypes) doc.addEventListener(type, humanEvent, true)
  }
  const scanHumanDocuments = () => {
    attachHumanEvents(document)
    try {
      const frames = document.querySelectorAll('iframe, frame')
      for (let i = 0; i < frames.length; i += 1) {
        try { attachHumanEvents(frames[i].contentDocument) } catch (error) { /* cross-origin frames stay outside the page's reach */ }
      }
    } catch (error) { /* a document that cannot list frames still has its own listeners */ }
  }
  scanHumanDocuments()
  restore.push(() => {
    for (const doc of humanDocs) {
      for (const type of humanTypes) {
        try { doc.removeEventListener(type, humanEvent, true) } catch (error) { /* document already gone */ }
      }
    }
  })
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level]
    if (typeof original !== 'function') continue
    replace(console, level, function () {
      const parts = []
      for (let i = 0; i < arguments.length; i += 1) parts.push(asText(arguments[i]))
      cap(state.console, { at: Date.now(), level: level, text: short(parts.join(' '), 500) }, 200)
      return original.apply(this, arguments)
    })
  }
  /* network instrumentation */
  ${NETWORK_INSTRUMENTATION_SOURCE}
  if (typeof PerformanceObserver === 'function') {
    try {
      const seen = new Set()
      const observer = new PerformanceObserver((list) => {
        const entries = list.getEntries()
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i]
          const key = entry.name + '|' + entry.startTime
          if (seen.has(key)) continue
          seen.add(key)
          const timing = {
            dns: positive((entry.domainLookupEnd || 0) - (entry.domainLookupStart || 0)),
            connect: positive((entry.connectEnd || 0) - (entry.connectStart || 0)),
            tls: positive(entry.secureConnectionStart ? (entry.connectEnd || 0) - entry.secureConnectionStart : 0),
            ttfb: entry.requestStart && entry.responseStart ? positive(entry.responseStart - entry.requestStart) : 0,
            download: entry.responseStart && entry.responseEnd ? positive(entry.responseEnd - entry.responseStart) : 0,
          }
          note({
            at: Math.round((performance.timeOrigin || Date.now()) + entry.startTime), kind: 'resource', method: 'GET',
            url: short(entry.name, 2048), status: 0, ms: Math.round(entry.duration), bytes: entry.transferSize || entry.encodedBodySize || 0, transferSize: entry.transferSize || 0,
            encodedBytes: entry.encodedBodySize || 0, decodedBytes: entry.decodedBodySize || 0,
            initiator: short(entry.initiatorType || '', 40), protocol: short(entry.nextHopProtocol || '', 20), timing: timing,
          })
        }
      })
      observer.observe({ type: 'resource', buffered: true })
      restore.push(() => observer.disconnect())
    } catch (error) { /* a page with no resource timing still has fetch and XHR */ }
  }
  const nativeDialogs = {}
  const dialogWrappers = {}
  for (const kind of ['alert', 'confirm', 'prompt']) {
    const original = globalThis[kind]
    if (typeof original !== 'function') continue
    nativeDialogs[kind] = original
    const wrapper = function (message, value) {
      const accept = state.dialogPolicy === 'accept'
      cap(state.dialogs, { at: Date.now(), kind: kind, message: short(message, 300), policy: state.dialogPolicy, answered: accept ? 'accepted' : 'dismissed' }, 50)
      if (!accept) return kind === 'confirm' ? false : kind === 'prompt' ? null : undefined
      return kind === 'prompt' ? String(value == null ? '' : value) : kind === 'confirm' ? true : undefined
    }
    dialogWrappers[kind] = wrapper
    restore.push(() => { if (globalThis[kind] === wrapper) globalThis[kind] = nativeDialogs[kind] })
  }
  let scanMutationRoots = () => {}
  try {
    const cursorId = '__dsh_agent_cursor__'
    const ownCursorNode = (node) => {
      const el = node && node.nodeType === 1 ? node : node && node.parentElement
      return el && (el.id === cursorId || (typeof el.closest === 'function' && el.closest('#' + cursorId) !== null))
    }
    const relevantMutation = (mutation) => {
      if (mutation.type === 'attributes') return !ownCursorNode(mutation.target)
      const nodes = [...(mutation.addedNodes || []), ...(mutation.removedNodes || [])]
      return !ownCursorNode(mutation.target) && !nodes.every(ownCursorNode)
    }
    const observer = new MutationObserver((mutations) => {
      if (!mutations.some(relevantMutation)) return
      state.lastMutationAt = Date.now(); state.mutationGeneration += 1; bumpLayoutEpoch(); scanHumanDocuments(); scanMutationRoots()
    })
    const observedRoots = []
    const rootIds = new WeakMap()
    let nextRootId = 1
    let rootSignature = ''
    const idForRoot = root => {
      if (!rootIds.has(root)) {
        nextRootId += 1
        rootIds.set(root, nextRootId)
      }
      return rootIds.get(root)
    }
    scanMutationRoots = () => {
      const roots = __dshRoots()
      const signature = roots.map(idForRoot).join('.')
      if (rootSignature !== '' && signature !== rootSignature) {
        state.lastMutationAt = Date.now()
        state.mutationGeneration += 1; bumpLayoutEpoch()
      }
      rootSignature = signature
      const active = new Set(roots)
      if (observedRoots.some(root => !active.has(root))) {
        observer.disconnect()
        observedRoots.length = 0
      }
      for (const root of roots) {
        if (observedRoots.indexOf(root) !== -1) continue
        observedRoots.push(root)
        observer.observe(root, { subtree: true, childList: true, attributes: true })
      }
    }
    scanMutationRoots()
    restore.push(() => observer.disconnect())
  } catch (error) { /* no observer: quiet time falls back to network only */ }
  const describe = (node) => {
    if (!node || !node.tagName) return 'unknown'
    const name = (node.getAttribute && (node.getAttribute('aria-label') || node.getAttribute('name'))) || ''
    const text = short((node.innerText || '').trim().replace(/\\s+/g, ' '), 60)
    return node.tagName.toLowerCase() + (name ? '[' + name + ']' : '') + (text ? ' "' + text + '"' : '')
  }
  state.settle = function () {
    const now = Date.now()
    const quietFrom = Math.max(state.lastNetworkAt, state.lastMutationAt)
    const starts = Array.isArray(state.pendingStarts) ? state.pendingStarts : []
    // A request older than five seconds is evidence, not a reason to block forever: long-poll and streaming
    // endpoints otherwise make every wait_idle time out. They remain in the network buffer and in longPollPending.
    const active = starts.filter(started => now - Number(started.at || 0) < 5000).length
    return { pending: active, longPollPending: Math.max(0, starts.length - active), quietMs: now - quietFrom, readyState: String(document.readyState) }
  }
  state.find = function (target, scroll) {
    if (!target) return null
    const spec = target.css !== undefined ? { by: 'css', value: String(target.css) }
      : target.xpath !== undefined ? { by: 'xpath', value: String(target.xpath) }
      : target.text !== undefined ? { by: 'text', value: String(target.text) }
      : null
    if (spec === null) return null
    if (target.index !== undefined) spec.index = target.index
    if (target.rootIndex !== undefined) spec.rootIndex = target.rootIndex
    let node = null
    try { node = __dshResolveTarget(spec) } catch (error) { return { error: String((error && error.message) || error) } }
    if (!node) return null
    if (scroll === true && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    const rect = node.getBoundingClientRect()
    const offset = frameOffset(node)
    state.lastFound = node
    return { x: Math.round(offset.x + rect.left + rect.width / 2), y: Math.round(offset.y + rect.top + rect.height / 2), w: Math.round(rect.width), h: Math.round(rect.height), described: describe(node) }
  }
  const composedParent = (node) => {
    if (node.parentElement) return node.parentElement
    if (node.parentNode && node.parentNode.host) return node.parentNode.host
    const doc = node.ownerDocument
    if (doc && (node === doc.documentElement || node.parentNode === doc)) {
      const frame = doc.defaultView && doc.defaultView.frameElement
      if (frame && frame !== node) return frame
    }
    return null
  }
  const deepHit = (x, y) => {
    let cx = x, cy = y
    let node = document.elementFromPoint(cx, cy)
    for (let i = 0; node && i < 16; i += 1) {
      if (node.shadowRoot && typeof node.shadowRoot.elementFromPoint === 'function') {
        const inner = node.shadowRoot.elementFromPoint(cx, cy)
        if (!inner || inner === node) break
        node = inner
        continue
      }
      if (node.tagName === 'IFRAME' || node.tagName === 'FRAME') {
        let doc = null
        try { doc = node.contentDocument } catch (error) { doc = null }
        if (!doc || typeof doc.elementFromPoint !== 'function') break
        const r = node.getBoundingClientRect()
        cx = cx - r.left - (Number(node.clientLeft) || 0)
        cy = cy - r.top - (Number(node.clientTop) || 0)
        const inner = doc.elementFromPoint(cx, cy)
        if (!inner || inner === node) break
        node = inner
        continue
      }
      break
    }
    return node
  }
  const computedStyle = (node) => {
    try {
      const win = node && node.ownerDocument && node.ownerDocument.defaultView
      return (win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle : getComputedStyle)(node)
    } catch (error) { return null }
  }
  const floats = (node) => {
    const style = computedStyle(node)
    return !!style && (style.position === 'fixed' || style.position === 'sticky' || Number(style.zIndex) >= 100)
  }
  // A click at the point lands on the target when what is there is the target or inside it (an icon or label in a
  // button, including inside open shadow roots and same-origin iframes), unless a floating layer between them
  // (a modal inside the target) is what takes the click.
  const lands = (target, hit) => {
    for (let node = hit, depth = 0; node && depth < 64; node = composedParent(node), depth += 1) {
      if (node === target) return true
      if (floats(node)) return false
    }
    return false
  }
  const DISMISS = /(accept|agree|allow|continue|close|got it|dismiss|ok|agree|同意|接受|允许|继续|关闭|知道了|我知道了|我同意)/i

  state.overlayAt = function (x, y) {
    const px = Number(x), py = Number(y)
    const top = deepHit(px, py)
    if (!top) return { covers: null, dismiss: null }
    if (state.lastFound && lands(state.lastFound, top)) return { covers: null, dismiss: null }
    let node = top
    let depth = 0
    while (node && depth < 16) {
      if (floats(node)) {
        const buttons = node.querySelectorAll ? node.querySelectorAll('button, [role=button], a') : []
        for (let i = 0; i < buttons.length && i < 60; i += 1) {
          const label = ((buttons[i].innerText || '') + ' ' + (buttons[i].getAttribute('aria-label') || '')).trim()
          if (DISMISS.test(label)) {
            const rect = buttons[i].getBoundingClientRect()
            const offset = frameOffset(buttons[i])
            return { covers: describe(top), dismiss: { label: short(label, 40), x: Math.round(offset.x + rect.left + rect.width / 2), y: Math.round(offset.y + rect.top + rect.height / 2) } }
          }
        }
        return { covers: describe(top), dismiss: null }
      }
      node = composedParent(node)
      depth += 1
    }
    return { covers: describe(top), dismiss: null }
  }

  state.read = function (kind, filter, limit) {
    const list = kind === 'console' ? state.console : kind === 'network' ? state.network : state.dialogs
    const needle = filter ? String(filter).toLowerCase() : ''
    const rows = needle === '' ? list : list.filter((row) => ((row.url || '') + ' ' + (row.text || '') + ' ' + (row.message || '')).toLowerCase().indexOf(needle) !== -1)
    const max = Math.max(0, Math.min(Number(limit) || 20, 300))
    return rows.slice(Math.max(0, rows.length - max))
  }

  state.clear = function (kind) {
    if (kind === 'console') state.console.length = 0
    else if (kind === 'network') state.network.length = 0
    else if (kind === 'dialogs') state.dialogs.length = 0
    return true
  }

  state.setDialogPolicy = function (policy) {
    if (policy !== 'native' && policy !== 'accept' && policy !== 'dismiss') return state.dialogPolicy
    const previousPolicy = state.dialogPolicy
    state.dialogPolicy = policy
    for (const kind of Object.keys(nativeDialogs)) {
      if (policy === 'native') {
        if (globalThis[kind] === dialogWrappers[kind]) globalThis[kind] = nativeDialogs[kind]
      } else {
        if (previousPolicy === 'native' && globalThis[kind] !== dialogWrappers[kind]) nativeDialogs[kind] = globalThis[kind]
        globalThis[kind] = dialogWrappers[kind]
      }
    }
    return state.dialogPolicy
  }

  state.dialogStatus = function () { return state.dialogPolicy }
  state.setNetworkBodyCapture = function (enabled) { state.networkBodyCapture = enabled === true; return state.networkBodyCapture }
  state.networkCursor = function () { return { startedAt: state.startedAt, sequence: state.networkSequence } }
  state.dispose = function () {
    for (const undo of restore.reverse()) { try { undo() } catch (error) {} }
    if (globalThis[KEY] === state) delete globalThis[KEY]
  }

  state.findText = function (text, all) {
    const needle = String(text || '')
    const out = []
    if (needle === '') return out
    const wanted = needle.toLowerCase()
    const roots = __dshRoots()
    for (let r = 0; r < roots.length; r += 1) {
    const scope = roots[r]
    const owner = scope.ownerDocument || scope
    const root = scope.nodeType === 9 ? (scope.body || scope.documentElement) : scope
    if (!root || typeof owner.createTreeWalker !== 'function') continue
    const walker = owner.createTreeWalker(root, 4, null) // 4 = SHOW_TEXT
    let node = walker.nextNode()
    while (node) {
      const parent = node.parentElement
      const value = parent && /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(parent.tagName) ? '' : node.nodeValue || ''
      let at = value.toLowerCase().indexOf(wanted)
      while (at !== -1) {
        const range = owner.createRange()
        range.setStart(node, at)
        range.setEnd(node, at + needle.length)
        const rect = range.getBoundingClientRect()
        const offset = frameOffset(node)
        out.push({
          text: short(value.slice(Math.max(0, at - 20), at + needle.length + 20).replace(/\\s+/g, ' ').trim(), 80),
          x: Math.round(offset.x + rect.left + rect.width / 2),
          y: Math.round(offset.y + rect.top + rect.height / 2),
          host: node.parentElement ? describe(node.parentElement) : 'text',
        })
        if (out.length >= (all ? 50 : 5)) return out
        at = value.toLowerCase().indexOf(wanted, at + 1)
      }
      node = walker.nextNode()
    }
    }
    return out
  }

  const hoverEvent = (type, node, x, y) => {
    const init = { bubbles: type.indexOf('enter') === -1, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, buttons: 0 }
    try {
      if (type.indexOf('pointer') === 0 && typeof PointerEvent === 'function') return new PointerEvent(type, Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true }, init))
      if (typeof MouseEvent === 'function') return new MouseEvent(type.replace('pointer', 'mouse'), init)
    } catch (error) { return null }
    return null
  }

  state.hoverAt = function (x, y) {
    const node = document.elementFromPoint(Number(x), Number(y))
    if (!node) return false
    const types = ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']
    let fired = 0
    for (let i = 0; i < types.length; i += 1) {
      const event = hoverEvent(types[i], node, Number(x), Number(y))
      if (event && typeof node.dispatchEvent === 'function') { node.dispatchEvent(event); fired += 1 }
    }
    return fired > 0
  }

  state.scanRoots = function () {
    scanMutationRoots()
    return { lastMutationAt: Number(state.lastMutationAt) || 0, mutationGeneration: Number(state.mutationGeneration) || 0, layoutEpoch: Number(state.layoutEpoch) || 0, humanGeneration: state.human.generation, humanEvents: state.human.events.slice(-12) }
  }

  state.summary = function () {
    scanMutationRoots()
    const body = document.body ? document.body.innerText : ''
    const query = (selector) => { try { return document.querySelectorAll(selector).length } catch (error) { return 0 } }
    const settled = state.settle()
    return {
      url: String((globalThis.__dshGuestLocation && globalThis.__dshGuestLocation.href) || location.href),
      title: String(document.title || ''),
      readyState: settled.readyState,
      pending: settled.pending,
      longPollPending: settled.longPollPending,
      quietMs: settled.quietMs,
      inputs: query('input, textarea, select'),
      buttons: query('button, [role=button]'),
      links: query('a[href]'),
      scrollX: Math.round(globalThis.scrollX || 0),
      scrollY: Math.round(globalThis.scrollY || 0),
      // The page's own geometry (issue #140): a screenshot that disagrees with these numbers was
      // captured from a different surface, which is a fact only the page can prove.
      vpWidth: Math.round(globalThis.innerWidth || 0),
      vpHeight: Math.round(globalThis.innerHeight || 0),
      dpr: Number(globalThis.devicePixelRatio || 1),
      winWidth: Math.round(globalThis.outerWidth || 0),
      winHeight: Math.round(globalThis.outerHeight || 0),
      probeStartedAt: Number(state.startedAt) || 0,
      lastMutationAt: Number(state.lastMutationAt) || 0, mutationGeneration: Number(state.mutationGeneration) || 0, layoutEpoch: Number(state.layoutEpoch) || 0,
      humanGeneration: state.human.generation,
      humanKind: state.human.kind,
      humanMs: state.human.at > 0 ? Date.now() - state.human.at : 0, humanEvents: state.human.events.slice(-12),
      selection: short(globalThis.getSelection ? String(globalThis.getSelection()) : '', 120),
      text: short(String(body || '').replace(/\\s+/g, ' ').trim(), 400),
    }
  }

  // Read-only login surface classification. It reports control positions and evidence, never values.
  state.loginStatus = function () {
    const visible = (node) => {
      if (!node || typeof node.getBoundingClientRect !== 'function') return false
      const rect = node.getBoundingClientRect()
      const style = computedStyle(node)
      return rect.width > 0 && rect.height > 0 && (!style || (style.display !== 'none' && style.visibility !== 'hidden'))
    }
    const point = (node) => {
      if (!visible(node)) return null
      const rect = node.getBoundingClientRect()
      const offset = frameOffset(node)
      return { x: Math.round(offset.x + rect.left + rect.width / 2), y: Math.round(offset.y + rect.top + rect.height / 2), described: describe(node) }
    }
    const inputs = __dshQueryAll('input, textarea').filter(visible)
    const attr = (node, names) => names.map(name => String((node.getAttribute && node.getAttribute(name)) || '')).join(' ').toLowerCase()
    const usernameish = (node) => {
      const type = String(node.type || '').toLowerCase()
      const meta = attr(node, ['name', 'id', 'autocomplete', 'placeholder', 'aria-label'])
      return type !== 'password' && ['text', 'email', 'tel', ''].indexOf(type) !== -1 && /user|email|e-mail|phone|account|login|\u8d26\u53f7|\u90ae\u7bb1|\u624b\u673a/.test(meta)
    }
    const codeish = (node) => {
      const meta = attr(node, ['name', 'id', 'autocomplete', 'placeholder', 'aria-label'])
      if (!/one-time-code/.test(meta) && /postal|zip|cc-|cvv|cvc|card|security/.test(meta)) return false
      return /one-time-code|otp|2fa|verification(?:[-_ ]?code)?|verify(?:[-_ ]?code)?|[0-9]+[- ]?digit[-_ ]?code|security[-_ ]?code|\u9a8c\u8bc1\u7801|\u52a8\u6001\u7801/.test(meta)
    }
    const username = inputs.filter(usernameish).map(point).filter(Boolean)
    const password = inputs.filter(node => String(node.type || '').toLowerCase() === 'password').map(point).filter(Boolean)
    const codes = inputs.filter(codeish).map(point).filter(Boolean)
    const providers = []
    for (const node of __dshQueryAll('button, [role=button], a')) {
      if (!visible(node) || providers.length >= 5) continue
      const text = short(((node.innerText || node.textContent || '') + ' ' + attr(node, ['aria-label', 'title', 'class', 'id'])).replace(/\\s+/g, ' '), 120)
      const match = text.match(/google|apple|amazon|facebook|github|microsoft|sso|oauth/i)
      if (match) providers.push({ provider: match[0].toLowerCase(), ...point(node), label: short((node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim(), 80) })
    }
    const body = short((document.body && document.body.innerText ? document.body.innerText : '').replace(/\\s+/g, ' '), 4000)
    const evidence = []
    const has = (pattern, text) => { const hit = body.match(pattern); if (hit) { evidence.push(short(hit[0], 100)); return true } return false }
    let challenge = has(/verify you are human|human verification|unusual traffic|cloudflare.{0,40}(?:check|verification)|enter the captcha|complete the (?:captcha|security check)|\u673a\u5668\u4eba|\u4eba\u673a\u9a8c\u8bc1/i)
    if (!challenge && body.split(/[.!?]+/).some(part => /press and hold/i.test(part) && !/(?:show|reveal|view).{0,20}password/i.test(part))) { evidence.push('press and hold'); challenge = true }
    const locked = has(/locked|suspended|disabled account|too many attempts|\u8d26\u6237.{0,8}\u9501/i)
    const rejected = has(/incorrect password|invalid password|wrong password|password is incorrect|\u767b\u5f55\u5931\u8d25|\u5bc6\u7801\u9519\u8bef/i)
    const signedIn = has(/sign out|log out|logout|\u9000\u51fa\u767b\u5f55|\u6211\u7684\u8d26\u6237/i)
    if (password.length > 0) evidence.push('visible password field')
    if (username.length > 0) evidence.push('visible username field')
    if (codes.length > 0) evidence.push('visible verification-code field')
    if (providers.length > 0) evidence.push('visible identity-provider button')
    const status = challenge ? 'challenge'
      : locked ? 'locked'
      : rejected ? 'rejected'
      : codes.length > 0 ? 'code'
      : password.length > 0 || username.length > 0 ? 'form'
      : providers.length > 0 ? 'provider'
      : signedIn ? 'authenticated'
      : 'unknown'
    return {
      status,
      usernameField: username[0] || null,
      passwordField: password[0] || null,
      providerButtons: providers,
      codeFields: codes.slice(0, 5),
      evidence: evidence.slice(0, 8),
      exactOrigin: String(location.origin || ''),
    }
  }

  state.checkoutEvidence = function () {
    const bodyText = String(document.body && document.body.innerText || '').replace(/\\s+/g, ' ').trim()
    const lower = bodyText.toLowerCase()
    const challengeText = /verify you are human|human verification|checking your browser|complete the (?:captcha|security check)|enter the captcha|press and hold/.test(lower)
    let challengeWidget = false
    try { challengeWidget = document.querySelector('.g-recaptcha, [data-sitekey], iframe[src*=captcha], iframe[src*=challenge]') !== null } catch (error) { challengeWidget = false }
    const challenge = challengeText || challengeWidget
    const rows = []
    const visible = (node) => {
      if (!node || typeof node.getBoundingClientRect !== 'function') return false
      const rect = node.getBoundingClientRect()
      const style = computedStyle(node)
      return rect.width > 0 && rect.height > 0 && (!style || (style.display !== 'none' && style.visibility !== 'hidden'))
    }
    const point = (node, extra) => {
      const rect = node.getBoundingClientRect()
      const offset = frameOffset(node)
      return Object.assign({
        x: Math.round(offset.x + rect.left + rect.width / 2),
        y: Math.round(offset.y + rect.top + rect.height / 2),
        width: Math.round(rect.width), height: Math.round(rect.height),
        described: describe(node),
      }, extra || {})
    }
    const metaOf = (node) => ['name','id','aria-label','title','placeholder','type','autocomplete','class'].map(name => String((node.getAttribute && node.getAttribute(name)) || '')).join(' ').toLowerCase()
    const cardFields = []
    const paymentButtons = []
    const checkoutButtons = []
    for (const node of __dshQueryAll('input, textarea, select, button, [role=button], a')) {
      if (!visible(node)) continue
      const tag = String(node.tagName || '').toLowerCase()
      const meta = metaOf(node)
      const text = String((node.innerText || node.textContent || '') + ' ' + meta).replace(/\\s+/g, ' ').trim().toLowerCase()
      if (tag === 'input' || tag === 'textarea') {
        let kind = ''
        if (meta.indexOf('cc-number') !== -1 || text.indexOf('card number') !== -1) kind = 'number'
        else if (meta.indexOf('cc-exp') !== -1 || text.indexOf('expiration') !== -1 || text.indexOf('expiry') !== -1 || text.indexOf('mm/yy') !== -1) kind = 'expiry'
        else if (meta.indexOf('cc-csc') !== -1 || text.indexOf('security code') !== -1 || text.indexOf('cvc') !== -1 || text.indexOf('cvv') !== -1) kind = 'cvc'
        else if (meta.indexOf('cc-name') !== -1 || text.indexOf('name on card') !== -1 || text.indexOf('cardholder') !== -1) kind = 'name'
        if (kind !== '') cardFields.push(point(node, { kind }))
      }
      const clickable = tag === 'button' || tag === 'a' || (node.getAttribute && node.getAttribute('role') === 'button') || (tag === 'input' && ['submit','button'].indexOf(String((node.getAttribute && node.getAttribute('type')) || '').toLowerCase()) !== -1)
      if (clickable) {
        const actionParts = [String(node.innerText || node.textContent || ''), String((node.getAttribute && node.getAttribute('aria-label')) || ''), String((node.getAttribute && node.getAttribute('title')) || ''), (tag === 'input' && ['submit','button'].indexOf(String((node.getAttribute && node.getAttribute('type')) || '').toLowerCase()) !== -1 ? String((node.getAttribute && node.getAttribute('value')) || '') : '')].map(part => part.replace(/\\s+/g, ' ').trim().toLowerCase()).filter(part => part !== '')
        const paymentLabel = actionParts.find(part => part === 'pay' || part.indexOf('pay ') === 0 || part.indexOf('pay:') === 0 || /(?:^|[^a-z0-9_-])(?:place order|complete purchase|confirm payment|buy now)(?=[^a-z0-9_-]|$)/.test(part))
        const checkoutLabel = actionParts.find(part => /checkout|continue to payment|review order/.test(part))
        if (paymentLabel !== undefined) paymentButtons.push(point(node, { label: truncateText(paymentLabel, 120, '') }))
        else if (checkoutLabel !== undefined) checkoutButtons.push(point(node, { label: truncateText(checkoutLabel, 120, '') }))
      }
    }
    const totals = []
    const segments = String(document.body && document.body.innerText || '').split(/\\n|\\r|;/)
    for (const raw of segments) {
      const line = String(raw).replace(/\\s+/g, ' ').trim()
      const lineLower = line.toLowerCase()
      if ((lineLower.indexOf('total') !== -1 || lineLower.indexOf('amount due') !== -1) && /[$¥€£]/.test(line) && line.length <= 160) totals.push(line)
      if (totals.length >= 5) break
    }
    const riskSignals = []
    if (cardFields.length > 0 && /^http:/i.test(String(location.href || ''))) riskSignals.push('payment fields on a non-HTTPS page')
    if (challenge) riskSignals.push('human-verification language visible')
    const status = challenge ? 'challenge'
      : cardFields.length > 0 || paymentButtons.length > 0 ? 'payment'
      : checkoutButtons.length > 0 || totals.length > 0 || lower.indexOf('checkout') !== -1 ? 'checkout'
      : 'not_checkout'
    const evidence = []
    if (totals.length > 0) evidence.push(totals.length + ' total line(s)')
    if (cardFields.length > 0) evidence.push(cardFields.length + ' payment field(s)')
    if (paymentButtons.length > 0) evidence.push(paymentButtons.length + ' payment button(s)')
    if (checkoutButtons.length > 0) evidence.push(checkoutButtons.length + ' checkout button(s)')
    if (evidence.length === 0) evidence.push('no visible checkout evidence')
    return {
      status,
      exactOrigin: String(location.origin || ''),
      merchant: String(location.hostname || ''),
      title: String(document.title || ''),
      totals: totals,
      cardFields: cardFields.slice(0, 8),
      paymentButtons: paymentButtons.slice(0, 5),
      checkoutButtons: checkoutButtons.slice(0, 5),
      riskSignals: riskSignals,
      evidence: evidence.slice(0, 8),
    }
  }


  state.locate = function (description, limit) {
    const query = String(description || '').trim().toLowerCase()
    if (!query) return { status: 'not_visible', confidence: 0, candidates: [], evidence: ['empty description'] }
    const cap = Math.max(1, Math.min(10, Number(limit) || 5))
    const visible = (node) => {
      if (!node || typeof node.getBoundingClientRect !== 'function') return false
      const rect = node.getBoundingClientRect()
      const style = computedStyle(node)
      return rect.width > 0 && rect.height > 0 && (!style || (style.display !== 'none' && style.visibility !== 'hidden'))
    }
    const allWords = query.split(/\\s+/).filter(word => word.length > 2)
    const generic = new Set(['button', 'input', 'field', 'link', 'control', 'select', 'box', 'combo'])
    const typeWords = allWords.filter(word => generic.has(word))
    const primaryType = typeWords.find(word => ['button', 'input', 'field', 'link', 'select'].indexOf(word) !== -1)
    const requestedKinds = primaryType === undefined ? typeWords : [primaryType]
    const significant = allWords.filter(word => requestedKinds.indexOf(word) === -1)
    const words = significant.length > 0 ? significant : allWords
    const kindOf = (node) => {
      const tag = String(node.tagName || '').toLowerCase()
      const role = String((node.getAttribute && node.getAttribute('role')) || '').toLowerCase()
      if (tag === 'button' || role === 'button' || (tag === 'input' && ['button', 'submit', 'reset', 'image'].indexOf(String((node.getAttribute && node.getAttribute('type')) || '').toLowerCase()) !== -1)) return 'button'
      if (tag === 'a' || role === 'link') return 'link'
      if (tag === 'select') return 'select'
      if (tag === 'textarea' || tag === 'input' || String(node.isContentEditable) === 'true') return 'input'
      return 'control'
    }
    const kindMatches = (node) => {
      if (requestedKinds.length === 0) return true
      const kind = kindOf(node)
      return requestedKinds.some(word => word === kind || (word === 'field' && ['input', 'select'].indexOf(kind) !== -1) || (word === 'control' && kind !== '') || (word === 'box' && ['input', 'select'].indexOf(kind) !== -1) || (word === 'combo' && kind === 'select') || (word === 'form' && kind === 'input'))
    }
    const rows = []
    const locateRoots = __dshRoots()
    for (const node of __dshQueryAll('button, [role=button], a, input, textarea, select, [contenteditable=true], h1, h2, h3, label')) {
      if (!visible(node)) continue
      const attrs = ['name','id','aria-label','title','placeholder','type','role'].map(name => String((node.getAttribute && node.getAttribute(name)) || '')).join(' ')
      const text = String((node.innerText || node.textContent || '') + ' ' + attrs + ' ' + describe(node)).replace(/\\s+/g, ' ').trim().toLowerCase()
      if (!text) continue
      let score = text.includes(query) ? 1 : 0
      let matched = 0
      for (const word of words) if (text.includes(word)) matched += 1
      if (words.length > 0) score = Math.max(score, matched / words.length)
      if (score > 0 && requestedKinds.length > 0 && !kindMatches(node)) score *= 0.25
      if (score <= 0) continue
      const rect = node.getBoundingClientRect()
      const offset = frameOffset(node)
      rows.push({
        x: Math.round(offset.x + rect.left + rect.width / 2),
        y: Math.round(offset.y + rect.top + rect.height / 2),
        width: Math.round(rect.width), height: Math.round(rect.height),
        described: describe(node), targetText: short(__dshTargetText(node) || '', 120), selector: __dshSelectorFor(node) || undefined, rootIndex: locateRoots.indexOf(typeof node.getRootNode === 'function' ? node.getRootNode() : document), score,
      })
    }
    rows.sort((a, b) => b.score - a.score)
    const candidates = rows.slice(0, cap).map(row => ({ ...row, score: Math.round(row.score * 100) / 100 }))
    const top = candidates[0]
    const confidence = top ? top.score : 0
    const tied = rows.length > 1 && rows[1].score >= confidence * 0.9
    const status = !top || confidence <= 0.5 ? 'not_visible' : tied ? 'ambiguous' : 'found'
    return { status, confidence: Math.round(confidence * 100) / 100, candidates, evidence: [String(rows.length) + ' visible candidate(s) scored'] }
  }

  // Where a page keeps its data before it becomes DOM: embedded state, the JSON APIs it called,
  // resources it fetched before the probe existed, and endpoints it declares. Shapes only, never
  // bodies, so the answer stays around 1-2 KB.
  state.dataSources = function () {
    const DATA_URL = /[.]json([?#]|$)|[/]api[/]|graphql|[/](locations?|stores?|search|query|products?|items?|listings?)([/?#.]|$)/i
    const bytes = (text) => { try { return new Blob([text]).size } catch (error) { return String(text).length } }
    const shape = (value) => {
      const keys = value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).slice(0, 12) : []
      const arrays = []
      const seen = new Set()
      const walk = (node, path, depth) => {
        if (!node || typeof node !== 'object' || seen.has(node) || depth > 6 || seen.size > 2000) return
        seen.add(node)
        if (Array.isArray(node)) {
          if (node.length >= 3) arrays.push({ path: path || '(root)', length: node.length })
          walk(node[0], path + '[0]', depth + 1)
          return
        }
        for (const key of Object.keys(node).slice(0, 60)) walk(node[key], path ? path + '.' + key : key, depth + 1)
      }
      walk(value, '', 0)
      arrays.sort((a, b) => b.length - a.length)
      return { keys: keys, arrays: arrays.slice(0, 5) }
    }
    const embedded = []
    const counts = {}
    const scripts = Array.from(document.querySelectorAll('script#__NEXT_DATA__, script#__NUXT_DATA__, script[type="application/json"], script[type="application/ld+json"]'))
    for (const node of scripts) {
      const type = node.type || 'text/javascript'
      const index = counts[type] = (counts[type] === undefined ? 0 : counts[type] + 1)
      const text = node.textContent || ''
      if (text.trim().length < 2 || embedded.length >= 8) continue
      let parsed
      try { parsed = JSON.parse(text) } catch (error) { parsed = undefined }
      const name = node.id ? '#' + node.id : 'script[type="' + type + '"][' + index + ']'
      embedded.push(Object.assign({ name: short(name, 80), bytes: bytes(text) }, parsed === undefined ? { parsed: false } : shape(parsed)))
    }
    for (const key of ['__NEXT_DATA__', '__NUXT__', '__INITIAL_STATE__', '__PRELOADED_STATE__', '__APOLLO_STATE__', '__remixContext']) {
      let value
      try { value = globalThis[key] } catch (error) { value = undefined }
      if (value === undefined || value === null || typeof value !== 'object' || embedded.length >= 10) continue
      let size = 0
      try { size = bytes(JSON.stringify(value)) } catch (error) { size = 0 }
      embedded.push(Object.assign({ name: 'window.' + key, bytes: size }, shape(value)))
    }
    const apis = []
    const called = new Map()
    for (const row of state.network) {
      if ((row.kind !== 'fetch' && row.kind !== 'xhr') || !(row.status > 0)) continue
      const id = row.method + ' ' + String(row.url).split('?')[0]
      const json = /json/i.test(String(row.type || ''))
      const hit = called.get(id)
      if (hit) { hit.calls += 1; hit.url = row.url; hit.status = row.status; continue }
      const entry = { method: row.method, url: row.url, status: row.status, type: short(String(row.type || '').split(';')[0], 40), calls: 1, json: json }
      called.set(id, entry)
      apis.push(entry)
    }
    apis.sort((a, b) => Number(b.json) - Number(a.json) || Number(DATA_URL.test(b.url)) - Number(DATA_URL.test(a.url)))
    for (let i = 0; i < apis.length; i += 1) apis[i].endpoint = i + 1
    const known = new Set(apis.map(entry => String(entry.url).split('?')[0]))
    const resources = []
    let timings = []
    try { timings = performance.getEntriesByType('resource') } catch (error) { timings = [] }
    for (const entry of timings) {
      const url = String(entry.name || '')
      const initiator = String(entry.initiatorType || '')
      if (initiator !== 'fetch' && initiator !== 'xmlhttprequest' && !DATA_URL.test(url)) continue
      if (/^(script|css|img|link|image)$/.test(initiator) && !/[.]json([?#]|$)/i.test(url)) continue
      const base = url.split('?')[0]
      if (url.length > 2048 || known.has(base)) continue
      known.add(base)
      resources.push({ url: url, initiator: initiator, bytes: entry.transferSize || entry.encodedBodySize || 0 })
      if (resources.length >= 12) break
    }
    const declared = []
    const declare = (from, url) => { if (url && url.length <= 2048 && declared.length < 10 && !declared.some(entry => entry.url === url)) declared.push({ from: from, url: url }) }
    try {
      for (const link of Array.from(document.querySelectorAll('link[rel~="preload"][as="fetch"], link[rel~="prefetch"][as="fetch"]'))) declare('link[rel=' + link.rel + ']', link.href)
      for (const node of Array.from(document.querySelectorAll('[data-api], [data-endpoint]')).slice(0, 20)) declare(node.hasAttribute('data-api') ? 'data-api' : 'data-endpoint', String(node.getAttribute('data-api') || node.getAttribute('data-endpoint') || ''))
    } catch (error) { /* a document without these still answers the rest */ }
    return { url: String(location.href), embedded: embedded, apis: apis.slice(0, 12), resources: resources, declared: declared }
  }
  globalThis[KEY] = state
  return VERSION
})()`

/**
 * One probe call, evaluated in the page, with its result serialised as JSON.
 *
 * JSON in, JSON out, because that is the only shape every carrier's `execute` can carry reliably.
 * @param method - the probe function to call (`read`, `settle`, `find`, `overlayAt`, `clear`, …).
 * @param args - arguments, already JSON-serialisable.
 * @returns a script whose value is the JSON text of the result (or an error object).
 */
export function probeCallScript(method: string, args: readonly unknown[] = []): string {
  return `(() => {
    const probe = globalThis[${JSON.stringify(PROBE_KEY)}]
    if (!probe) return JSON.stringify({ error: 'probe-not-installed' })
    if (typeof probe[${JSON.stringify(method)}] !== 'function') return JSON.stringify({ error: 'probe-method-missing' })
    try { return JSON.stringify(probe[${JSON.stringify(method)}].apply(probe, ${JSON.stringify(args)})) } catch (error) { return JSON.stringify({ error: String(error) }) }
  })()`
}

/**
 * Dispatch a pointer drag in the page, for elements that accept synthetic pointer events.
 *
 * Uses `PointerEvent` when the page has it and `MouseEvent` otherwise, because a canvas app that
 * listens for `mousedown` never sees a pointer event. This is a page-level gesture: a page that
 * demands trusted input (some canvas editors) ignores it; trusted CDP pointer input is the
 * counterpart for those pages.
 * @param from - start point in viewport CSS pixels.
 * @param to - end point.
 * @param steps - intermediate moves; more steps make a slider or a canvas app follow the path.
 * @returns a script value: `{ ok: true, moved, at }` or `{ ok: false, reason }`.
 */
export function dragScript(
  from: { readonly x: number; readonly y: number },
  to: { readonly x: number; readonly y: number },
  steps = 12,
): string {
  const points = JSON.stringify({ from, to, steps })
  return `(() => {
    const spec = ${points}
    const at = (x, y) => document.elementFromPoint(x, y)
    const start = at(spec.from.x, spec.from.y)
    if (!start) return JSON.stringify({ ok: false, reason: 'nothing at the start point' })
    const make = (type, x, y, extra) => {
      const init = Object.assign({ bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' || type === 'mouseup' ? 0 : 1 }, extra || {})
      try {
        if (type.indexOf('pointer') === 0 && typeof PointerEvent === 'function') return new PointerEvent(type, Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true }, init))
        if (typeof MouseEvent === 'function') return new MouseEvent(type.replace('pointer', 'mouse'), init)
      } catch (error) { /* fall through to the null below */ }
      return null
    }
    const fire = (node, type, x, y, extra) => {
      const event = make(type, x, y, extra)
      if (event !== null && node && typeof node.dispatchEvent === 'function') { node.dispatchEvent(event); return true }
      return false
    }
    if (!fire(start, 'pointerdown', spec.from.x, spec.from.y)) {
      return JSON.stringify({ ok: false, reason: 'this page exposes no event constructors to dispatch a drag' })
    }
    fire(start, 'mousedown', spec.from.x, spec.from.y)
    const total = Math.max(1, Math.min(Number(spec.steps) || 12, 60))
    for (let i = 1; i <= total; i += 1) {
      const x = Math.round(spec.from.x + (spec.to.x - spec.from.x) * (i / total))
      const y = Math.round(spec.from.y + (spec.to.y - spec.from.y) * (i / total))
      const node = at(x, y) || start
      fire(node, 'pointermove', x, y)
      fire(node, 'mousemove', x, y)
    }
    const end = at(spec.to.x, spec.to.y) || start
    fire(end, 'pointerup', spec.to.x, spec.to.y)
    fire(end, 'mouseup', spec.to.x, spec.to.y)
    return JSON.stringify({ ok: true, moved: total, at: spec.to })
  })()`
}

/**
 * Put a local file into an `<input type=file>`, without CDP.
 *
 * The page cannot read a disk path, so the bytes travel in as base64 and are rebuilt as a `File`
 * in page context, then attached through a `DataTransfer`. That is what a drag-and-drop handler
 * sees, so frameworks that read `input.files` or a drop event both work. The admission decision
 * (which path may be read at all) belongs to the caller; this only carries the bytes.
 * @param target - how to find the input: a CSS selector or visible text near it.
 * @param file - name, MIME type and base64 of the bytes.
 * @returns a script value: `{ ok: true, name, size }` or `{ ok: false, reason }`.
 */
export function uploadScript(
  target: { readonly by: 'css' | 'text' | 'xpath'; readonly value: string; readonly index?: number; readonly rootIndex?: number },
  file: { readonly name: string; readonly mime: string; readonly base64: string },
): string {
  const spec = JSON.stringify({ target, file })
  return `(() => {${DEEP_DOM_SOURCE}
${TARGET_RESOLUTION_SOURCE}
    const spec = ${spec}
    const probe = globalThis[${JSON.stringify(PROBE_KEY)}]
    const where = probe ? probe.find(spec.target) : null
    let node = null
    let resolutionError = ''
    try {
      node = __dshResolveTarget(spec.target)
    } catch (error) { resolutionError = String((error && error.message) || error) }
    if (resolutionError !== '') return JSON.stringify({ ok: false, reason: resolutionError })
    if (node && node.tagName !== 'INPUT' && node.querySelector) {
      const nested = node.querySelector('input[type=file]')
      if (nested) node = nested
    }
    if (!node || node.tagName !== 'INPUT' || String(node.type).toLowerCase() !== 'file') {
      return JSON.stringify({ ok: false, reason: 'no file input at that target (' + (where ? where.described : 'nothing matched') + ')' })
    }
    const binary = atob(spec.file.base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    const blob = new File([bytes], spec.file.name, { type: spec.file.mime || 'application/octet-stream' })
    const transfer = new DataTransfer()
    transfer.items.add(blob)
    node.files = transfer.files
    node.dispatchEvent(new Event('input', { bubbles: true }))
    node.dispatchEvent(new Event('change', { bubbles: true }))
    return JSON.stringify({ ok: true, name: blob.name, size: blob.size, files: node.files ? node.files.length : 0 })
  })()`
}
/**
 * What an action changed on the page that the URL does not show: the title, visible alert regions
 * and the dialogs the probe answered. Read before and after each action for the post-action line.
 * It never installs the probe, so observing an action leaves the page as it was.
 */
const PULSE_SCRIPT = `(() => {${UNICODE_TEXT_SOURCE}
  const probe = globalThis[${JSON.stringify(PROBE_KEY)}]
  const alerts = []
  try {
    for (const node of Array.from(document.querySelectorAll('[role=alert], [role=alertdialog], [aria-live=assertive]')).slice(0, 20)) {
      const text = truncateText(String(node.innerText || '').replace(/\\s+/g, ' ').trim(), 160, '')
      if (text !== '' && node.getClientRects().length > 0 && alerts.indexOf(text) === -1) alerts.push(text)
      if (alerts.length >= 5) break
    }
  } catch (error) { /* a document without a body still has a title */ }
  const dialogs = probe && Array.isArray(probe.dialogs)
    ? probe.dialogs.slice(-5).map(entry => ({ at: entry.at, kind: entry.kind, message: truncateText(String(entry.message), 160, ''), answered: entry.answered }))
    : []
  return JSON.stringify({ title: String(document.title || ''), alerts: alerts, dialogs: dialogs, probe: probe ? Number(probe.startedAt) || 0 : 0 })
})()`

/** Build a fixed page operation, rejecting unknown operations before any code runs. */
export function pageOperationScript(request: BrowserPageOperationRequest): string {
  switch (request.operation) {
    case 'install': return PROBE_INSTALL_SCRIPT
    case 'url': return 'JSON.stringify((globalThis.__dshGuestLocation && globalThis.__dshGuestLocation.href) || location.href)'
    case 'pulse': return PULSE_SCRIPT
    case 'fetch': return fetchScript(request.url, request.init)
    case 'text': return 'JSON.stringify((document.body ? document.body.innerText : "").indexOf(' + JSON.stringify(request.text) + ') !== -1)'
    case 'drag': return dragScript(request.from, request.to, request.steps)
    case 'upload': return uploadScript(request.target, request.file)
    case 'probe': {
      const methods: readonly BrowserProbeMethod[] = ['read', 'clear', 'settle', 'find', 'overlayAt', 'summary', 'scanRoots',
        'findText', 'hoverAt', 'setDialogPolicy', 'dialogStatus', 'setNetworkBodyCapture', 'networkCursor', 'dataSources', 'loginStatus', 'checkoutEvidence', 'locate']
      if (!methods.includes(request.method)) throw new Error('browser: unsupported fixed page operation')
      return probeCallScript(request.method, request.args)
    }
    default: throw new Error('browser: unsupported fixed page operation')
  }
}
