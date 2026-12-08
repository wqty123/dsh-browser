import vm from 'node:vm'

import { PROBE_INSTALL_SCRIPT } from '../../lib/browser/page-probe.js'

/** A page just complete enough for the probe: no real DOM, but the same entry points. */
export function makePage(overrides = {}) {
  const dispatched = []
  const element = {
    tagName: 'DIV',
    innerText: 'Agree and continue',
    textContent: 'Agree and continue',
    childNodes: [{ nodeType: 3, textContent: 'Agree and continue' }],
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 20 }),
    dispatchEvent: event => { dispatched.push(event.type); return true },
    querySelectorAll: () => [],
    parentElement: null,
  }
  const sandbox = {
    console: { log: () => {}, info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    document: {
      readyState: 'complete',
      documentElement: {},
      body: { innerText: 'hello world' },
      elementFromPoint: () => element,
      querySelector: () => null,
      querySelectorAll: selector => selector === '#missing' ? [] : [element],
      evaluate: () => ({ singleNodeValue: null }),
      _listeners: {},
      addEventListener(type, listener) { (this._listeners[type] ??= []).push(listener) },
      removeEventListener(type, listener) { this._listeners[type] = (this._listeners[type] ?? []).filter(item => item !== listener) },
    },
    getComputedStyle: () => ({ position: 'static', zIndex: '0' }),
    performance: { timeOrigin: Date.now() },
    URL,
    location: { href: 'https://fixture.test/' },
    MutationObserver: class { observe() {} },
    PointerEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init || {}) } },
    MouseEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init || {}) } },
    fetch: async () => ({ status: 200 }),
    alert: () => 'native-alert',
    confirm: () => 'native-confirm',
    prompt: () => 'native-prompt',
    ...overrides,
  }
  sandbox.globalThis = sandbox
  sandbox.dispatched = dispatched
  return sandbox
}

/** Install the probe in a fresh page and return the page plus its probe object. */
export function install(overrides = {}) {
  const page = makePage(overrides)
  vm.runInNewContext(PROBE_INSTALL_SCRIPT, page, { filename: 'page-probe.js' })
  return { page, probe: page.__dshProbe }
}
