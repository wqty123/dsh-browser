import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { makeHost } from './helpers/provider-host.mjs'

// Native Desktop 0.3.0-rc.5 publishes 'attached' between Page.navigate's commit and did-navigate's
// document acknowledgement. A document-bound command in that window is refused; it is a phase of
// this navigation, not a failed load, so settleDocument must wait instead of quarantining the guest.
test('a transient native document-stage refusal during settle is retried to a usable page', async () => {
  let refusals = 2
  const host = makeHost({ command(method) {
    if (method === 'Page.createIsolatedWorld' && refusals > 0) {
      refusals -= 1
      throw Object.assign(new Error('dsh-builtin-browser: sidebar command failed: BROWSER_DOCUMENT_UNACKNOWLEDGED'), { code: 'BROWSER_DOCUMENT_UNACKNOWLEDGED' })
    }
  } })
  const provider = new ElectronBrowserProvider(host)
  const session = await provider.open()
  await provider.navigate(session, { url: 'https://weibo.com/' })
  assert.equal(refusals, 0)
  const tabs = await provider.listTabs(session)
  assert.equal(tabs.find(tab => tab.active).url, 'https://weibo.com/')
  assert.equal(host.events.terminate, 0, 'the settled guest is not quarantined')
  await provider.close(session)
})
