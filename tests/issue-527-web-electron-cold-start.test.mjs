// #527: a Web Electron guest spawned on demand may need more than the normal 3s
// evaluation budget to answer its first Page.getFrameTree. That first identity probe
// must not quarantine a healthy guest before navigation is even sent.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { makeHost } from './helpers/provider-host.mjs'

test('a cold Web Electron guest gets the lookup budget for its first document identity probe', async () => {
  let frameTreeCalls = 0
  const host = makeHost({ command: method => {
    if (method !== 'Page.getFrameTree') return undefined
    frameTreeCalls += 1
    if (frameTreeCalls !== 1) return undefined
    return new Promise(resolve => setTimeout(() => resolve({
      frameTree: { frame: { id: 'cold-frame', loaderId: 'loader-1', url: 'about:blank' } },
    }), 3_200))
  } })
  const provider = new ElectronBrowserProvider(host)
  const session = await provider.open()
  try {
    const started = Date.now()
    await provider.navigate(session, { url: 'https://example.com/' })
    assert.ok(Date.now() - started >= 3_000, 'the first frame tree really used the longer bootstrap budget')
    assert.equal(frameTreeCalls >= 1, true)
    const tabs = await provider.listTabs(session)
    assert.equal(tabs[0]?.url, 'https://example.com/')
  } finally { await provider.close(session) }
})
