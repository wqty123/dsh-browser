import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { patchText } from '../dsh-host-patch/apply.mjs'
import vm from 'node:vm'

function bridge() {
  const spec = JSON.parse(readFileSync(new URL('../dsh-host-patch/rc3.json', import.meta.url), 'utf8'))
  const preload = spec.targets.find(target => target.id === 'preload')
  const pristine = gunzipSync(readFileSync(new URL('./fixtures/dsh-host-patch/preload.before.js.gz', import.meta.url))).toString()
  const patched = patchText(pristine, preload)
  const start = patched.indexOf('function createDesktopBrowserBridge')
  const end = patched.indexOf('\n//#endregion', start)
  assert.notEqual(start, -1)
  assert.notEqual(end, -1)
  const replacement = patched.slice(start, end)
  const calls = { invoke: [], on: new Map(), off: [] }
  const electron = {
    ipcRenderer: {
      invoke(channel, payload) {
        calls.invoke.push([channel, payload])
        return Promise.resolve({ ok: true, result: { channel, payload } })
      },
      on(channel, listener) { calls.on.set(channel, listener) },
      off(channel, listener) { calls.off.push([channel, listener]) },
    },
  }
  const context = vm.createContext({ electron, console, Promise, Map, Set, Array, Object, String, Number, Boolean, Reflect, Error, JSON })
  vm.runInContext(`${replacement}\nglobalThis.createDesktopBrowserBridge = createDesktopBrowserBridge`, context)
  return { api: context.createDesktopBrowserBridge(), calls }
}

test('the generic preload bridge invokes only the dsh-browser namespace', async () => {
  const { api, calls } = bridge()
  assert.equal(typeof api.pluginBridge.invoke, 'function')
  assert.equal(typeof api.pluginBridge.on, 'function')
  assert.deepEqual(JSON.parse(JSON.stringify(await api.pluginBridge.invoke('dsh-browser:test', { value: 1 }))), {
    channel: 'dsh-browser:invoke',
    payload: { channel: 'dsh-browser:test', payload: { value: 1 } },
  })
  assert.deepEqual(JSON.parse(JSON.stringify(calls.invoke)), [['dsh-browser:invoke', { channel: 'dsh-browser:test', payload: { value: 1 } }]])
  await assert.rejects(api.pluginBridge.invoke('electron:test', {}), /dsh-browser: namespace/)
  await assert.rejects(api.pluginBridge.invoke('dsh-browser:invoke', {}), /dsh-browser: namespace/)
  assert.throws(() => api.pluginBridge.on('other:test', () => {}), /dsh-browser: namespace/)
})

test('the compatibility facade validates native events and unpacks request envelopes', async () => {
  const { api, calls } = bridge()
  assert.equal(api.nativeViews.protocolVersion, 1)
  assert.equal(api.childTabs.protocolVersion, 2)
  assert.equal(api.persistentSession, true)
  assert.equal(typeof api.nativeViews.slots.enter, 'function')
  const answer = await api.nativeViews.acquire('scope', 'workspace', true)
  assert.deepEqual(JSON.parse(JSON.stringify(answer.payload.payload)), { op: 'acquire', scope: 'scope', workspace: 'workspace', persistent: true })
  const stateListener = calls.on.get('dsh-browser:native-view-state')
  assert.equal(typeof stateListener, 'function')
  const seen = []
  api.nativeViews.onState('lease', state => seen.push(state))
  stateListener({}, { lease: 'lease', state: { stage: 'bogus', generation: 'generation' } })
  assert.deepEqual(seen, [])
  stateListener({}, { lease: 'lease', state: { stage: 'attached', generation: 'generation' } })
  assert.deepEqual(seen, [{ stage: 'attached', generation: 'generation' }])
  stateListener({}, { lease: 'lease', state: { stage: 'closed', generation: 'generation' } })
  stateListener({}, { lease: 'lease', state: { stage: 'attached', generation: 'generation' } })
  assert.deepEqual(seen.map(state => state.stage), ['attached', 'closed'], 'closed removes the lease listeners')
})

test('thin preload edits reuse each supported host line’s proven anchors', () => {
  const archives = {
    rc3: 'rc3-revision13.json.gz', rc5: 'rc5-revision13.json.gz',
    'v023-alpha2': 'v023-alpha2-revision1.json.gz', 'v023-alpha3': 'v023-alpha3-revision11.json.gz',
    'v023-alpha4': 'v023-alpha4-revision9.json.gz', 'v030-alpha1': 'v030-alpha1-revision9.json.gz',
    // rc.1 first ships the thin revision; the alpha.1 revision proves the unchanged preload anchors.
    'v030-rc1': 'v030-alpha1-revision9.json.gz',
    'v030-rc2': 'v030-alpha1-revision9.json.gz',
    'v030-rc3': 'v030-alpha1-revision9.json.gz',
    'v030-rc4': 'v030-alpha1-revision9.json.gz',
    'v030-rc5': 'v030-alpha1-revision9.json.gz',
    'v040-alpha1': 'v030-alpha1-revision9.json.gz',
    'v040-rc1': 'v030-alpha1-revision9.json.gz',
    'v040-rc2': 'v030-alpha1-revision9.json.gz',
    'v041-alpha1': 'v030-alpha1-revision9.json.gz',
  }
  for (const [name, archive] of Object.entries(archives)) {
    const current = JSON.parse(readFileSync(new URL(`../dsh-host-patch/${name}.json`, import.meta.url), 'utf8'))
    const previous = JSON.parse(gunzipSync(readFileSync(new URL(`../dsh-host-patch/${archive}`, import.meta.url))).toString())
    const currentPreload = current.targets.find(target => target.id === 'preload')
    const previousPreload = previous.targets.find(target => target.id === 'preload')
    assert.equal(currentPreload.edits.length, 4, name)
    for (const index of [0, 1, 2, 3]) assert.equal(currentPreload.edits[index].before, previousPreload.edits[index].before, `${name} preload edit ${index}`)
  }
})
