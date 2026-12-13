import test from 'node:test'
import assert from 'node:assert/strict'
import { createState } from '../lib/tool-browser/state.js'
import { latestObservationRefs, rememberObservationRefs, resolveTargetRef } from '../lib/tool-browser/refs.js'

function browserWithUrl(url, mutationAt = 0) {
  return {
    pageOperation: async (_session, request) => request.operation === 'probe' && request.method === 'summary'
      ? { ok: true, value: JSON.stringify({ url, lastMutationAt: mutationAt }) }
      : { ok: false, exception: 'unexpected operation' },
  }
}

test('snapshot refs resolve back to semantic targets without model translation', async () => {
  const state = createState()
  rememberObservationRefs(state, 'task', 'session', 'https://example.test/', 'snapshot', [
    { ref: 1, kind: 'button', label: 'Save', selector: '#save' },
    { ref: 2, kind: 'button', label: 'Delete' },
    { ref: 3, kind: 'button', label: 'Delete' },
  ])
  const browser = browserWithUrl('https://example.test/')
  assert.deepEqual(await resolveTargetRef(browser, state, 'task', 'session', { ref: 1 }, undefined, 'test'), { by: 'css', value: '#save' })
  assert.deepEqual(await resolveTargetRef(browser, state, 'task', 'session', { ref: '[3]' }, undefined, 'test'), { by: 'text', value: 'delete', index: 1 })
})

test('stale or unknown refs fail closed with recovery instructions', async () => {
  const state = createState()
  rememberObservationRefs(state, 'task', 'session', 'https://example.test/', 'snapshot', [{ ref: 1, kind: 'button', label: 'Save' }])
  await assert.rejects(
    resolveTargetRef(browserWithUrl('https://example.test/next'), state, 'task', 'session', { ref: 1 }, undefined, 'test'),
    /stale_ref: the page navigated/,
  )
  await assert.rejects(
    resolveTargetRef(browserWithUrl('https://example.test/'), state, 'task', 'session', { ref: 9 }, undefined, 'test'),
    /stale_ref: ref 9 is not in the latest snapshot/,
  )
  await assert.rejects(
    resolveTargetRef(browserWithUrl('https://example.test/'), state, 'other', 'session', { ref: 1 }, undefined, 'test'),
    /stale_ref: no snapshot\/a11y observation/,
  )
})

test('a new observation replaces the previous ref generation', async () => {
  const state = createState()
  rememberObservationRefs(state, 'task', 'session', 'https://example.test/', 'snapshot', [{ ref: 1, kind: 'button', label: 'Old' }])
  rememberObservationRefs(state, 'task', 'session', 'https://example.test/', 'a11y', [{ ref: 1, role: 'button', name: 'New', selector: '#new' }])
  assert.deepEqual(await resolveTargetRef(browserWithUrl('https://example.test/'), state, 'task', 'session', { ref: 1 }, undefined, 'test'), { by: 'css', value: '#new' })
})


test('tolerant ref spellings and page epochs bound one observation generation', async () => {
  const state = createState()
  const epoch = { frameId: 'frame-1', loaderId: 'loader-1', url: 'https://example.test/' }
  rememberObservationRefs(state, 'task', 'session', 'https://example.test/', 'snapshot', [{ ref: 3, kind: 'button', label: 'Save', selector: '#save' }], epoch)
  const browser = {
    ...browserWithUrl('https://example.test/'),
    pageEpoch: async () => epoch,
  }
  for (const spelling of [3, '3', 'e3', 'E3', 'ref=e3', 'ref = 3', '@3', '@e3', '[ref=3]', '[ e3 ]']) {
    assert.deepEqual(await resolveTargetRef(browser, state, 'task', 'session', { ref: spelling }, undefined, 'test'), { by: 'css', value: '#save' }, spelling)
  }
  browser.pageEpoch = async () => ({ frameId: 'frame-1', loaderId: 'loader-2', url: 'https://example.test/' })
  await assert.rejects(resolveTargetRef(browser, state, 'task', 'session', { ref: 3 }, undefined, 'test'), /stale_ref: ref 3 is not valid/)
})

