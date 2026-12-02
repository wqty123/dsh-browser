import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { makeHost } from './helpers/provider-host.mjs'
test('saved-login fill consumes a host-injected credential reader without opening storage itself', async () => {
  const secret = { username: 'alice', password: 'injected-secret' }
  const reads = []
  let script = ''
  const host = makeHost({
    evaluate: (_method, params) => {
      script = params.expression || ''
      return { result: { value: { filled: 2, username: true, password: true, submitted: false } } }
    },
  })
  const p = new ElectronBrowserProvider(host, {
    credentialReader: async (credentialId, origin, keyProtection) => {
      reads.push({ credentialId, origin, keyProtection })
      return secret
    },
  })
  const sid = await p.open()
  const result = await p.pageOperation(sid, { operation: 'fillSavedLogin', credentialId: 'cred-1', origin: 'https://login.example' })
  assert.equal(result.ok, true)
  assert.deepEqual(reads, [{ credentialId: 'cred-1', origin: 'https://login.example', keyProtection: 'auto' }])
  assert.match(script, /injected-secret/, 'the secret reaches only the page-fill script')
  assert.equal(secret.password, '', 'and the lease is wiped after the fill')
  await p.close(sid)
})
