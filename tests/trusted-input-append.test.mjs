import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runContenteditableCdpInput } from '../src/browser-electron/provider-trusted-input.ts'

test('contenteditable append moves the caret with Chromium moveToEndOfDocument', async () => {
  const keyEvents = []
  const inserted = []
  const handle = {
    id: 'view-1',
    async sendCommand(method, params) {
      if (method === 'Input.dispatchKeyEvent') keyEvents.push(params)
      if (method === 'Input.insertText') inserted.push(params.text)
      return {}
    },
    async focus() {},
  }
  const deps = {
    present: async () => handle,
    focusView: async () => {},
    markAgentInput: async () => {},
    assertSameView: () => {},
    nonVisual: () => false,
  }
  const result = await runContenteditableCdpInput(
    deps,
    { handle },
    { token: 'token', focused: true, mac: true, before: 'old', insert: ' plus' },
    'append',
    undefined,
    false,
    1000,
    undefined,
    {
      evaluate: async () => ({ ok: true, value: { ok: true, text: 'old plus', matches: true } }),
    },
  )
  assert.equal(result.verified, true)
  const endDown = keyEvents.find(event => event.type === 'keyDown' && event.code === 'End')
  assert.deepEqual(endDown?.commands, ['moveToEndOfDocument'])
  assert.equal(endDown?.modifiers, 4)
  assert.deepEqual(inserted, [' plus'])
})