test('observation refs evict only the oldest generation beyond the bounded cache', async () => {
  const state = { observationRefs: new Map() }
  const rows = [{ ref: 1, kind: 'button', label: 'Save', selector: '#save' }]
  for (let index = 0; index < 64; index += 1) rememberObservationRefs(state, `task-${index}`, 'session', 'https://example.test/', 'snapshot', rows)
  assert.equal(state.observationRefs.size, 64)
  rememberObservationRefs(state, 'task-new', 'session', 'https://example.test/', 'snapshot', rows)
  assert.equal(state.observationRefs.size, 64)
  assert.equal(state.observationRefs.has('task-0\0session'), false)
  assert.equal(state.observationRefs.has('task-new\0session'), true)
})

test('refs fail closed when the DOM mutates after the observation', async () => {
  const state = createState()
  rememberObservationRefs(state, 'task', 'session', 'https://example.test/', 'snapshot', [{ ref: 1, kind: 'button', label: 'Save', selector: '#save' }])
  await assert.rejects(
    resolveTargetRef(browserWithUrl('https://example.test/', Date.now() + 10), state, 'task', 'session', { ref: 1 }, undefined, 'test'),
    /stale_ref: the DOM mutated after snapshot refs were captured/,
  )
})

test('same selectors in different deep-DOM roots keep independent ref targets', async () => {
  const state = createState()
  rememberObservationRefs(state, 'task', 'session', 'https://example.test/', 'snapshot', [
    { ref: 1, kind: 'button', label: 'Save', selector: 'body>div>button', rootIndex: 0 },
    { ref: 2, kind: 'button', label: 'Save', selector: 'body>div>button', rootIndex: 2 },
  ])
  const browser = browserWithUrl('https://example.test/')
  assert.deepEqual(await resolveTargetRef(browser, state, 'task', 'session', { ref: 1 }, undefined, 'test'), { by: 'css', value: 'body>div>button', rootIndex: 0 })
  assert.deepEqual(await resolveTargetRef(browser, state, 'task', 'session', { ref: 2 }, undefined, 'test'), { by: 'css', value: 'body>div>button', rootIndex: 2 })
})

test('narrow searches keep the full observation baseline but expose only cited refs', async () => {
  const state = createState()
  rememberObservationRefs(state, 'task', 'session', 'https://example.test/', 'a11y', [
    { ref: 1, role: 'button', name: 'Unchanged', selector: '#unchanged' },
    { ref: 2, role: 'button', name: 'Hit', selector: '#hit' },
  ], undefined, new Set([2]))
  assert.equal(latestObservationRefs(state, 'task', 'session').rows.length, 2, 'unchanged rows remain available for post-action comparison')
  assert.deepEqual(await resolveTargetRef(browserWithUrl('https://example.test/'), state, 'task', 'session', { ref: 2 }, undefined, 'test'), { by: 'css', value: '#hit' })
  await assert.rejects(resolveTargetRef(browserWithUrl('https://example.test/'), state, 'task', 'session', { ref: 1 }, undefined, 'test'), /stale_ref/)
})

test('frame and backend-node evidence survives ref resolution for CDP-scoped interaction', async () => {
  const state = createState()
  rememberObservationRefs(state, 'task', 'session', 'https://example.test/', 'snapshot', [
    { ref: 1, kind: 'input', label: 'Card number', selector: ':scope>body>input', rootIndex: 0, frame: true, frameTargetId: 'frame-target', frameId: 'frame-id', frameOrigin: 'https://pay.example', x: 120, y: 40 },
    { ref: 2, kind: 'input', label: 'Closed card', selector: '', backendNodeId: 42, closedShadow: true, frameTargetId: 'frame-target', frameId: 'frame-id', x: 160, y: 40 },
  ])
  const browser = browserWithUrl('https://example.test/')
  assert.deepEqual(await resolveTargetRef(browser, state, 'task', 'session', { ref: 1 }, undefined, 'test'), {
    by: 'css', value: ':scope>body>input', rootIndex: 0,
    frameTargetId: 'frame-target', frameId: 'frame-id', frameOrigin: 'https://pay.example', x: 120, y: 40,
  })
  assert.deepEqual(await resolveTargetRef(browser, state, 'task', 'session', { ref: 2 }, undefined, 'test'), {
    by: 'css', value: 'closed card', backendNodeId: 42, closedShadow: true,
    frameTargetId: 'frame-target', frameId: 'frame-id', x: 160, y: 40,
  })
})
