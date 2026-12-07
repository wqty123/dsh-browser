import { test } from 'node:test'
import assert from 'node:assert/strict'

const { ElectronBrowserProvider } = await import('../lib/browser-electron/provider.js')

function makeHost() {
  let counter = 0
  return {
    createView() {
      return {
        id: `view${++counter}`,
        async sendCommand(method) {
          if (method === 'Runtime.evaluate') return { result: { value: 'about:blank' } }
          return {}
        },
        async capture() { return { base64: '', mime: 'image/png' } },
      }
    },
    destroyView() {},
    showView() {},
    groupView() {},
    onUserAction() {},
  }
}

test('fixed operations leave semantic sanitized history, never generated execute scripts', async () => {
  const provider = new ElectronBrowserProvider(makeHost(), {})
  const session = await provider.open()
  try {
    await provider.pageOperation(session, { operation: 'install' })
    await provider.pageOperation(session, { operation: 'probe', method: 'summary' })
    await provider.pageOperation(session, { operation: 'url' })
    await provider.pageOperation(session, { operation: 'text', text: 'expected text' })
    await provider.pageOperation(session, { operation: 'pulse' })
    assert.deepEqual(provider.operationJournal.entries(session), [], 'probe/read infrastructure is not user history')

    const uploadBase64 = Buffer.from('upload bytes that must not be journaled').toString('base64')
    await provider.pageOperation(session, {
      operation: 'upload',
      target: { by: 'css', value: 'input[type=file]', unrelatedSecret: 'target-secret' },
      file: { name: 'evidence.txt', mime: 'text/plain', base64: uploadBase64 },
    })
    await provider.pageOperation(session, {
      operation: 'fetch',
      url: '\u0000  ht\ntps://user:password@example.test/api?token=query-secret&ok=1#fragment  ',
      init: {
        method: 'POST',
        headers: { authorization: 'Bearer header-secret', 'x-test': 'yes' },
        body: 'body-secret',
      },
    })
    await provider.pageOperation(session, {
      operation: 'fetch',
      url: 'api/private?token=relative-secret#relative-fragment',
      init: {},
    })
    await provider.pageOperation(session, {
      operation: 'fetch',
      url: '\u00a0https://user:password@example.test/pasted',
      init: {},
    })
    await provider.pageOperation(session, {
      operation: 'fetch',
      url: '/@babel%2fcore',
      init: {},
    })
    await provider.pageOperation(session, {
      operation: 'fetch',
      url: '\\\\user:password@example.test/backslash',
      init: {},
    })

    const entries = provider.operationJournal.entries(session)
    assert.deepEqual(entries.map(entry => entry.action), ['upload', 'fetch', 'fetch', 'fetch', 'fetch', 'fetch'])
    const serialized = JSON.stringify(entries)
    for (const forbidden of [
      uploadBase64,
      'upload bytes that must not be journaled',
      'atob(',
      'password',
      'query-secret',
      'header-secret',
      'body-secret',
      'relative-secret',
      'target-secret',
      'fragment',
    ]) {
      assert.equal(serialized.includes(forbidden), false, `history must not contain ${forbidden}`)
    }

    assert.deepEqual(entries[0].params.target, { by: 'css', value: 'input[type=file]' })
    assert.deepEqual(entries[0].params.file, { name: 'evidence.txt', mime: 'text/plain', bytes: 39 })
    assert.equal(entries[1].params.method, 'POST')
    assert.equal(entries[1].params.headerCount, 2)
    assert.equal(entries[1].params.bodyChars, 11)
    assert.match(String(entries[1].params.url), /^https:\/\/example\.test\/api\?/u)
    assert.match(String(entries[1].params.url), /token=%5Bredacted%5D/u)
    assert.equal(entries[2].params.url, 'api/private?token=[redacted]', 'a page-relative reference keeps its relative form instead of becoming root-relative')
    assert.equal(entries[3].params.url, '[redacted-url]', 'credential-shaped pasted text is never retained as a relative path')
    assert.equal(entries[4].params.url, '/@babel%2fcore', 'an ordinary scoped-package path keeps its endpoint')
    assert.equal(entries[5].params.url, '[redacted-url]', 'backslash scheme-relative userinfo is redacted')
  } finally {
    await provider.close(session)
  }
})
