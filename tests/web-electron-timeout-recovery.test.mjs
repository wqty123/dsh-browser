import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ElectronBrowserProvider } from '../lib/browser-electron/provider.js'
import { RemoteElectronViewHost } from '../lib/browser-electron/remote-host.js'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-web-electron-timeout-'))
const fixture = fileURLToPath(new URL('./fixtures/deadline-host-child.mjs', import.meta.url))
const hostMainSource = readFileSync(fileURLToPath(new URL('../src/browser-electron/host-main.ts', import.meta.url)), 'utf8')

test('Web Electron forwards the caller deadline over RPC', async () => {
  const host = new RemoteElectronViewHost(fixture, process.execPath)
  try {
    const view = host.createView()
    const deadline = Date.now() + 10_000
    const result = await view.sendCommand('Runtime.evaluate', { expression: '1' }, { deadline })
    assert.equal(result.deadline, deadline, 'RemoteView passes CommandOptions.deadline to the host child')
  } finally { host.dispose() }
})

test('a Web Electron execute timeout enters quarantine recovery instead of a fixed host timeout failure', async () => {
  const host = new RemoteElectronViewHost(fixture, process.execPath)
  const provider = new ElectronBrowserProvider(host)
  try {
    const session = await provider.open('web-electron-timeout-regression')
    const before = (await provider.listTabs(session))[0]
    await assert.rejects(
      provider.execute(session, { script: '__DSH_TEST_HANG__()', timeoutMs: 30 }),
      error => error?.code === 'BROWSER_EXECUTE_TIMEOUT',
    )
    let after
    for (let i = 0; i < 100; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      try { after = await provider.execute(session, { script: '__DSH_TEST_RECOVERED__', timeoutMs: 200 }); break } catch (error) {
        if (error?.code !== 'BROWSER_GUEST_QUARANTINED') throw error
      }
    }
    assert.ok(after, 'the quarantine cleared and a fresh execute succeeded')
    assert.equal(after.ok, true)
    assert.equal(after.value, 'recovered-after-terminate', 'terminateExecution was issued and the same tab became usable again')
    assert.equal((await provider.listTabs(session))[0].id, before.id, 'recovery keeps the tab id')
  } finally { host.dispose() }
})

test('host-main honors a caller deadline and treats terminateExecution as recovery control plane', () => {
  assert.match(hostMainSource, /typeof msg\.deadline === 'number'/)
  assert.match(hostMainSource, /Math\.max\(1, msg\.deadline - Date\.now\(\) \+ 1_000\)/)
  assert.match(hostMainSource, /onRuntimeTerminate\?\.\(\)/)
  assert.match(hostMainSource, /op === 'command' && msg\.method === 'Runtime\.terminateExecution'/)
  assert.match(hostMainSource, /queue = Promise\.resolve\(\)/)
})
