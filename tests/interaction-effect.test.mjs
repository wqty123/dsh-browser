import test from 'node:test'
import assert from 'node:assert/strict'
import { interactionEffect } from '../lib/tool-browser/interaction-effect.js'
import { rememberObservationRefs } from '../lib/tool-browser/refs.js'

const beforeFingerprint = JSON.stringify(['https://example.com/', 'Before'])
const afterFingerprint = JSON.stringify(['https://example.com/', 'After'])

function state() {
  return { observationRefs: new Map() }
}

function browserWithSnapshot(snapshot, fingerprint = afterFingerprint) {
  return {
    execute: async () => ({ ok: true, value: fingerprint }),
    snapshot: typeof snapshot === 'function' ? snapshot : async () => snapshot,
  }
}

test('interactionEffect keeps the base receipt when no visible page change is observed', async () => {
  const result = await interactionEffect(browserWithSnapshot({ url: 'https://example.com/', elements: [], truncated: false }, beforeFingerprint), state(), undefined, 's', beforeFingerprint, { action: 'click' })
  assert.equal(result.pageChanged, false)
  assert.equal(result.state, undefined)
})

test('interactionEffect treats rows without a prior observation as new and caps them at eight', async () => {
  const elements = Array.from({ length: 10 }, (_, index) => ({ ref: index + 1, kind: 'button', label: `Button ${index + 1}`, selector: `#b${index + 1}`, x: 1, y: 1 }))
  const result = await interactionEffect(browserWithSnapshot({ url: 'https://example.com/', elements, truncated: false }), state(), undefined, 's', beforeFingerprint, { action: 'click' })
  assert.equal(result.pageChanged, true)
  assert.equal(result.state.refs.length, 8)
  assert.equal(result.state.truncated, true)
  assert.equal(result.state.refs[0].change, 'new')
})

test('interactionEffect does not invent changes across a11y and snapshot vocabularies', async () => {
  const st = state()
  rememberObservationRefs(st, 'default', 's', 'https://example.com/', 'a11y', [
    { ref: 1, role: 'button', name: 'Save', selector: '#save' },
  ])
  const result = await interactionEffect(browserWithSnapshot({
    url: 'https://example.com/', truncated: false,
    elements: [{ ref: 1, kind: 'button', label: 'Save', selector: '#save', x: 1, y: 1 }],
  }), st, undefined, 's', beforeFingerprint, { action: 'click' })
  assert.deepEqual(result.state.refs, [])
})

test('interactionEffect fails soft when post-action observation itself fails', async () => {
  const browser = {
    execute: async () => ({ ok: true, value: afterFingerprint }),
    snapshot: async () => { throw new Error('snapshot gone') },
  }
  const result = await interactionEffect(browser, state(), undefined, 's', beforeFingerprint, { action: 'click' })
  assert.equal(result.pageChanged, true)
  assert.equal(result.state, undefined)
})

test('interactionEffect does not swallow post-action cancellation', async () => {
  const browser = {
    execute: async () => ({ ok: true, value: afterFingerprint }),
    snapshot: async () => {
      const error = new Error('aborted')
      error.name = 'AbortError'
      throw error
    },
  }
  await assert.rejects(interactionEffect(browser, state(), undefined, 's', beforeFingerprint, { action: 'click' }), /aborted/)
})

test('interactionEffect compares no-selector rows, kind changes, frame evidence and page epochs', async () => {
  const st = state()
  rememberObservationRefs(st, 'default', 's', 'https://example.com/', 'snapshot', [
    { ref: 1, kind: 'button', label: 'Same', selector: '' },
    { ref: 2, kind: 'button', label: 'Kinded', selector: '#kinded' },
  ])
  const browser = {
    execute: async () => ({ ok: true, value: afterFingerprint }),
    pageEpoch: async () => ({ frameId: 'f', loaderId: 'l', url: 'https://example.com/' }),
    snapshot: async () => ({
      url: 'https://example.com/', truncated: false,
      elements: [
        { ref: 1, kind: 'button', label: 'Same', selector: '', x: 1, y: 1 },
        { ref: 2, kind: 'input', label: 'Kinded', selector: '#kinded', x: 1, y: 1, frame: true },
      ],
    }),
  }
  const result = await interactionEffect(browser, st, undefined, 's', beforeFingerprint, { action: 'click' })
  assert.deepEqual(result.state.refs, [{ ref: 2, kind: 'input', label: 'Kinded', change: 'changed', selector: '#kinded', frame: true }])
})

