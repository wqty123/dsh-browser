import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import {
  STABILITY_DATA_URL_PREFIX,
  STABILITY_PROCEED_HASH,
  externalProtocolKind,
  isPrivateIntranetUrl,
  routePopupOpen,
  stabilityActionFromUrl,
} from '../src/browser-electron/host-stability.ts'
import { ElectronStabilityRuntime } from '../src/browser-electron/host-stability-runtime.ts'

class FakeWindow extends EventEmitter {
  constructor() {
    super()
    this.webContents = undefined
    this.closed = false
  }

  close() {
    this.closed = true
    this.emit('closed')
  }
}

class FakeContents extends EventEmitter {
  constructor(id = 1) {
    super()
    this.id = id
    this.url = 'https://example.test/start'
    this.loads = []
    this.destroyed = false
    this.forceCrashed = 0
    this.beforeUnload = false
    this.openHandler = undefined
  }

  getURL() {
    return this.url
  }

  loadURL(url) {
    this.loads.push(url)
    this.url = url
    return Promise.resolve()
  }

  close(options = {}) {
    if (this.beforeUnload && options.waitForBeforeUnload === true) {
      const event = {
        prevented: false,
        preventDefault() { this.prevented = true },
      }
      this.emit('will-prevent-unload', event)
      if (!event.prevented) return
    }
    this.destroyed = true
    this.emit('destroyed')
  }

  isDestroyed() {
    return this.destroyed
  }

  executeJavaScript() {
    return Promise.resolve(this.beforeUnloadProbeResult === true)
  }

  forcefullyCrashRenderer() {
    this.forceCrashed += 1
    this.emit('render-process-gone', {}, { reason: 'crashed' })
  }

  setWindowOpenHandler(handler) {
    this.openHandler = handler
  }
}

function harness(options = {}) {
  const actions = []
  const closedTabs = []
  const opened = []
  const syncChoices = [...(options.syncChoices ?? [0])]
  const asyncChoices = [...(options.asyncChoices ?? [0])]
  const syncDialogs = []
  const asyncDialogs = []
  const runtime = new ElectronStabilityRuntime({
    dialog: {
      showMessageBoxSync(_window, dialogOptions) {
        syncDialogs.push(dialogOptions)
        return syncChoices.shift() ?? 1
      },
      showMessageBox(_window, dialogOptions) {
        asyncDialogs.push(dialogOptions)
        return Promise.resolve({ response: asyncChoices.shift() ?? 1 })
      },
    },
    shell: {
      openExternal(url) {
        opened.push(url)
        return Promise.resolve()
      },
    },
    sendUserAction(action) {
      actions.push(action)
    },
    interactiveTabClosed(windowId, viewId, url) {
      closedTabs.push({ windowId, viewId, url })
    },
  })
  const contents = new FakeContents(options.id ?? 1)
  const parentWindow = new FakeWindow()
  const context = {
    contents,
    parentWindow,
    windowId: options.windowId ?? 'session-a',
    sharedWindow: options.sharedWindow ?? false,
  }
  runtime.attach(contents, context)
  return { runtime, contents, parentWindow, context, actions, closedTabs, opened, syncDialogs, asyncDialogs }
}

function decodeDataPage(url) {
  assert.ok(url.startsWith(STABILITY_DATA_URL_PREFIX), url)
  return decodeURIComponent(url.slice(STABILITY_DATA_URL_PREFIX.length))
}

