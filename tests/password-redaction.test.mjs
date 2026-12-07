import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'

function makeHost() {
  const expressions = []
  return {
    expressions,
    createView() {
      return {
        id: 'view',
        async sendCommand(method, params) {
          if (method === 'Input.insertText') return {}
          if (method === 'Runtime.evaluate') {
            const expression = params.expression ?? ''
            expressions.push(expression)
            if (expression.includes('NON_TEXT_INPUTS')) return { result: { value: { editable: true, active: 'INPUT', sensitive: true } } }
            if (expression.includes('setNative')) return { result: { value: { ok: true, method: 'input', value: 'SuperSecretPassword!', sensitive: true, __point: { x: 4, y: 5 } } } }
            return { result: { value: { ok: true } } }
          }
          return {}
        },
      }
    },
    destroyView() {}, showView() {}, groupView() {}, onUserAction() {},
  }
}

test('provider masks setValue results for password inputs', async () => {
  const host = makeHost()
  const provider = new ElectronBrowserProvider(host)
  const session = await provider.open()
  const result = await provider.setValue(session, { target: { by: 'css', value: '#password' }, value: 'SuperSecretPassword!' })
  assert.equal(result.sensitive, true)
  assert.equal(result.value, '<20 characters, hidden>')
  assert.doesNotMatch(JSON.stringify(result), /SuperSecretPassword!/)
  await provider.close(session)
})

test('provider reports when typed text lands in a password input', async () => {
  const host = makeHost()
  const provider = new ElectronBrowserProvider(host)
  const session = await provider.open()
  const result = await provider.type(session, { text: 'SuperSecretPassword!' })
  assert.equal(result.sensitive, true)
  assert.doesNotMatch(JSON.stringify(result), /SuperSecretPassword!/)
  await provider.close(session)
})

test('unknown embedded editable focus is treated as sensitive', async () => {
  const source = await import('node:fs/promises').then(fs => fs.readFile(new URL('../lib/browser-electron/focused-editable-script.js', import.meta.url), 'utf8'))
  assert.match(source, /if \(!inner\) return \{ editable: true, active: el\.tagName, sensitive: true \}/)
  assert.match(source, /tagName\.includes\('-'\)[^\n]+sensitive: true/)
})
