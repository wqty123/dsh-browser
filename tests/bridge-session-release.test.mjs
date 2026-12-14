// Issue #157 regression: a session reset used to retire only handles and pending opens, so a guest
// whose ensureSidebar failed — bound to no handle — survived `releaseSession`, and the "close or
// reset" recovery every error recommends could not reach it.
//
// Same harness as bridge-ownership.test.mjs: the real bridge file with `electron` stubbed and the
// boot calls cut, driven through `handle()` directly.
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { browserSessionHandle, sessionWireId, tabWireId } from '../lib/browser/handles.js'
const wire = owner => tabWireId({ owner, session: 'browser:test', tab: 'v1' })
const sessionWire = owner => sessionWireId(browserSessionHandle(owner, 'browser:test'))

/** Guest ids `panelGuests` reports per conversation, as the renderer would. */
let guestsByOwner = {}
/** The `initializePanel` verdict the renderer returns. */
let panelVerdict = () => ({ ok: true, created: false, panel: true, guestId: null, url: '' })
/** Guests the renderer's closePanelGuest was asked to remove, in order. */
const closedGuests = []

class FakeContents extends EventEmitter {
  constructor (id, type, url = '') {
    super()
    this.id = id
    this.type = type
    this.url = url
    this.title = url
    this.destroyed = false
    this.debugger = {
      isAttached: () => true,
      attach: () => {},
      sendCommand: (method, params) => globalThis.__answerCdp__(this.id, method, params),
    }
    this.executeJavaScript = code => {
      code = String(code)
      if (code.includes('api?.holdRendering') || code.includes('releaseRendering')) return Promise.resolve(false)
      if (code.includes('api.panelGuests')) {
        const owner = /api\.panelGuests\((".*?")\)/.exec(code)?.[1]
        return Promise.resolve(JSON.stringify(guestsByOwner[JSON.parse(owner ?? '""')] ?? []))
      }
      if (code.includes('api.closePanelGuest')) {
        const args = /api\.closePanelGuest\((".*?"), ([^)]+)\)/.exec(code)
        const owner = JSON.parse(args?.[1] ?? '""')
        const guestId = JSON.parse(args?.[2] ?? 'null')
        closedGuests.push({ owner, guestId })
        const guest = world.contents.find(contents => contents.id === guestId)
        if (guest !== undefined) guest.destroyed = true
        return Promise.resolve(JSON.stringify({ ok: true, closed: 1 }))
      }
      return Promise.resolve(JSON.stringify(panelVerdict(code)))
    }
  }
  getType () { return this.type }
  getTitle () { return this.title }
  getURL () { return this.url }
  isDestroyed () { return this.destroyed }
  setWindowOpenHandler () {}
  close () {}
}

const world = { contents: [] }

globalThis.__electronStub__ = {
  app: { whenReady: async () => {}, on () {}, getPath: () => 'D:/tmp', quit () {} },
  ipcMain: { on () {} },
  BrowserWindow: class { static getAllWindows () { return [] } },
  webContents: {
    getAllWebContents: () => world.contents,
    fromId: (id) => world.contents.find(c => c.id === id),
  },
}

const BRIDGE = new URL('../desktop-bridge/plugin-browser-bridge.js', import.meta.url)

globalThis.__answerCdp__ = async (id, method, params) => {
  if (method === 'Runtime.evaluate' && String(params?.expression ?? '').includes('__dshBuiltinBrowser')) {
    return { result: { value: JSON.stringify(panelVerdict(String(params?.expression ?? ''))) } }
  }
  // A navigation acknowledgement that names no committed document, so an ensureSidebar that asks
  // for one fails the way the issue's sequence did.
  return { result: { value: 'OK' } }
}

