import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CLOSED_TAB_LIMIT, popClosedTab, pushClosedTab } from '../lib/browser-electron/closed-tab-stack.js'
import { closeFind, EMPTY_FIND_STATE, findInPageOptions, findResult, openFind, queryFind } from '../lib/browser-electron/find-state.js'
import { permissionDecision } from '../lib/browser-electron/permission-policy.js'
import { clampWindowBounds, loadWindowBounds, parseWindowBounds, saveWindowBounds, windowBoundsPath } from '../lib/browser-electron/window-bounds.js'
import { isReopenClosedTab, zoomFactorAfter, zoomShortcut } from '../lib/browser-electron/zoom-policy.js'

test('closed-tab stack is bounded, deduplicated and restores newest first', () => {
  let stack = []
  for (let i = 0; i < CLOSED_TAB_LIMIT + 3; i += 1) stack = pushClosedTab(stack, `https://example.test/${i}`)
  assert.equal(stack.length, CLOSED_TAB_LIMIT)
  assert.equal(stack[0], `https://example.test/${CLOSED_TAB_LIMIT + 2}`)
  stack = pushClosedTab(stack, 'about:blank')
  assert.equal(stack.length, CLOSED_TAB_LIMIT)
  stack = pushClosedTab(stack, 'https://example.test/3')
  assert.equal(stack[0], 'https://example.test/3')
  assert.equal(stack.filter(url => url === 'https://example.test/3').length, 1)
  const restored = popClosedTab(stack)
  assert.equal(restored.url, 'https://example.test/3')
  assert.equal(restored.stack.length, CLOSED_TAB_LIMIT - 1)
})

test('window bounds clamp into the display work area', () => {
  const workArea = { x: 100, y: 50, width: 1200, height: 700 }
  assert.deepEqual(
    clampWindowBounds({ x: -500, y: 900, width: 2000, height: 1000 }, workArea),
    { x: 100, y: 50, width: 1200, height: 700 },
  )
  assert.deepEqual(
    clampWindowBounds({ x: 1200, y: 700, width: 800, height: 500, maximized: true }, workArea),
    { x: 500, y: 250, width: 800, height: 500, maximized: true },
  )
  assert.equal(parseWindowBounds('{"width":1400,"height":900}')?.width, 1400)
  assert.equal(parseWindowBounds('{"width":10,"height":900}'), undefined)
  assert.equal(parseWindowBounds('{"width":1e999,"height":900}'), undefined)

  const root = mkdtempSync(join(tmpdir(), 'dsh-window-bounds-'))
  try {
    const file = windowBoundsPath(root)
    saveWindowBounds({ x: 20, y: 30, width: 900, height: 700, maximized: true }, file)
    assert.deepEqual(loadWindowBounds(file), { x: 20, y: 30, width: 900, height: 700, maximized: true })
    writeFileSync(file, '{broken', 'utf8')
    assert.deepEqual(loadWindowBounds(file), { width: 1400, height: 900 })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('permission policy denies notifications and allows sanitized clipboard writes', () => {
  assert.equal(permissionDecision('notifications'), 'deny')
  assert.equal(permissionDecision('clipboard-sanitized-write'), 'allow')
  assert.equal(permissionDecision('fullscreen'), 'allow', 'ordinary user-gated video fullscreen stays functional')
  assert.equal(permissionDecision('media'), 'deny', 'privileged requests fail closed without a consent surface')
})

test('find-in-page state tracks query, results and dismissal', () => {
  let state = openFind(EMPTY_FIND_STATE)
  assert.equal(state.open, true)
  state = queryFind(state, 'browser')
  assert.deepEqual({ query: state.query, matches: state.matches, activeMatch: state.activeMatch }, { query: 'browser', matches: 0, activeMatch: 0 })
  state = findResult(state, { matches: 12, activeMatchOrdinal: 3 })
  assert.equal(state.matches, 12)
  assert.equal(state.activeMatch, 3)
  state = findResult(state, { matches: 0, activeMatchOrdinal: 0 })
  assert.equal(state.activeMatch, 0)
  assert.deepEqual(closeFind(), EMPTY_FIND_STATE)
  assert.deepEqual(findInPageOptions(false, false), { forward: true }, 'fresh searches omit findNext because Electron 44 treats false as a suppression flag')
  assert.deepEqual(findInPageOptions(true, true), { forward: false, findNext: true })
})

test('zoom and reopen chords match browser muscle memory', () => {
  assert.equal(zoomShortcut({ type: 'keyDown', key: '=', control: true }), 'in')
  assert.equal(zoomShortcut({ type: 'keyDown', key: '-', meta: true }), 'out')
  assert.equal(zoomShortcut({ type: 'keyDown', key: '0', control: true }), 'reset')
  assert.equal(zoomFactorAfter(1, 'in'), 1.1)
  assert.equal(zoomFactorAfter(2.9, 'in'), 3)
  assert.equal(zoomFactorAfter(3, 'in'), 3)
  assert.equal(zoomFactorAfter(0.5, 'out'), 0.5)
  assert.equal(zoomFactorAfter(1.7, 'reset'), 1)
  assert.equal(isReopenClosedTab({ type: 'keyDown', key: 'T', control: true, shift: true }), true)
  assert.equal(isReopenClosedTab({ type: 'keyDown', key: 't', control: true }), false)
})

test('the host wires the built-in Electron P2 surface', () => {
  const windowsSource = readFileSync(new URL('../src/browser-electron/host-windows.ts', import.meta.url), 'utf8')
  const mainSource = readFileSync(new URL('../src/browser-electron/host-main.ts', import.meta.url), 'utf8')
  const toolbarSource = readFileSync(new URL('../src/browser-electron/toolbar-page.ts', import.meta.url), 'utf8')
  const menuSource = readFileSync(new URL('../src/browser-electron/host-context-menu.ts', import.meta.url), 'utf8')
  for (const needle of [
    'findInPage', 'stopFindInPage', 'app-command', 'browser-backward', 'browser-forward',
    'reopen-closed-tab', 'setZoomFactor', 'loadWindowBounds', 'saveWindowBounds', 'page-favicon-updated', 'dsh-browser-zoom',
  ]) {
    assert.ok(windowsSource.includes(needle) || mainSource.includes(needle), `missing host wiring: ${needle}`)
  }
  for (const label of ['Open link in new tab', 'Copy link address', 'Copy image', 'Back', 'Forward', 'Reload']) {
    assert.ok(menuSource.includes(`label: '${label}'`), `missing context menu entry ${label}`)
  }
  for (const needle of ['findbar', 'onauxclick', 'favicon', 'find-state']) {
    assert.ok(toolbarSource.includes(needle), `missing toolbar wiring: ${needle}`)
  }
})
