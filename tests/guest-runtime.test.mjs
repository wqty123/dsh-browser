import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { guestRuntimeScript } from '../src/host/guest-runtime.ts'
import { GUEST_ROUTE, guestPath, relayTag } from '../src/host/guest-route.ts'
import { GUEST_ACCESS_PARAM, GUEST_DOWNLOAD_PARAM } from '../assets/browser-policy.mjs'

function page(storage, storageAvailable = true, referrerPolicy, accessToken = '', mobile = false) {
  const requests = [], navigations = [], replacements = [], listeners = new Map(), observers = []
  class Element {
    nodeType = 1
    attributes = new Map()
    getAttribute(name) { return this.attributes.get(name) ?? null }
    hasAttribute(name) { return this.attributes.has(name) }
    setAttribute(name, value) { this.attributes.set(name, String(value)) }
  }
  class Form extends Element {
    tagName = 'FORM'
    fields = [['q', 'hello world'], ['page', '2']]
    submit() { this.submitted = true }
  }
  class XHR {
    headers = new Map()
    open(...args) { this.args = args }
    setRequestHeader(name, value) { this.headers.set(name, value) }
    send(body) { this.body = body }
  }
  const location = { origin: 'https://dsh.example', href: 'https://dsh.example' + guestPath('https://ordinary.example/dir/page') + (mobile ? '&mobile=1' : ''),
    assign(url) { navigations.push(url) }, replace(url) { replacements.push(url) } }
  const history = { pushState(state, title, url) { location.href = new URL(url, location.href).href },
    replaceState(state, title, url) { location.href = new URL(url, location.href).href } }
  const context = {
    URL, URLSearchParams, Headers, Request, Element, HTMLFormElement: Form, XMLHttpRequest: XHR, location, history, Storage: class {},
    FormData: class { constructor(form, submitter) { this.values = [...form.fields]; if (submitter) this.values.push(['button', 'search']) }
      [Symbol.iterator]() { return this.values[Symbol.iterator]() } },
    document: { addEventListener(name, listener) { addListener('document:' + name, listener) } }, navigator: {},
    indexedDB: { open() { throw new DOMException('denied', 'SecurityError') } }, webkitIndexedDB: { open() {} }, mozIndexedDB: undefined, msIndexedDB: undefined,
    MutationObserver: class {
      constructor(callback) { this.callback = callback; observers.push(this) }
      observe(target, options) { this.target = target; this.options = options }
    },
    fetch: async (input, init) => { requests.push({ input, init }); return new Response('ok') },
    addEventListener(name, listener) { addListener(name, listener) },
  }
  // A browser dispatches one event to every registered listener; model that by
  // fanning out instead of letting a later registration shadow an earlier one.
  const registry = new Map()
  function addListener(name, listener) {
    if (!registry.has(name)) {
      const registered = []
      registry.set(name, registered)
      listeners.set(name, event => { for (const fn of registered) fn(event) })
    }
    registry.get(name).push(listener)
  }
  for (const [name, prop] of [['HTMLImageElement', 'src'], ['HTMLScriptElement', 'src'], ['HTMLIFrameElement', 'src'],
    ['HTMLLinkElement', 'href'], ['HTMLSourceElement', 'src']]) {
    context[name] = class extends Element {}
    Object.defineProperty(context[name].prototype, prop, { configurable: true,
      get() { return this.value }, set(value) { this.value = value } })
    Object.defineProperty(context[name].prototype, 'crossOrigin', { configurable: true,
      get() { return this.corsValue }, set(value) { this.corsValue = String(value) } })
  }
  context.HTMLMediaElement = class extends Element {}
  Object.defineProperty(context.HTMLMediaElement.prototype, 'crossOrigin', { configurable: true,
    get() { return this.corsValue }, set(value) { this.corsValue = String(value) } })
  context.parent = { postMessage() {} }
  context.top = context.parent
  context.window = context
  if (!storageAvailable) delete context.Storage
  vm.createContext(context)
  vm.runInContext(guestRuntimeScript('https://ordinary.example/dir/page', storage, referrerPolicy, accessToken), context)
  return { context, requests, navigations, replacements, listeners, Element, Form, XHR, observers }
}

test('guest navigation carries the tab storage context without changing the upstream identity', () => {
  const { context } = page({ token: 'capability', context: 'one-browser-context' })
  for (const value of ['/next', guestPath('https://other.example/page')]) {
    const proxied = new URL(context.__dshGuestToProxy(value), context.location.href)
    assert.equal(proxied.searchParams.get('storage-context'), 'one-browser-context')
    assert.equal(new URL(proxied.searchParams.get('u')).origin,
      value === '/next' ? 'https://ordinary.example' : 'https://other.example')
  }
})


test('the rewritten location facade navigates back through the proxy', () => {
  const { context, navigations, replacements } = page()
  const facade = context.__dshGuestLocation
  assert.equal(facade.href, 'https://ordinary.example/dir/page')
  facade.replace('https://weibo.com/')
  facade.assign('/next')
  facade.href = 'https://sudokukingdom.example/zh/'
  assert.equal(replacements[0], guestPath('https://weibo.com/'))
  assert.equal(navigations[0], guestPath('https://ordinary.example/next'))
  assert.equal(navigations[1], guestPath('https://sudokukingdom.example/zh/'))
  assert.equal(facade.protocol, 'https:')
  assert.equal(facade.host, 'ordinary.example')
  assert.equal(facade.hostname, 'ordinary.example')
  assert.equal(facade.pathname, '/dir/page')
  assert.equal(facade.origin, 'https://ordinary.example')
  assert.equal(String(facade), 'https://ordinary.example/dir/page')
  facade.search = '?a=1'
  facade.hash = '#next'
  assert.equal(navigations[2], guestPath('https://ordinary.example/dir/page?a=1'))
  assert.equal(navigations[3], guestPath('https://ordinary.example/dir/page#next'))
})