async function loadBridge () {
  let src = readFileSync(BRIDGE, 'utf8')
  src = src.replace(/import \{([^}]+)\} from ['"]electron['"]/, 'const {$1} = globalThis.__electronStub__')
  src = src.replace(/^start\(\)$/m, '')
  src = src.replace(/^main\(\)$/m, '')
  src += '\nglobalThis.__bridge_handle__ = handle;\nglobalThis.__bridge_handles__ = handles;\n'
  const folder = mkdtempSync(join(tmpdir(), 'bridge-'))
  const file = join(folder, 'bridge.mjs')
  writeFileSync(file, src)
  writeFileSync(join(folder, 'guest-proxy.mjs'), readFileSync(new URL('../desktop-bridge/guest-proxy.mjs', import.meta.url)))
  writeFileSync(join(folder, 'native-guests.mjs'), readFileSync(new URL('../desktop-bridge/native-guests.mjs', import.meta.url)))
writeFileSync(join(folder, 'download-commit.mjs'), readFileSync(new URL('../desktop-bridge/download-commit.mjs', import.meta.url)))
writeFileSync(join(folder, 'download-electron-network.mjs'), readFileSync(new URL('../desktop-bridge/download-electron-network.mjs', import.meta.url)))
writeFileSync(join(folder, 'webview-autofill.mjs'), readFileSync(new URL('../desktop-bridge/webview-autofill.mjs', import.meta.url)))
writeFileSync(join(folder, 'autofill-inpage-source.mjs'), readFileSync(new URL('../desktop-bridge/autofill-inpage-source.mjs', import.meta.url)))
  await import('file:///' + file.replace(/\\/g, '/'))
  return { handle: globalThis.__bridge_handle__, handles: globalThis.__bridge_handles__ }
}

const { handle, handles } = await loadBridge()
const shell = new FakeContents(1, 'window', 'dsh-app://app/')
function bind (id, owner) {
  handles.set(wire(owner), { owner, session: 'browser:test', tab: 'v1', guest: world.contents.find(guest => guest.id === id) })
}

test('releaseSession with closePages closes every panel guest of the conversation, including a handle-less orphan', async () => {
  // The issue's residue: a bound page (3), a guest a failed ensureSidebar left behind with no
  // handle (4), and another conversation's page (2) that must not be touched.
  const bound = new FakeContents(3, 'webview', 'https://bound.example/')
  const orphan = new FakeContents(4, 'webview', 'https://orphan.example/')
  const theirs = new FakeContents(2, 'webview', 'https://theirs.example/')
  world.contents = [shell, bound, orphan, theirs]
  guestsByOwner = { 'session-bbb': [3, 4], 'session-aaa': [2] }
  handles.clear()
  closedGuests.length = 0
  bind(3, 'session-bbb')
  bind(2, 'session-aaa')

  const answer = await handle({ op: 'releaseSession', handle: sessionWire('session-bbb'), closePages: true })
  assert.equal(answer.ok, true)

  assert.deepEqual(closedGuests.map(guest => guest.guestId).sort(), [3, 4],
    'both panel pages were closed, not only the one a handle named')
  assert.ok(closedGuests.every(guest => guest.owner === 'session-bbb'), 'and every close was scoped to this conversation')
  assert.equal(theirs.destroyed, false, 'another conversation’s page was left alone')
  assert.equal(handles.get(wire('session-aaa'))?.owner, 'session-aaa')
  assert.equal(handles.get(wire('session-bbb')), undefined, 'and the session’s handles retired with its pages')
})

test('a plain releaseSession keeps the conversation’s panel guests while retiring its handles', async () => {
  // The default session close honors the client’s keep-pages choice: handles and pending opens
  // retire, the pages stay. Only an explicit release (closePages) removes them.
  const bound = new FakeContents(6, 'webview', 'https://kept.example/')
  world.contents = [shell, bound]
  guestsByOwner = { 'session-eee': [6] }
  handles.clear()
  closedGuests.length = 0
  bind(6, 'session-eee')

  const answer = await handle({ op: 'releaseSession', handle: sessionWire('session-eee') })
  assert.equal(answer.ok, true)

  assert.deepEqual(closedGuests, [], 'no page was closed without the explicit release flag')
  assert.equal(bound.destroyed, false, 'the guest stays alive for the next session to reuse')
  assert.equal(handles.get(wire('session-eee')), undefined, 'while its handles still retire')
})

test('a failed ensureSidebar retires the unclaimed guest the panel produced', async () => {
  const orphan = new FakeContents(9, 'webview', 'about:blank')
  world.contents = [shell, orphan]
  guestsByOwner = {}
  handles.clear()
  closedGuests.length = 0
  panelVerdict = () => ({
    ok: true, created: true, panel: true, guestId: 9, url: '',
    initialization: { stage: 'attached', guestId: '9' },
  })

  await assert.rejects(
    () => handle({ op: 'ensureSidebar', handle: wire('session-ccc'), url: 'https://example.com/' }),
    error => error.code === 'BROWSER_DOCUMENT_UNACKNOWLEDGED',
  )
  assert.deepEqual(closedGuests.map(guest => guest.guestId), [9],
    'the guest no handle ever named was closed, not left to survive a reset')
  assert.equal(handles.get(wire('session-ccc')), undefined, 'and no half-bound handle was left behind')
})

test('a failed ensureSidebar keeps a guest another handle already holds', async () => {
  // The retry path: the panel returns the page the conversation already has, bound to another
  // handle — closing it on this failure would kill a live page.
  const existing = new FakeContents(5, 'webview', 'https://existing.example/')
  world.contents = [shell, existing]
  guestsByOwner = { 'session-ddd': [5] }
  handles.clear()
  closedGuests.length = 0
  const other = tabWireId({ owner: 'session-ddd', session: 'browser:test', tab: 'v2' })
  handles.set(other, { owner: 'session-ddd', session: 'browser:test', tab: 'v2', guest: existing })
  panelVerdict = () => ({
    ok: true, created: true, panel: true, guestId: 5, url: '',
    initialization: { stage: 'attached', guestId: '5' },
  })

  await assert.rejects(
    () => handle({ op: 'ensureSidebar', handle: wire('session-ddd'), url: 'https://example.com/' }),
    error => error.code === 'BROWSER_DOCUMENT_UNACKNOWLEDGED',
  )
  assert.deepEqual(closedGuests, [], 'a guest a live handle names is not closed on failure')
})

test('list exposes an unclaimed panel guest through a stable closeable page handle', async () => {
  const bound = new FakeContents(3, 'webview', 'https://bound.example/')
  const orphan = new FakeContents(4, 'webview', 'https://orphan.example/')
  world.contents = [shell, bound, orphan]
  guestsByOwner = { 'session-list': [3, 4] }
  handles.clear()
  closedGuests.length = 0
  bind(3, 'session-list')

  const orphanHandle = tabWireId({ owner: 'session-list', session: 'browser:test', tab: 'page:4' })
  const listed = await handle({ op: 'list', handle: sessionWire('session-list') })
  assert.deepEqual(listed.sidebar.map(guest => guest.id), [wire('session-list'), orphanHandle])

  const answer = await handle({ op: 'closePage', handle: orphanHandle })
  assert.equal(answer.closed, 1)
  assert.deepEqual(closedGuests, [{ owner: 'session-list', guestId: 4 }])
  assert.equal(orphan.destroyed, true)
  assert.equal(bound.destroyed, false)
  assert.equal(handles.get(orphanHandle), undefined)
})