test('interactionEffect tolerates missing snapshot support and pageEpoch failure', async () => {
  const noSnapshot = { execute: async () => ({ ok: true, value: afterFingerprint }) }
  const missing = await interactionEffect(noSnapshot, state(), undefined, 's', beforeFingerprint, { action: 'click' })
  assert.equal(missing.state, undefined)
  const browser = {
    execute: async () => ({ ok: true, value: afterFingerprint }),
    pageEpoch: async () => { throw new Error('epoch gone') },
    snapshot: async () => ({ url: 'https://example.com/', truncated: false, elements: [] }),
  }
  const result = await interactionEffect(browser, state(), undefined, 's', beforeFingerprint, { action: 'click' })
  assert.deepEqual(result.state.refs, [])
})

test('interactionEffect keeps surviving refs stable when a control is inserted before them', async () => {
  const st = state()
  rememberObservationRefs(st, 'default', 's', 'https://example.com/', 'snapshot', [
    { ref: 1, kind: 'button', label: 'First', selector: '#first' },
    { ref: 2, kind: 'button', label: 'Submit', selector: '#submit' },
  ])
  const result = await interactionEffect(browserWithSnapshot({
    url: 'https://example.com/', truncated: false,
    elements: [
      { ref: 1, kind: 'button', label: 'Inserted', selector: '#inserted', x: 1, y: 1 },
      { ref: 2, kind: 'button', label: 'First', selector: '#first', x: 1, y: 1 },
      { ref: 3, kind: 'button', label: 'Submit', selector: '#submit', x: 1, y: 1 },
    ],
  }), st, undefined, 's', beforeFingerprint, { action: 'click' })
  assert.deepEqual(result.state.refs, [{ ref: 3, kind: 'button', label: 'Inserted', change: 'new', selector: '#inserted' }])
  const entry = st.observationRefs.get('default\0s')
  assert.equal(entry.targets.get(2).value, '#submit')
  assert.equal(entry.targets.get(3).value, '#inserted')
})

test('interactionEffect does not reuse raw ref numbers after navigation or across deep roots', async () => {
  const st = state()
  rememberObservationRefs(st, 'default', 's', 'https://example.com/old', 'snapshot', [
    { ref: 1, kind: 'button', label: 'Submit', selector: '#submit' },
  ])
  const navigated = await interactionEffect(browserWithSnapshot({
    url: 'https://example.com/new', truncated: false,
    elements: [{ ref: 1, kind: 'button', label: 'Submit', selector: '#submit', x: 1, y: 1 }],
  }), st, undefined, 's', beforeFingerprint, { action: 'click' })
  assert.equal(navigated.state.refs[0].ref, 2)

  const st2 = state()
  rememberObservationRefs(st2, 'default', 's', 'https://example.com/', 'snapshot', [
    { ref: 1, kind: 'button', label: 'Same', selector: 'body>div>button', rootIndex: 0 },
  ])
  const crossRoot = await interactionEffect(browserWithSnapshot({
    url: 'https://example.com/', truncated: false,
    elements: [{ ref: 1, kind: 'button', label: 'Same', selector: 'body>div>button', rootIndex: 2, x: 1, y: 1 }],
  }), st2, undefined, 's', beforeFingerprint, { action: 'click' })
  assert.equal(crossRoot.state.refs[0].ref, 2)
})


test('interactionEffect reports a fresh ref for the second indistinguishable duplicate', async () => {
  const st = state()
  rememberObservationRefs(st, 'default', 's', 'https://example.com/', 'snapshot', [
    { ref: 1, kind: 'button', label: 'Same', selector: 'button:nth-of-type(1)' },
  ])
  const result = await interactionEffect(browserWithSnapshot({
    url: 'https://example.com/', truncated: false,
    elements: [
      { ref: 1, kind: 'button', label: 'Same', selector: 'button:nth-of-type(1)', x: 1, y: 1 },
      { ref: 2, kind: 'button', label: 'Same', selector: 'button:nth-of-type(1)', x: 2, y: 1 },
    ],
  }), st, undefined, 's', beforeFingerprint, { action: 'click' })
  assert.deepEqual(result.state.refs.map(row => [row.ref, row.change]), [[2, 'new']])
})