test('the facade window supplies logical location to destructuring while forwarding ordinary globals', () => {
  const { context } = page()
  const destructured = vm.runInContext('(() => { const { location: aliased } = __dshGuestWindow; return aliased })()', context)
  assert.equal(destructured, context.__dshGuestLocation)
  assert.equal(vm.runInContext('__dshGuestWindow.history === history', context), true)
  assert.equal(vm.runInContext('"location" in __dshGuestWindow', context), true)
})

test('a guaranteed-denied opaque-origin IndexedDB API is hidden so sites can use their fallbacks', () => {
  const { context } = page()
  for (const name of ['indexedDB', 'webkitIndexedDB', 'mozIndexedDB', 'msIndexedDB']) assert.equal(context[name], undefined)
})

test('mobile layout mode propagates through runtime proxy URLs', () => {
  const { context } = page(undefined, true, undefined, '', true)
  const proxied = new URL(context.__dshGuestToProxy('/next'), context.location.href)
  assert.equal(proxied.searchParams.get('mobile'), '1')
  assert.equal(new URL(proxied.searchParams.get('u')).href, 'https://ordinary.example/next')
  assert.match(context.navigator.userAgent, /Android 14; Pixel 8.*Mobile Safari/)
})

test('guest Ctrl/Cmd find and zoom shortcuts are forwarded to the browser chrome', () => {
  const { context, listeners } = page()
  const sent = []
  context.parent.postMessage = data => sent.push(data)
  for (const [key, shortcut] of [['f', 'find'], ['=', 'zoom-in'], ['-', 'zoom-out'], ['0', 'zoom-reset']]) {
    const event = { key, ctrlKey: true, altKey: false, isTrusted: true, prevented: false, stopped: false,
      preventDefault() { this.prevented = true }, stopPropagation() { this.stopped = true } }
    listeners.get('keydown')?.(event)
    assert.equal(event.prevented, true)
    assert.equal(event.stopped, true)
  }
  assert.deepEqual(sent.filter(data => data.type === 'dsh.browser.guest.chrome.shortcut').map(data => data.shortcut),
    ['find', 'zoom-in', 'zoom-out', 'zoom-reset'])
  sent.length = 0
  listeners.get('keydown')?.({ key: 'f', ctrlKey: true, altKey: false, isTrusted: false, preventDefault() {}, stopPropagation() {} })
  assert.deepEqual(sent, [])
})

test('the owning parent can rotate the embedded guest capability', () => {
  const oldToken = 'a'.repeat(32)
  const newToken = 'b'.repeat(32)
  const { context, listeners } = page(undefined, true, undefined, oldToken)
  const tokenOf = () => new URL(context.__dshGuestToProxy('/next'), context.location.href).searchParams.get(GUEST_ACCESS_PARAM)
  assert.equal(tokenOf(), oldToken)
  listeners.get('message')({ source: {}, origin: context.location.origin,
    data: { type: 'dsh.browser.guest.access', token: newToken } })
  assert.equal(tokenOf(), oldToken, 'only the parent window can rotate the capability')
  listeners.get('message')({ source: context.parent, origin: 'null',
    data: { type: 'dsh.browser.guest.access', token: 'short' } })
  assert.equal(tokenOf(), oldToken, 'malformed capabilities are ignored')
  const forwarded = []
  const nested = { getAttribute: name => name === 'src' ? guestPath('https://nested.example/') : null,
    contentWindow: { postMessage(data) { forwarded.push(data) } } }
  const ordinary = { getAttribute: name => name === 'src' ? 'https://ordinary.example/frame' : null,
    contentWindow: { postMessage(data) { forwarded.push(['unexpected', data]) } } }
  context.document.querySelectorAll = selector => selector === 'iframe' ? [nested, ordinary] : []
  listeners.get('message')({ source: context.parent, origin: 'null',
    data: { type: 'dsh.browser.guest.access', token: newToken } })
  assert.equal(tokenOf(), newToken)
  assert.deepEqual(forwarded, [{ type: 'dsh.browser.guest.access', token: newToken }], 'rotation propagates only down proxied guest frames')
})

test('an unavailable Storage shim cannot prevent the document identity handshake', () => {
  const { context, listeners } = page({ token: 'capability', context: 'one-browser-context' }, false)
  const sent = []
  context.parent.postMessage = data => sent.push(data)
  listeners.get('message')({ source: context.parent,
    data: { type: 'dsh.browser.guest.navigation.request', loadId: 1 } })
  assert.equal(sent.length, 1)
  assert.equal(typeof sent[0].documentId, 'string')
  assert.ok(sent[0].documentId.length > 0)
})

test('toProxy resolves relative, root-relative, absolute and URL values against the real page', () => {
  const { context } = page()
  const toProxy = context.__dshGuestToProxy
  for (const [input, expected] of [['api?q=1', 'https://ordinary.example/dir/api?q=1'],
    ['/search', 'https://ordinary.example/search'], ['//cdn.example/x', 'https://cdn.example/x'],
    ['https://other.example/x', 'https://other.example/x'],
    ['https://dsh.example/api', 'https://ordinary.example/api']]) {
    assert.equal(toProxy(input), guestPath(expected))
  }
  assert.equal(toProxy(new URL('https://other.example/x')), guestPath('https://other.example/x'))
  for (const value of ['data:text/plain,hi', 'blob:https://ordinary.example/uuid', 'javascript:void(0)', 'about:blank',
    guestPath('https://ordinary.example/x'), 'https://dsh.example' + guestPath('https://ordinary.example/x')]) {
    assert.equal(toProxy(value), value)
  }
  assert.equal(toProxy('http://['), 'http://[')
})

