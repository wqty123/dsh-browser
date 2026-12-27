import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'

import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { DEFAULT_SETTINGS } from '../lib/host/settings-store.js'
import { executionAuthorityForSettings } from '../lib/compat/execution-authority.js'

/** Record native browser input separately from fixed viewport inspection. */
async function recordingProvider(onMouse = async () => {}, locate = async () => ({ ok: true, x: 90, y: 120, __point: { x: 90, y: 120 } })) {
  const commands = []
  const presentations = []
  let loaderId = 'document-1'
  const view = {
    id: 'pointer-view',
    async sendCommand(method, params, options) {
      commands.push({ method, params, options })
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '')
        if (expr.includes('scrollIntoView')) return { result: { value: await locate(expr) } }
        if (expr.includes('__dsh_agent_cursor__')) return { result: { value: true } }
        return { result: { value: { width: 500, height: 400 } } }
      }
      if (method === 'Input.dispatchMouseEvent') await onMouse(params)
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1', loaderId, url: 'https://example.test/' } } }
      return {}
    },
  }
  const host = {
    createView: () => view,
    destroyView() {},
    showView() {},
    async presentView(_view, _label, options) { presentations.push(options) },
  }
  const provider = new ElectronBrowserProvider(host, {
    execution: executionAuthorityForSettings(() => ({ ...DEFAULT_SETTINGS, ui: { ...DEFAULT_SETTINGS.ui, quiet: true } })),

  })
  const session = await provider.open('pointer-input-regression')
  return {
    provider, session, commands, presentations,
    mouse: () => commands.filter(command => command.method === 'Input.dispatchMouseEvent').map(command => command.params),
    navigateDocument: () => { loaderId = 'document-2' },
  }
}

const drag = {
  operation: 'drag',
  from: { x: 10, y: 20 },
  to: { x: 130, y: 80 },
  steps: 4,
}

test('native drag holds the mouse through the destination and carries quiet presentation', async () => {
  const check = await recordingProvider()
  const result = await check.provider.pageOperation(check.session, drag)
  assert.equal(result.ok, true)
  assert.equal(JSON.parse(result.value).ok, true)
  const mouse = check.mouse()
  assert.deepEqual(mouse.map(event => event.type), [
    'mouseMoved', 'mousePressed', 'mouseMoved', 'mouseMoved',
    'mouseMoved', 'mouseMoved', 'mouseMoved', 'mouseReleased',
  ])
  assert.equal(mouse[0].buttons, 0)
  assert.equal(mouse[1].button, 'left')
  for (const event of mouse.slice(2, -1)) assert.equal(event.buttons, 1)
  assert.deepEqual(mouse.at(-1), {
    type: 'mouseReleased', x: 130, y: 80, button: 'left', buttons: 0, clickCount: 1,
  })
  assert.deepEqual(check.presentations, [{ quiet: true }])
  assert.equal(check.commands.some(command => String(command.params.expression).includes('dispatchEvent')), false)
  const markers = check.commands.filter(command => String(command.params?.expression ?? '').includes('agentMouseAt'))
  assert.equal(markers.length, 1, 'a multi-move drag does not pay an extra evaluation round trip for every move')
  assert.deepEqual(markers[0].options, { present: false, initialize: false }, 'probe markers never initialize or present a page themselves')
  assert.ok(check.commands.indexOf(markers[0]) < check.commands.findIndex(command => command.method === 'Input.dispatchMouseEvent'), 'the first marker is acknowledged before trusted input')
})

test('hover sends one browser pointer move without a mouse press', async () => {
  const check = await recordingProvider()
  const result = await check.provider.pageOperation(check.session, {
    operation: 'probe', method: 'hoverAt', args: [120, 140],
  })
  assert.equal(result.ok, true)
  assert.equal(result.value, 'true')
  assert.deepEqual(check.mouse(), [{ type: 'mouseMoved', x: 120, y: 140, buttons: 0 }])
  assert.deepEqual(check.presentations, [{ quiet: true }])
})

test('cancellation during a held drag releases the original pointer before rejecting', async () => {
  const controller = new AbortController()
  const reason = new Error('cancel pointer gesture')
  const check = await recordingProvider(async event => {
    if (event.type === 'mouseMoved' && event.buttons === 1) controller.abort(reason)
  })
  await assert.rejects(
    check.provider.pageOperation(check.session, drag, controller.signal),
    error => error === reason,
  )
  const mouse = check.mouse()
  assert.equal(mouse.filter(event => event.type === 'mousePressed').length, 1)
  assert.deepEqual(mouse.at(-1), {
    type: 'mouseReleased', x: 40, y: 35, button: 'left', buttons: 0, clickCount: 1,
  })
})

test('invalid pointer coordinates fail before presentation or input', async () => {
  for (const x of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    const check = await recordingProvider()
    await assert.rejects(
      check.provider.pageOperation(check.session, { ...drag, from: { x, y: 20 } }),
      error => error.code === 'BROWSER_POINTER_INVALID',
    )
    assert.deepEqual(check.presentations, [])
    assert.deepEqual(check.commands, [])
  }
})

test('out-of-viewport drag reports failure without pressing the mouse', async () => {
  const check = await recordingProvider()
  const result = await check.provider.pageOperation(check.session, {
    ...drag, to: { x: 500, y: 80 },
  })
  assert.equal(JSON.parse(result.value).ok, false)
  assert.deepEqual(check.mouse(), [])
})