test('main-frame load failures render a retry page and ERR_ABORTED is ignored', () => {
  const { contents } = harness()
  contents.emit('did-fail-load', {}, -3, 'net::ERR_ABORTED', 'https://example.test/stop', true)
  assert.deepEqual(contents.loads, [])

  contents.emit('did-fail-load', {}, -105, 'net::ERR_NAME_NOT_RESOLVED', 'https://missing.example.test/', true)
  assert.equal(contents.loads.length, 1)
  const page = decodeDataPage(contents.loads[0])
  assert.match(page, /This page could not be loaded/)
  assert.match(page, /site could not be found/)
  assert.match(page, /#dsh-stability-retry/)
  assert.match(page, /https:\/\/missing\.example\.test\//)

  contents.emit('did-fail-load', {}, -105, 'net::ERR_NAME_NOT_RESOLVED', 'https://frame.example.test/', false)
  assert.equal(contents.loads.length, 1)

  const recovery = contents.loads.at(-1)
  contents.emit('did-navigate-in-page', {}, recovery + '#dsh-stability-retry', true)
  assert.equal(contents.loads.at(-1), 'https://missing.example.test/')

  const entityUrl = 'https://missing.example.test/?q=%26lt%3B'
  contents.emit('did-fail-load', {}, -105, 'net::ERR_NAME_NOT_RESOLVED', entityUrl, true)
  const entityRecovery = contents.loads.at(-1)
  contents.emit('did-navigate-in-page', {}, entityRecovery + '#dsh-stability-retry', true)
  assert.equal(contents.loads.at(-1), entityUrl)
})

test('private certificate failures offer a session-scoped proceed path', () => {
  const { runtime, contents } = harness()
  const failed = 'https://192.168.1.10/admin'
  contents.emit('did-fail-load', {}, -202, 'net::ERR_CERT_AUTHORITY_INVALID', failed, true)
  const warningUrl = contents.loads.at(-1)
  const page = decodeDataPage(warningUrl)
  assert.match(page, /untrusted certificate/)
  assert.match(page, /this session only/)
  assert.equal(stabilityActionFromUrl(warningUrl + STABILITY_PROCEED_HASH), 'proceed')

  contents.emit('did-navigate-in-page', {}, warningUrl + STABILITY_PROCEED_HASH, true)
  assert.equal(contents.loads.at(-1), failed)

  let prevented = false
  let trusted
  runtime.handleCertificateError(
    { preventDefault() { prevented = true } },
    contents,
    failed,
    'net::ERR_CERT_AUTHORITY_INVALID',
    value => { trusted = value },
    true,
  )
  assert.equal(prevented, true)
  assert.equal(trusted, true)
})

test('public certificate failures render an error without a proceed action', () => {
  const { contents } = harness()
  contents.emit('did-fail-load', {}, -202, 'net::ERR_CERT_AUTHORITY_INVALID', 'https://public.example.test/', true)
  const page = decodeDataPage(contents.loads.at(-1))
  assert.match(page, /secure connection could not be verified/)
  assert.doesNotMatch(page, /this session only/)
  assert.doesNotMatch(page, /#dsh-stability-proceed/)
})

test('beforeunload asks natively and Stay leaves the tab model untouched', () => {
  const { runtime, contents, actions, closedTabs, syncDialogs } = harness({ syncChoices: [1, 0] })
  contents.beforeUnload = true
  assert.equal(runtime.closeInteractively(contents, 'session-a', 'view-a'), true)
  assert.equal(contents.destroyed, false)
  assert.deepEqual(actions, [])
  assert.equal(syncDialogs.length, 1)
  assert.equal(syncDialogs[0].message, 'Leave site?')
  assert.equal(syncDialogs[0].detail, 'Changes you made may not be saved.')
  assert.deepEqual(closedTabs, [])

  assert.equal(runtime.closeInteractively(contents, 'session-a', 'view-a'), true)
  assert.equal(contents.destroyed, true)
  assert.deepEqual(actions, [{ type: 'closeTab', windowId: 'session-a', viewId: 'view-a' }])
  assert.deepEqual(closedTabs, [{ windowId: 'session-a', viewId: 'view-a', url: 'https://example.test/start' }])
})

test('renderer crashes render inline reload recovery and unresponsive pages are crashed once', () => {
  const { contents } = harness()
  contents.emit('render-process-gone', {}, { reason: 'crashed' })
  const page = decodeDataPage(contents.loads.at(-1))
  assert.match(page, /This tab crashed/)
  assert.match(page, /Reload/)
  assert.equal(contents.loads.length, 1)

  contents.url = 'https://example.test/hung'
  contents.emit('unresponsive')
  assert.equal(contents.forceCrashed, 1)
  assert.equal(contents.loads.length, 2)
  contents.emit('unresponsive')
  assert.equal(contents.forceCrashed, 1)
})

test('ordinary links stay tabs while explicit and OAuth popups are bounded native children', () => {
  const { runtime, contents, context, actions } = harness()
  const normal = runtime.handleWindowOpen({ url: 'https://example.test/next', features: '' }, context)
  assert.equal(normal.action, 'deny')
  assert.deepEqual(actions.at(-1), { type: 'newTab', windowId: 'session-a', url: 'https://example.test/next' })

  const sized = runtime.handleWindowOpen({ url: 'https://example.test/popup', features: 'width=2000,height=100,popup=yes' }, context)
  assert.equal(sized.action, 'allow')
  assert.equal(sized.outlivesOpener, false)
  assert.equal(sized.overrideBrowserWindowOptions.width, 1400)
  assert.equal(sized.overrideBrowserWindowOptions.height, 320)
  assert.equal(sized.overrideBrowserWindowOptions.parent, context.parentWindow)

  actions.length = 0
  const oauth = runtime.handleWindowOpen({ url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x', features: '' }, context)
  assert.equal(oauth.action, 'allow')
  assert.equal(oauth.overrideBrowserWindowOptions.width, 560)
  assert.equal(oauth.overrideBrowserWindowOptions.height, 680)
  assert.deepEqual(actions, [])
  assert.equal(contents.openHandler, undefined)
})

test('popup policy pure routes cover target blanks, features, OAuth, blanks and malformed URLs', () => {
  assert.equal(routePopupOpen({ url: 'https://example.test/x', features: '' }).kind, 'tab')
  assert.equal(routePopupOpen({ url: 'https://example.test/x', features: 'width=500,height=600' }).kind, 'popup')
  assert.equal(routePopupOpen({ url: 'https://example.test/oauth/authorize', features: '' }).kind, 'popup')
  assert.equal(routePopupOpen({ url: 'about:blank', features: 'width=500' }).kind, 'popup')
  assert.equal(routePopupOpen({ url: 'about:blank', features: '' }).kind, 'deny')
  assert.equal(routePopupOpen({ url: '', features: 'width=500,height=500' }).kind, 'popup')
  assert.equal(routePopupOpen({ url: '', features: '' }).kind, 'deny')
  assert.equal(routePopupOpen({ url: 'not a URL', features: 'width=500' }).kind, 'deny')
  assert.equal(routePopupOpen({ url: 'file:///private/file', features: 'width=500' }).kind, 'deny')
})

test('external protocols prompt once and dangerous schemes stay hard-blocked', async () => {
  assert.equal(externalProtocolKind('mailto:user@example.test'), 'external')
  assert.equal(externalProtocolKind('vscode://file/project'), 'external')
  assert.equal(externalProtocolKind('javascript:void(0)'), 'blocked')
  assert.equal(externalProtocolKind('file:///private/file'), 'blocked')
  assert.equal(externalProtocolKind('vbscript:evil'), 'blocked')
  assert.equal(externalProtocolKind('https://example.test/'), 'internal')

  const { runtime, context, asyncDialogs, opened } = harness({ asyncChoices: [0] })
  const first = runtime.handleWindowOpen({ url: 'mailto:user@example.test', features: '' }, context)
  const second = runtime.handleWindowOpen({ url: 'mailto:other@example.test', features: '' }, context)
  assert.equal(first.action, 'deny')
  assert.equal(second.action, 'deny')
  assert.equal(asyncDialogs.length, 1)
  assert.match(asyncDialogs[0].message, /mailto:/)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(opened, ['mailto:user@example.test'])

  const again = runtime.handleWindowOpen({ url: 'mailto:third@example.test', features: '' }, context)
  assert.equal(again.action, 'deny')
  assert.equal(asyncDialogs.length, 1)
  assert.deepEqual(opened, ['mailto:user@example.test', 'mailto:third@example.test'])
})

test('certificate-error itself renders the warning instead of waiting for a blank failure', async () => {
  const { runtime, contents } = harness()
  let trusted
  runtime.handleCertificateError(
    { preventDefault() {} },
    contents,
    'https://10.0.0.8/',
    'net::ERR_CERT_AUTHORITY_INVALID',
    value => { trusted = value },
    true,
  )
  assert.equal(trusted, false)
  await new Promise(resolve => queueMicrotask(resolve))
  const page = decodeDataPage(contents.loads.at(-1))
  assert.match(page, /untrusted certificate/)
  assert.match(page, /this session only/)
})

test('window close asks once when a page is dirty and closes clean windows directly', async () => {
  const { runtime, contents, parentWindow, asyncDialogs } = harness({ asyncChoices: [1, 0] })
  const hostWindow = {
    windowId: 'session-a',
    window: parentWindow,
    views: new Map([['view-a', { webContentsView: { webContents: contents } }]]),
  }
  const firstEvent = { prevented: false, preventDefault() { this.prevented = true } }
  assert.equal(runtime.handleWindowClose(hostWindow, firstEvent), true)
  assert.equal(firstEvent.prevented, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(parentWindow.closed, true)
  assert.equal(asyncDialogs.length, 0)

  parentWindow.closed = false
  contents.beforeUnloadProbeResult = true
  const dirtyEvent = { prevented: false, preventDefault() { this.prevented = true } }
  assert.equal(runtime.handleWindowClose(hostWindow, dirtyEvent), true)
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(asyncDialogs.length, 1)
  assert.equal(parentWindow.closed, false)

  const leaveEvent = { prevented: false, preventDefault() { this.prevented = true } }
  assert.equal(runtime.handleWindowClose(hostWindow, leaveEvent), true)
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(asyncDialogs.length, 2)
  assert.equal(parentWindow.closed, true)
})

test('private intranet classification is limited to local and private addresses', () => {
  for (const url of [
    'https://localhost:8080/',
    'https://printer/',
    'https://192.168.1.20/',
    'https://10.0.0.4/',
    'https://172.16.0.8/',
    'https://100.100.0.8/',
    'https://device.local/',
    'https://[fd00::1]/',
    'https://[::ffff:192.168.1.20]/',
  ]) assert.equal(isPrivateIntranetUrl(url), true, url)
  assert.equal(isPrivateIntranetUrl('https://[2001:4860:4860::8888]/'), false)
  assert.equal(isPrivateIntranetUrl('https://[::ffff:8.8.8.8]/'), false)
  for (const url of [
    'https://example.com/',
    'https://172.32.0.8/',
    'https://8.8.8.8/',
    'http://192.168.1.20/',
  ]) assert.equal(isPrivateIntranetUrl(url), false, url)
})