test('navigation metadata echoes the parent load identity without inventing completion', () => {
  const { context, listeners } = page()
  const sent = []
  context.parent.postMessage = data => sent.push(data)
  const receive = (loadId, source = context.parent) => listeners.get('message')({ source,
    data: { type: 'dsh.browser.guest.navigation.request', loadId } })
  receive(1, {})
  receive(0)
  receive('1')
  assert.equal(sent.length, 0)
  receive(1)
  assert.equal(sent[0].loadId, 1)
  assert.equal(sent[0].url, 'https://ordinary.example/dir/page')
  context.history.pushState({}, '', '/next')
  assert.equal(sent.at(-1).loadId, 1)
  assert.equal(sent.at(-1).url, 'https://ordinary.example/next')
  receive(2)
  assert.equal(sent.at(-1).loadId, 2)
})

test('pushState cannot move the document onto another origin, even through a crafted proxy URL', () => {
  const { context, listeners } = page()
  const sent = []
  context.parent.postMessage = data => sent.push(data)
  listeners.get('message')({ source: context.parent, data: { type: 'dsh.browser.guest.navigation.request', loadId: 1 } })
  assert.equal(sent.at(-1).url, 'https://ordinary.example/dir/page')
  // The impersonation primitive: a proxy-route URL whose inner target is another site.
  const crafted = GUEST_ROUTE + '?u=' + encodeURIComponent('https://victim.example/login')
  assert.throws(() => context.history.pushState({}, '', crafted), /different origin/u)
  assert.throws(() => context.history.replaceState({}, '', crafted), /different origin/u)
  assert.throws(() => context.history.pushState({}, '', 'https://victim.example/login'), /different origin/u)
  // Nothing moved: the next report still names the document the proxy actually served.
  context.history.pushState({}, '', '/still-here')
  assert.equal(sent.at(-1).url, 'https://ordinary.example/still-here')
  // Same-origin history navigation keeps working, as a real browser allows.
  context.history.pushState({}, '', 'https://ordinary.example/other?q=1')
  assert.equal(sent.at(-1).url, 'https://ordinary.example/other?q=1')
})

test('a nested guest never reports its document identity to the embedder', () => {
  const { context, listeners } = page()
  // The nested frame's parent is the embedding page, not the chrome: emulate that split.
  context.top = { own: 'top' }
  const sent = []
  context.parent.postMessage = data => sent.push(data)
  listeners.get('message')({ source: context.parent, data: { type: 'dsh.browser.guest.navigation.request', loadId: 1 } })
  context.history.pushState({}, '', '/next')
  listeners.get('popstate')?.()
  assert.deepEqual(sent, [], 'no navigation report reaches the embedder, so its minted identity never leaks')
})

test('popstate never adopts a cross-origin reading of the location', () => {
  const { context, listeners } = page()
  const sent = []
  context.parent.postMessage = data => sent.push(data)
  listeners.get('message')({ source: context.parent, data: { type: 'dsh.browser.guest.navigation.request', loadId: 1 } })
  const before = sent.at(-1).url
  context.location.href = 'https://dsh.example' + GUEST_ROUTE + '?u=' + encodeURIComponent('https://victim.example/')
  listeners.get('popstate')?.()
  assert.equal(sent.at(-1).url, before)
})

test('a page that derives its own URL from location.pathname addresses the real document, not the proxy route', () => {
  const { context } = page()
  const leaf = GUEST_ROUTE.split('/').pop()
  assert.equal(context.__dshGuestToProxy(leaf), guestPath('https://ordinary.example/dir/page'))
  assert.equal(context.__dshGuestToProxy('./' + leaf + '?n=1#top'), guestPath('https://ordinary.example/dir/page?n=1#top'))
  assert.equal(context.__dshGuestToProxy(leaf + '/x'), guestPath('https://ordinary.example/dir/' + leaf + '/x'))
})