test('continuous pointer down/move/up keeps one trusted press across operations', async () => {
  const check = await recordingProvider()
  const down = await check.provider.pageOperation(check.session, { operation: 'pointer', action: 'down', x: 10, y: 20 })
  const move = await check.provider.pageOperation(check.session, { operation: 'pointer', action: 'move', x: 60, y: 80 })
  const up = await check.provider.pageOperation(check.session, { operation: 'pointer', action: 'up' })
  for (const result of [down, move, up]) assert.equal(JSON.parse(result.value).ok, true)
  assert.equal(JSON.parse(down.value).held, true)
  assert.equal(JSON.parse(move.value).held, true)
  assert.equal(JSON.parse(up.value).held, false)
  assert.deepEqual(check.mouse(), [
    { type: 'mouseMoved', x: 10, y: 20, buttons: 0 },
    { type: 'mousePressed', x: 10, y: 20, button: 'left', buttons: 1, clickCount: 1 },
    { type: 'mouseMoved', x: 60, y: 80, button: 'left', buttons: 1 },
    { type: 'mouseReleased', x: 60, y: 80, button: 'left', buttons: 0, clickCount: 1 },
  ])
})

test('continuous pointer enforces gesture state before sending input', async () => {
  const check = await recordingProvider()
  await assert.rejects(
    check.provider.pageOperation(check.session, { operation: 'pointer', action: 'move', x: 10, y: 20 }),
    error => error.code === 'BROWSER_POINTER_STATE',
  )
  assert.deepEqual(check.mouse(), [])
  await check.provider.pageOperation(check.session, { operation: 'pointer', action: 'down', x: 10, y: 20 })
  await assert.rejects(
    check.provider.pageOperation(check.session, { operation: 'pointer', action: 'down', x: 30, y: 40 }),
    error => error.code === 'BROWSER_POINTER_STATE',
  )
  assert.deepEqual(check.mouse().map(event => event.type), ['mouseMoved', 'mousePressed'])
  await check.provider.pageOperation(check.session, { operation: 'pointer', action: 'up' })
})


test('a document change invalidates a held pointer before the next move', async () => {
  const check = await recordingProvider()
  await check.provider.pageOperation(check.session, { operation: 'pointer', action: 'down', x: 10, y: 20 })
  check.navigateDocument()
  await assert.rejects(
    check.provider.pageOperation(check.session, { operation: 'pointer', action: 'move', x: 30, y: 40 }),
    error => error.code === 'BROWSER_POINTER_STATE' && /document changed/.test(error.message),
  )
  assert.deepEqual(check.mouse().at(-1), {
    type: 'mouseReleased', x: 10, y: 20, button: 'left', buttons: 0, clickCount: 1,
  })
})

test('click settles cursor paint before mouseMoved/mousePressed/mouseReleased and waits for scroll frames', async () => {
  const check = await recordingProvider()
  await check.provider.click(check.session, { target: { by: 'text', value: 'Submit order' } })
  const sequence = check.commands.map(command => {
    if (command.method === 'Input.dispatchMouseEvent') return command.params.type
    if (command.method === 'Runtime.evaluate' && String(command.params?.expression).includes('__dsh_agent_cursor__')) return 'cursor'
    if (command.method === 'Runtime.evaluate' && String(command.params?.expression).includes('scrollIntoView')) return 'locate'
    // Probe bookkeeping is input metadata, not page feedback; ordering matters among the
    // locate/cursor/mouse steps themselves.
    if (command.method === 'Runtime.evaluate' && String(command.params?.expression).includes('__dshProbe')) return undefined
    return command.method
  }).filter(step => step !== undefined)
  assert.deepEqual(sequence, ['locate', 'cursor', 'mouseMoved', 'mousePressed', 'mouseReleased'],
    'cursor paint must settle before mouse events so it never interleaves between move and press')
  const locateExpr = String(check.commands[0].params.expression)
  assert.match(locateExpr, /requestAnimationFrame/, 'click waits for compositor frames after scrolling')
  assert.match(locateExpr, /frameElement/, 'click converts same-origin iframe rects to top-viewport coordinates')
})

test('a submit control uses native activation without a second pointer click', async () => {
  const check = await recordingProvider(undefined, async () => ({ ok: true, x: 54, y: 653, submit: true }))
  await check.provider.click(check.session, { target: { by: 'text', value: 'Submit order' } })
  assert.deepEqual(check.mouse(), [], 'submit activation does not double-click the page')
  assert.equal(check.commands.filter(command => String(command.params?.expression).includes('scrollIntoView')).length, 1)
  assert.ok(check.provider.operationJournal.entries(check.session).some(entry => entry.action === 'click' && entry.ok === true))
})
test('a target whose center is outside the viewport reports not_visible instead of clicking', async () => {
  const target = {
    tagName: 'BUTTON',
    id: 'offscreen',
    textContent: 'Search',
    innerText: 'Search',
    childNodes: [],
    isConnected: true,
    disabled: false,
    getAttribute: () => null,
    getClientRects: () => [{ x: 470, y: 20, width: 100, height: 20 }],
    getBoundingClientRect: () => ({ x: 470, y: 20, width: 100, height: 20 }),
    scrollIntoView: () => {},
  }
  const document = {
    querySelectorAll: selector => selector === '#offscreen' ? [target] : [],
    elementFromPoint: () => null,
  }
  target.ownerDocument = document
  const sandbox = { document, setTimeout, clearTimeout, scrollX: 0, scrollY: 0, console: { log() {} } }
  const check = await recordingProvider(undefined, async expression => await vm.runInNewContext(expression, sandbox))
  await assert.rejects(
    check.provider.click(check.session, { target: { by: 'css', value: '#offscreen' } }),
    error => {
      assert.equal(error.code, 'BROWSER_CLICK_FAILED')
      assert.equal(error.errorClass, 'not_visible')
      assert.match(error.message, /elementFromPoint returned null/)
      return true
    },
  )
  assert.deepEqual(check.mouse(), [], 'no native input is dispatched outside the viewport')
  assert.deepEqual(check.presentations, [], 'the click fails before presenting the view')
})
