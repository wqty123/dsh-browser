// #527: takeover-time human activity is value-free, password-skipped, and injected silently.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { install as installProbe } from './helpers/page-probe-fixture.mjs'
import { humanActivityMessage, humanActivityNotice, readHumanActivitySnapshot } from '../lib/tool-browser/takeover-awareness.js'

test('the page probe records only safe human event shapes and skips password fields', () => {
  const { page, probe } = installProbe()
  const target = {
    tagName: 'INPUT', type: 'email', id: 'email', value: 'hunter2',
    getAttribute: name => name === 'role' ? 'textbox' : null,
    getBoundingClientRect: () => ({ x: 12.4, y: 20.6, width: 100.2, height: 21.8 }),
  }
  for (const listener of page.document._listeners.input ?? []) listener({ type: 'input', isTrusted: true, target, key: 's', value: 'hunter2' })
  let row = probe.scanRoots()
  assert.equal(row.humanGeneration, 1)
  assert.equal(row.humanEvents.length, 1)
  const shape = row.humanEvents[0]
  assert.equal(shape.kind, 'input')
  assert.equal(shape.tag, 'input')
  assert.equal(shape.type, 'email')
  assert.equal(shape.id, 'email')
  assert.equal(shape.role, 'textbox')
  assert.deepEqual({ ...shape.rect }, { x: 12, y: 21, width: 100, height: 22 })
  assert.equal('value' in shape, false, 'the event value is never copied')
  assert.equal('key' in shape, false, 'the key is never copied')
  assert.doesNotMatch(JSON.stringify(shape), /hunter2/)

  const password = { ...target, type: 'password', id: 'pw' }
  for (const listener of page.document._listeners.input ?? []) listener({ type: 'input', isTrusted: true, target: password })
  row = probe.scanRoots()
  assert.equal(row.humanGeneration, 2, 'the event still counts as human input')
  assert.equal(row.humanEvents.length, 1, 'but a password field contributes no shape')
  assert.equal(JSON.stringify(row.humanEvents).includes('pw'), false)
})

test('a takeover notice names only fresh redacted shapes and wraps as injected user context', () => {
  const before = readHumanActivitySnapshot({ humanGeneration: 4, humanEvents: [{ generation: 4, kind: 'click', tag: 'button', id: 'send' }] })
  const after = readHumanActivitySnapshot({ humanGeneration: 7, humanEvents: [
    { generation: 4, kind: 'click', tag: 'button', id: 'send' },
    { generation: 5, kind: 'input', tag: 'input', type: 'email', id: 'email', value: 'hunter2' },
    { generation: 6, kind: 'keydown', tag: 'input', type: 'password', id: 'pw', value: 'hunter2' },
    { generation: 7, kind: 'click', tag: 'button', id: 'ok' },
  ] })
  const notice = humanActivityNotice(before, after)
  assert.match(notice, /3 trusted input event\(s\)/)
  assert.match(notice, /input on input\[type=email\]#email/)
  assert.match(notice, /click on button#ok/)
  assert.doesNotMatch(notice, /hunter2|password|pw/i)
  assert.match(notice, /No field values or keys were read/)
  const message = humanActivityMessage(notice)
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'dsh-browser-human-activity')
  assert.match(message.content[0].text, /During the browser takeover/)
  assert.equal(humanActivityNotice(before, before), undefined)
})

test('only-withheld shapes still produce a generic notice and never leak secrets', () => {
  const before = { generation: 1, events: [] }
  const after = readHumanActivitySnapshot({ humanGeneration: 2, humanEvents: [{ generation: 2, kind: 'input', tag: 'input', type: 'password', id: 'secret-password', value: 'hunter2' }] })
  const notice = humanActivityNotice(before, after)
  assert.match(notice, /target shape was withheld/)
  assert.doesNotMatch(notice, /hunter2|secret-password/)
})