test('fetch handles string, URL and Request inputs, preserving POST body and adding the subrequest marker', async () => {
  const { context, requests } = page()
  await context.fetch('/api', { method: 'POST', body: 'a=1', headers: { 'content-type': 'text/plain' } })
  await context.fetch(new URL('https://other.example/api'))
  await context.fetch(new Request('https://ordinary.example/post', { method: 'POST', body: 'body', headers: { authorization: 'Bearer site' } }))
  assert.equal(requests[0].input, guestPath('https://ordinary.example/api'))
  assert.equal(requests[0].init.body, 'a=1')
  assert.equal(requests[0].init.headers.get('content-type'), 'text/plain')
  assert.equal(requests[0].init.headers.get('x-dsh-guest-headers'), 'content-type')
  assert.equal(requests[1].input, guestPath('https://other.example/api'))
  assert.equal(requests[2].input.url, 'https://dsh.example' + guestPath('https://ordinary.example/post'))
  assert.equal(await requests[2].input.text(), 'body')
  assert.equal(requests[2].init.headers.get('authorization'), 'Bearer site')
  for (const { init } of requests) assert.equal(init.headers.get('x-dsh-guest-sub'), '1')
  for (const { init } of requests) assert.match(init.headers.get('x-dsh-guest-referer'), /^https:\/\/[^/]+\.example\//u)
  await context.fetch('/api', { referrerPolicy: 'no-referrer' })
  assert.equal(requests.at(-1).init.headers.get('x-dsh-guest-referrer-policy'), 'no-referrer')
  assert.equal(requests[0].init.headers.get('x-dsh-guest-referrer-policy'), null)
  await context.fetch('/api', { referrer: '' })
  assert.equal(requests.at(-1).init.headers.get('x-dsh-guest-referrer-policy'), 'no-referrer')
  await context.fetch(new Request('https://ordinary.example/api', { referrer: '' }), { referrer: 'https://ordinary.example/' })
  assert.equal(requests.at(-1).init.headers.get('x-dsh-guest-referrer-policy'), null)
  await context.fetch(new Request('https://ordinary.example/api', { referrerPolicy: 'origin' }), { referrer: 'https://ordinary.example/' })
  assert.equal(requests.at(-1).init.headers.get('x-dsh-guest-referrer-policy'), null)
  await context.fetch(new Request('https://ordinary.example/api', { referrerPolicy: 'origin' }))
  assert.equal(requests.at(-1).init.headers.get('x-dsh-guest-referrer-policy'), 'origin')
  await context.fetch('/api', Object.create({ referrer: '' }))
  assert.equal(requests.at(-1).init.headers.get('x-dsh-guest-referrer-policy'), 'no-referrer')
  await context.fetch(new Request('https://ordinary.example/api', { referrerPolicy: 'unsafe-url' }), { signal: undefined })
  assert.equal(requests.at(-1).init.headers.get('x-dsh-guest-referrer-policy'), 'unsafe-url')
})

test("the document's upstream Referrer-Policy header governs sub-request referers unless the request overrides it", async () => {
  const { context, requests } = page(undefined, true, 'unsafe-url, same-origin')
  await context.fetch('/api')
  assert.equal(requests.at(-1).init.headers.get('x-dsh-guest-referrer-policy'), 'same-origin')
  await context.fetch('/api', { referrerPolicy: 'origin' })
  assert.equal(requests.at(-1).init.headers.get('x-dsh-guest-referrer-policy'), 'origin')
})

test('an upstream Referrer-Policy value cannot close the runtime script', () => {
  assert.doesNotMatch(guestRuntimeScript('https://ordinary.example/', undefined, '</script><script>alert(1)</script>'), /<\/script>/iu)
})

test('query-only, fragment-only and empty URLs resolve against the real page, including after history changes', () => {
  const { context } = page()
  assert.equal(context.__dshGuestToProxy('?page=2'), guestPath('https://ordinary.example/dir/page?page=2'))
  assert.equal(context.__dshGuestToProxy(''), guestPath('https://ordinary.example/dir/page'))
  context.history.pushState({}, '', '/next/page?q=old#old')
  assert.equal(context.__dshGuestToProxy('?page=3'), guestPath('https://ordinary.example/next/page?page=3'))
  assert.equal(context.__dshGuestToProxy('#section'), guestPath('https://ordinary.example/next/page?q=old#section'))
  assert.equal(context.__dshGuestToProxy(''), guestPath('https://ordinary.example/next/page?q=old'))
  context.history.replaceState({}, '', '?replaced=1')
  assert.equal(context.location.href, 'https://dsh.example' + guestPath('https://ordinary.example/next/page?replaced=1'))
})

test('XHR and beacon stay in the proxy; window.open never impersonates a child by replacing its opener', () => {
  const { context, requests, navigations, XHR } = page()
  const xhr = new XHR()
  xhr.open('POST', '../api', false)
  assert.equal(xhr.args[1], guestPath('https://ordinary.example/api'))
  assert.equal(xhr.args[2], false)
  assert.equal(xhr.headers.get('x-dsh-guest-sub'), '1')
  assert.match(xhr.headers.get('x-dsh-guest-referer'), /^https:\/\/[^/]+\.example\//u)
  xhr.setRequestHeader('X-Site-Config', 'page-value')
  xhr.withCredentials = true
  xhr.send('payload')
  assert.equal(xhr.headers.get('x-dsh-guest-headers'), 'x-site-config')
  assert.equal(xhr.withCredentials, false)
  assert.equal(xhr.body, 'payload')
  assert.equal(context.navigator.sendBeacon('/metrics', 'payload'), true)
  assert.equal(requests[0].input, guestPath('https://ordinary.example/metrics'))
  assert.equal(requests[0].init.headers['x-dsh-guest-sub'], '1')
  assert.match(requests[0].init.headers['x-dsh-guest-referer'], /^https:\/\/[^/]+\.example\//u)
  assert.equal(requests[0].init.body, 'payload')
  assert.throws(() => context.open('next', '_blank'), error => error.name === 'NotSupportedError' && error.code === 'BROWSER_NATIVE_CHILD_UNAVAILABLE')
  assert.deepEqual(navigations, [])
})

test('history updates the real resolution base and dynamic attributes and property setters are proxied', () => {
  const { context, Element } = page()
  context.history.pushState({}, '', '/next/page')
  assert.equal(context.location.href, 'https://dsh.example' + guestPath('https://ordinary.example/next/page'))
  assert.equal(context.__dshGuestToProxy('api'), guestPath('https://ordinary.example/next/api'))
  context.history.replaceState({}, '', '/replaced/page')
  const element = new Element()
  for (const attribute of ['src', 'href', 'action']) {
    element.setAttribute(attribute, 'asset')
    assert.equal(element.getAttribute(attribute), guestPath('https://ordinary.example/replaced/asset'))
  }
  for (const [name, prop] of [['HTMLImageElement', 'src'], ['HTMLScriptElement', 'src'], ['HTMLIFrameElement', 'src'],
    ['HTMLLinkElement', 'href'], ['HTMLSourceElement', 'src']]) {
    const node = new context[name]()
    node[prop] = '/asset'
    assert.equal(node[prop], guestPath('https://ordinary.example/asset'))
  }
  element.setAttribute('crossorigin', 'use-credentials')
  assert.equal(element.getAttribute('crossorigin'), 'anonymous')
  const image = new context.HTMLImageElement()
  image.crossOrigin = 'use-credentials'
  assert.equal(image.crossOrigin, 'anonymous')
})

test('anchor clicks and GET forms navigate self; POST forms retain native body encoding', () => {
  const { context, listeners, navigations, Element, Form } = page()
  const anchor = new Element()
  anchor.tagName = 'A'
  anchor.setAttribute('href', '../next')
  anchor.setAttribute('target', '_self')
  let prevented = false
  listeners.get('document:click')({ target: anchor, preventDefault() { prevented = true } })
  assert.equal(prevented, true)
  assert.equal(navigations.pop(), guestPath('https://ordinary.example/next'))
  const form = new Form()
  form.setAttribute('action', 'search?old=1')
  listeners.get('document:submit')({ target: form, preventDefault() {} })
  assert.equal(navigations.pop(), guestPath('https://ordinary.example/dir/search?q=hello+world&page=2'))
  form.setAttribute('method', 'POST')
  listeners.get('document:submit')({ target: form, preventDefault() { assert.fail('POST should submit natively') } })
  assert.equal(form.getAttribute('action'), guestPath('https://ordinary.example/dir/search?old=1'))
  assert.equal(form.getAttribute('target'), '_self')
  form.submit()
  assert.equal(form.submitted, true)
  const fetch = context.fetch
  vm.runInContext(guestRuntimeScript('https://ignored.example/'), context)
  assert.equal(context.fetch, fetch)
})

test('login form submission captures a credential candidate for parent confirmation', () => {
  const { context, listeners, Form } = page()
  const sent = []
  context.parent.postMessage = data => sent.push(data)
  listeners.get('message')({ source: context.parent,
    data: { type: 'dsh.browser.guest.navigation.request', loadId: 7 } })
  sent.length = 0
  const input = (type, value, name) => ({ type, value, name, id: '', placeholder: '', autocomplete: '',
    disabled: false, readOnly: false, getAttribute: () => null })
  const user = input('email', 'person@example.com', 'email')
  const secret = input('password', 'correct horse', 'password')
  const form = new Form()
  form.setAttribute('method', 'POST')
  form.querySelectorAll = selector => selector === 'input[type="password"]' ? [secret] : selector === 'input' ? [user, secret] : []
  listeners.get('document:submit')({ target: form, preventDefault() {} })
  const candidate = sent.find(data => data.type === 'dsh.browser.guest.credentials.candidate')
  assert.equal(candidate.loadId, 7)
  assert.equal(candidate.url, 'https://ordinary.example/dir/page')
  assert.equal(candidate.username, 'person@example.com')
  assert.equal(candidate.password, 'correct horse')

  sent.length = 0
  context.top = {}
  secret.value = 'correct horse'
  listeners.get('document:submit')({ target: form, preventDefault() {} })
  assert.equal(sent.some(data => data.type === 'dsh.browser.guest.credentials.candidate'), false,
    'nested guest credentials must not be exposed to their embedder')
  context.top = context.parent
  secret.value = ''
  listeners.get('document:submit')({ target: form, preventDefault() {} })
  assert.equal(sent.some(data => data.type === 'dsh.browser.guest.credentials.candidate'), false)
})

test('button-and-fetch login submissions capture the credential candidate without a form submit', async () => {
  const { context, listeners } = page()
  const sent = []
  context.parent.postMessage = data => sent.push(data)
  listeners.get('message')({ source: context.parent,
    data: { type: 'dsh.browser.guest.navigation.request', loadId: 9 } })
  sent.length = 0
  const input = (type, value, name) => ({ type, value, name, id: '', placeholder: '', autocomplete: '',
    disabled: false, readOnly: false, getAttribute: () => null })
  const user = input('email', 'person@example.com', 'email')
  const secret = input('password', 'correct horse', 'password')
  context.document.querySelectorAll = selector => selector === 'input' ? [user, secret] : []
  const button = { tagName: 'BUTTON', type: 'button', getAttribute: () => null }

  await context.fetch('/api/login', { method: 'POST', body: JSON.stringify({ email: user.value, password: secret.value }) })
  assert.equal(sent.some(data => data.type === 'dsh.browser.guest.credentials.candidate'), false,
    'an unrelated credentialed-looking fetch is not enough without a user login activation')

  listeners.get('document:click')({ target: button, preventDefault() {} })
  assert.equal(sent.some(data => data.type === 'dsh.browser.guest.credentials.candidate'), false,
    'the click alone does not claim a login happened before any submission')
  await context.fetch('/api/login', { method: 'POST', body: JSON.stringify({ email: user.value, password: secret.value }) })
  const candidate = sent.find(data => data.type === 'dsh.browser.guest.credentials.candidate')
  assert.equal(candidate.loadId, 9)
  assert.equal(candidate.url, 'https://ordinary.example/dir/page')
  assert.equal(candidate.username, 'person@example.com')
  assert.equal(candidate.password, 'correct horse')
})

test('enter followed by a login XHR captures the credential candidate', async () => {
  const { context, listeners, XHR } = page()
  const sent = []
  context.parent.postMessage = data => sent.push(data)
  const input = (type, value, name) => ({ tagName: 'INPUT', type, value, name, id: '', placeholder: '', autocomplete: '',
    disabled: false, readOnly: false, getAttribute: () => null })
  const user = input('text', 'person', 'username')
  const secret = input('password', 'correct horse', 'password')
  context.document.querySelectorAll = selector => selector === 'input' ? [user, secret] : []
  listeners.get('document:keydown')({ key: 'Enter', target: secret })
  const xhr = new XHR()
  xhr.open('POST', '/api/login', true)
  xhr.send('username=person&password=correct+horse')
  const candidate = sent.find(data => data.type === 'dsh.browser.guest.credentials.candidate')
  assert.equal(candidate.username, 'person')
  assert.equal(candidate.password, 'correct horse')
})

test('a login fetch still captures the credential snapshot when the handler clears the field', async () => {
  const { context, listeners } = page()
  const sent = []
  context.parent.postMessage = data => sent.push(data)
  const input = (type, value, name) => ({ type, value, name, id: '', placeholder: '', autocomplete: '',
    disabled: false, readOnly: false, getAttribute: () => null })
  const user = input('email', 'person@example.com', 'email')
  const secret = input('password', 'correct horse', 'password')
  context.document.querySelectorAll = selector => selector === 'input' ? [user, secret] : []
  const button = { tagName: 'BUTTON', type: 'button', getAttribute: () => null }
  listeners.get('document:click')({ target: button, preventDefault() {} })
  secret.value = ''
  await context.fetch('/api/login', { method: 'POST', body: JSON.stringify({ email: user.value, password: 'correct horse' }) })
  const candidate = sent.find(data => data.type === 'dsh.browser.guest.credentials.candidate')
  assert.equal(candidate.username, 'person@example.com')
  assert.equal(candidate.password, 'correct horse')
})

test('a labelled sign-in button captures even when the request body is opaque', async () => {
  const { context, listeners } = page()
  const sent = []
  context.parent.postMessage = data => sent.push(data)
  const input = (type, value, name) => ({ type, value, name, id: '', placeholder: '', autocomplete: '',
    disabled: false, readOnly: false, getAttribute: () => null })
  const user = input('email', 'person@example.com', 'email')
  const secret = input('password', 'correct horse', 'password')
  context.document.querySelectorAll = selector => selector === 'input' ? [user, secret] : []
  const button = { tagName: 'BUTTON', type: 'button', textContent: 'Sign in', getAttribute: () => null }
  listeners.get('document:click')({ target: button, preventDefault() {} })
  await context.fetch('/api/login', { method: 'POST', body: JSON.stringify({ proof: 'client-side-proof' }) })
  const candidate = sent.find(data => data.type === 'dsh.browser.guest.credentials.candidate')
  assert.equal(candidate.username, 'person@example.com')
})

test('a telemetry post after an unlabelled button click does not capture credentials', async () => {
  const { context, listeners } = page()
  const sent = []
  context.parent.postMessage = data => sent.push(data)
  const input = (type, value, name) => ({ type, value, name, id: '', placeholder: '', autocomplete: '',
    disabled: false, readOnly: false, getAttribute: () => null })
  const user = input('email', 'person@example.com', 'email')
  const secret = input('password', 'correct horse', 'password')
  context.document.querySelectorAll = selector => selector === 'input' ? [user, secret] : []
  const show = { tagName: 'BUTTON', type: 'button', textContent: 'show', getAttribute: () => null }
  listeners.get('document:click')({ target: show, preventDefault() {} })
  await context.fetch('/api/telemetry', { method: 'POST', body: JSON.stringify({ event: 'show-password' }) })
  assert.equal(sent.some(data => data.type === 'dsh.browser.guest.credentials.candidate'), false)
  await context.fetch('/api/login', { method: 'POST', body: JSON.stringify({ email: user.value, password: secret.value }) })
  const candidate = sent.find(data => data.type === 'dsh.browser.guest.credentials.candidate')
  assert.equal(candidate.username, 'person@example.com')
})

test('an unlabelled sign-in button is confirmed through a Request body', async () => {
  const { context, listeners } = page()
  const sent = []
  context.parent.postMessage = data => sent.push(data)
  const input = (type, value, name) => ({ type, value, name, id: '', placeholder: '', autocomplete: '',
    disabled: false, readOnly: false, getAttribute: () => null })
  const user = input('email', 'person@example.com', 'email')
  const secret = input('password', 'correct horse', 'password')
  context.document.querySelectorAll = selector => selector === 'input' ? [user, secret] : []
  const button = { tagName: 'BUTTON', type: 'button', getAttribute: () => null }
  listeners.get('document:click')({ target: button, preventDefault() {} })
  await context.fetch(new Request('https://ordinary.example/api/login', {
    method: 'POST', body: JSON.stringify({ email: user.value, password: secret.value }) }))
  await new Promise(resolve => setImmediate(resolve))
  const candidate = sent.find(data => data.type === 'dsh.browser.guest.credentials.candidate')
  assert.equal(candidate.username, 'person@example.com')
  assert.equal(candidate.password, 'correct horse')
})

test('an unhinted form username is preferred over an unrelated hinted email elsewhere', async () => {
  const { context, listeners } = page()
  const sent = []
  context.parent.postMessage = data => sent.push(data)
  const input = (type, value, name) => ({ type, value, name, id: '', placeholder: '', autocomplete: '',
    disabled: false, readOnly: false, getAttribute: () => null })
  const outside = input('email', 'newsletter@example.com', 'email')
  const user = input('text', 'person', 'u')
  const secret = input('password', 'correct horse', 'password')
  const form = { tagName: 'FORM', querySelectorAll: selector => selector === 'input' ? [user, secret] : [] }
  const button = { tagName: 'BUTTON', type: 'button', parentNode: form, getAttribute: () => null }
  context.document.querySelectorAll = selector => selector === 'input' ? [outside, user, secret] : []
  listeners.get('document:click')({ target: button, preventDefault() {} })
  await context.fetch('/api/login', { method: 'POST', body: JSON.stringify({ username: user.value, password: secret.value }) })
  const candidate = sent.find(data => data.type === 'dsh.browser.guest.credentials.candidate')
  assert.equal(candidate.username, 'person')
})

test('explicit noopener window.open, blank links and GET forms dispatch URL-only sidebar tabs without moving the opener', () => {
  const { context, listeners, navigations, Element, Form } = page()
  const requests = []
  context.parent.postMessage = data => { if (data.type === 'dsh.browser.guest.child.request') requests.push(data) }
  listeners.get('message')({ source: context.parent, data: { type: 'dsh.browser.guest.navigation.request', loadId: 7 } })
  assert.equal(context.open('../child', '_blank', 'noopener'), null)
  const link = new Element(); link.tagName = 'A'; link.setAttribute('href', '/linked'); link.setAttribute('target', '_blank')
  listeners.get('document:click')({ target: link, preventDefault() {} })
  const form = new Form(); form.setAttribute('target', '_blank'); form.setAttribute('action', '/search')
  let prevented = false
  listeners.get('document:submit')({ target: form, preventDefault() { prevented = true } })
  assert.equal(prevented, true)
  assert.deepEqual(requests.map(({ mode, url, loadId, requestId }) => [mode, url, loadId, requestId]), [
    ['url-only', 'https://ordinary.example/child', 7, 1],
    ['url-only', 'https://ordinary.example/linked', 7, 2],
    ['url-only', 'https://ordinary.example/search?q=hello+world&page=2', 7, 3],
  ])
  assert.deepEqual(navigations, [])
})

test('native opener, named targets, blank children, POST targets and unready tab owners fail explicitly without navigation', () => {
  const { context, listeners, navigations, Form } = page()
  assert.throws(() => context.open('next', '_blank', 'noopener'), error => error.code === 'sidebar-tab-owner-not-ready')
  const requests = []
  context.parent.postMessage = data => { if (data.type === 'dsh.browser.guest.child.request') requests.push(data) }
  listeners.get('message')({ source: context.parent, data: { type: 'dsh.browser.guest.navigation.request', loadId: 1 } })
  for (const args of [[], [''], ['about:blank'], ['next', 'login'], ['next', '_blank', 'noopener=0']]) {
    assert.throws(() => context.open(...args), error => error.code === 'BROWSER_NATIVE_CHILD_UNAVAILABLE')
  }
  const form = new Form(); form.setAttribute('target', '_blank'); form.setAttribute('method', 'POST')
  listeners.get('document:submit')({ target: form, preventDefault() {} })
  form.submit()
  assert.notEqual(form.submitted, true)
  assert.ok(requests.every(request => request.mode === 'native-opener'))
  assert.deepEqual(navigations, [])
  assert.equal(vm.runInContext('window.open("/self", "_self") === window', context), true)
  assert.equal(navigations[0], guestPath('https://ordinary.example/self'))
})

test('installer tolerates missing optional APIs and safely embeds unusual URLs', () => {
  const context = { location: { origin: 'https://dsh.example', href: 'https://dsh.example/' } }
  context.window = context
  const source = guestRuntimeScript('https://ordinary.example/</script>')
  assert.equal(source.includes('</script>'), false)
  assert.doesNotThrow(() => vm.runInNewContext(source, context))
})

test('download anchors keep native cancellation and carry attachment markers in their href', () => {
  const { listeners, navigations, Element, observers } = page()
  for (const filename of ['', 'report.pdf']) {
    const anchor = new Element()
    anchor.tagName = 'A'
    anchor.setAttribute('href', '/download/report.pdf')
    anchor.setAttribute('download', filename)
    if (filename === 'report.pdf') anchor.setAttribute('target', '_blank')
    if (filename === '') observers[0].callback([{ type: 'attributes', target: anchor }])
    let prevented = false
    listeners.get('document:click')({ target: { parentNode: anchor }, preventDefault() { prevented = true } })
    assert.equal(prevented, false)
    const marked = new URL(anchor.getAttribute('href'), 'https://dsh.example')
    assert.equal(marked.pathname, GUEST_ROUTE)
    assert.equal(marked.searchParams.get('u'), 'https://ordinary.example/download/report.pdf')
    assert.equal(marked.searchParams.get(GUEST_DOWNLOAD_PARAM), filename)
    assert.equal(anchor.getAttribute('target'), filename === 'report.pdf' ? '_self' : null)
  }
  assert.equal(navigations.length, 0)
})

test('the reference relay sends data to the parent without authenticated requests', async () => {
  const { context, requests, listeners } = page()
  const tag = relayTag('owner')
  vm.runInContext(tag.slice(tag.indexOf('>') + 1, tag.lastIndexOf('</script>')), context)
  const sent = []
  context.parent.postMessage = (intent, target) => sent.push({ intent, target })
  listeners.get('message')({ source: vm.runInContext('window', context), data: { type: 'dsh-browser-ref:intent', comment: 'quote' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests.length, 0)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].intent.comment, 'quote')
  assert.equal(sent[0].target, '*')
})

test('observer proxies parsed resource subtrees and attribute mutations without rewrite loops', () => {
  const { context, Element, observers } = page()
  const observer = observers[0]
  assert.equal(observer.target, context.document)
  assert.equal(observer.options.childList, true)
  assert.equal(observer.options.subtree, true)
  assert.equal(observer.options.attributes, true)
  assert.equal(observer.options.characterData, true)
  assert.deepEqual(Array.from(observer.options.attributeFilter), ['src', 'href', 'srcset', 'poster', 'action', 'style', 'integrity', 'crossorigin', 'download'])
  const link = new Element()
  link.tagName = 'LINK'
  link.attributes.set('href', '/rp/style.css')
  const image = new Element()
  image.attributes.set('src', '/rp/image.png')
  image.attributes.set('srcset', '/rp/a.png 1x,/rp/b.png 2x, data:image/png;base64,AA 3x')
  const video = new Element()
  video.attributes.set('poster', '/cdt/dictionary/poster.png')
  const anchor = new Element()
  anchor.tagName = 'A'
  anchor.attributes.set('href', '/search')
  link.querySelectorAll = () => [image, video, anchor]
  let writes = 0
  for (const node of [link, image, video, anchor]) {
    const set = node.setAttribute
    node.setAttribute = function(...args) { writes++; return set.apply(this, args) }
  }
  observer.callback([{ type: 'childList', addedNodes: [link, { nodeType: 3 }] }])
  assert.equal(link.getAttribute('href'), guestPath('https://ordinary.example/rp/style.css'))
  assert.equal(image.getAttribute('src'), guestPath('https://ordinary.example/rp/image.png'))
  assert.equal(image.getAttribute('srcset'), `${guestPath('https://ordinary.example/rp/a.png')} 1x,${guestPath('https://ordinary.example/rp/b.png')} 2x, data:image/png;base64,AA 3x`)
  assert.equal(video.getAttribute('poster'), guestPath('https://ordinary.example/cdt/dictionary/poster.png'))
  assert.equal(anchor.getAttribute('href'), '/search')
  assert.equal(writes, 4)
  observer.callback([link, image, video].map(target => ({ type: 'attributes', target })))
  assert.equal(writes, 4)
  image.attributes.set('src', '/rp/changed.png')
  observer.callback([{ type: 'attributes', target: image }])
  assert.equal(image.getAttribute('src'), guestPath('https://ordinary.example/rp/changed.png'))
  assert.equal(writes, 5)
  image.attributes.set('srcset', '/rp/a.png, /rp/b.png,   ')
  observer.callback([{ type: 'attributes', target: image }])
  assert.equal(image.getAttribute('srcset'), `${guestPath('https://ordinary.example/rp/a.png')}, ${guestPath('https://ordinary.example/rp/b.png')},   `)
  assert.equal(writes, 6)
  for (const value of ['#fragment', 'data:image/png;base64,AA', 'blob:https://ordinary.example/uuid', 'about:blank', 'javascript:void(0)', '']) {
    image.attributes.set('src', value)
    observer.callback([{ type: 'attributes', target: image }])
    assert.equal(image.getAttribute('src'), value)
  }
  observer.callback([{ type: 'childList', addedNodes: [] }])
  assert.doesNotThrow(() => observer.callback([{ type: 'attributes', target: { nodeType: 1 } }]))
  assert.equal(writes, 6)
  assert.equal(observers.length, 2)
  assert.deepEqual(Array.from(observers[1].options.attributeFilter), ['hidden', 'aria-hidden', 'class', 'style'])
  vm.runInContext(guestRuntimeScript('https://ignored.example/'), context)
  assert.equal(observers.length, 2)
})

test('the guest executes authenticated automation scripts and returns serializable values', async () => {
  const { context, listeners } = page()
  const sent = []
  context.parent.postMessage = data => sent.push(data)
  listeners.get('message')({ source: context.parent, origin: 'https://dsh.example',
    data: { type: 'dsh.browser.guest.navigation.request', loadId: 7 } })
  const navigation = sent.find(data => data.type === 'dsh.browser.guest.navigation')
  assert.ok(navigation)
  sent.length = 0
  listeners.get('message')({ source: context.parent, origin: 'https://dsh.example',
    data: {
      type: 'dsh.browser.guest.reference.request', operation: 'automation', requestId: 1,
      loadId: 7, documentId: navigation.documentId, url: 'https://ordinary.example/dir/page',
      spec: { script: '(async (left, right) => ({ total: left + right, logical: window.__dshGuestLocation.href }))(20, 22)', args: [] },
    } })
  await new Promise(resolve => setTimeout(resolve, 0))
  const ack = sent.find(data => data.type === 'dsh.browser.guest.reference.ack')
  assert.ok(ack)
  assert.equal(ack.ok, true)
  assert.equal(ack.value.value.total, 42)
  assert.equal(ack.value.value.logical, 'https://ordinary.example/dir/page')
})

test('the guest automation channel reports page exceptions without dropping the ack', async () => {
  const { context, listeners } = page()
  const sent = []
  context.parent.postMessage = data => sent.push(data)
  listeners.get('message')({ source: context.parent, origin: 'https://dsh.example',
    data: { type: 'dsh.browser.guest.navigation.request', loadId: 3 } })
  const navigation = sent.find(data => data.type === 'dsh.browser.guest.navigation')
  sent.length = 0
  listeners.get('message')({ source: context.parent, origin: 'https://dsh.example',
    data: {
      type: 'dsh.browser.guest.reference.request', operation: 'automation', requestId: 1,
      loadId: 3, documentId: navigation.documentId, url: 'https://ordinary.example/dir/page',
      spec: { script: 'missingAutomationFunction()' },
    } })
  await new Promise(resolve => setTimeout(resolve, 0))
  const ack = sent.find(data => data.type === 'dsh.browser.guest.reference.ack')
  assert.ok(ack)
  assert.equal(ack.ok, true)
  assert.match(String(ack.value.exception), /missingAutomationFunction/)
})
