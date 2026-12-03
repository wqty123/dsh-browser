import { test } from 'node:test'
import assert from 'node:assert/strict'

import { PreferredBrowserViewHost } from '../lib/browser-electron/preferred-browser.js'

test('the preferred host disposal awaits the selected fallback carrier teardown', async () => {
  let release = () => {}
  const fallback = {
    createView() { throw new Error('unused') },
    destroyView() {},
    dispose() { return new Promise(resolve => { release = resolve }) },
  }
  const host = new PreferredBrowserViewHost('edge', fallback, undefined, 1)
  const disposal = host.dispose()
  let settled = false
  void Promise.resolve(disposal).then(() => { settled = true })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(settled, false)
  release()
  await disposal
  assert.equal(settled, true)
})
