import test from 'node:test'
import assert from 'node:assert/strict'
import { pruneA11yNodes, pruneSnapshotElements, tokenizeQuery } from '../lib/tool-browser/observation-prune.js'

test('omitted or blank query leaves static snapshot and a11y observations untouched', () => {
  const elements = [
    { ref: 1, kind: 'button', label: 'Save' },
    { ref: 2, kind: 'link', label: 'Dashboard' },
  ]
  const resEmpty = pruneSnapshotElements(elements, '')
  assert.equal(resEmpty.pruned, false)
  assert.equal(resEmpty.fallback, false)
  assert.equal(resEmpty.items.length, 2)
  assert.equal(resEmpty.cited, undefined)

  const resSpace = pruneSnapshotElements(elements, '   ')
  assert.equal(resSpace.pruned, false)
  assert.equal(resSpace.fallback, false)
  assert.equal(resSpace.items.length, 2)
  assert.deepEqual(tokenizeQuery('  submit! review: comment  '), ['submit', 'review', 'comment'])
})

test('dynamic pruning keeps matching deep controls and preserves original refs', () => {
  const elements = [
    ...Array.from({ length: 40 }, (_, i) => ({
      ref: i + 1,
      kind: 'link',
      label: `workspace-service-${i}`,
      selector: `:scope>body>aside>ul>li:nth-of-type(${i + 1})>a`,
      observationInView: i < 10,
      observationChrome: true,
      observationLandmark: 'aside',
    })),
    {
      ref: 41,
      kind: 'textarea',
      label: 'Review comment input',
      selector: ':scope>body>main>div>div>textarea[name="comment_body"]',
      observationInView: true,
      observationLandmark: 'main',
    },
    {
      ref: 42,
      kind: 'button',
      label: 'Submit comment',
      selector: ':scope>body>main>div>div>button#btn-submit-comment',
      observationInView: true,
      observationLandmark: 'main',
    },
    {
      ref: 43,
      kind: 'button',
      label: 'Apply comment filter',
      selector: ':scope>body>main>div>button#btn-apply-filter',
      observationInView: false,
      observationLandmark: 'main',
    },
  ]
  const res = pruneSnapshotElements(elements, 'submit review comment filter')
  assert.equal(res.pruned, true)
  assert.equal(res.fallback, false)
  assert.deepEqual(res.items.map(el => el.ref), [41, 42, 43])
  assert.equal(res.omittedCount, 40)
  assert.deepEqual([...res.cited], [41, 42, 43])
  assert.match(res.note ?? '', /3 of 43 kept/)
})

test('a11y dynamic pruning retains ARIA combobox, matching option, and portal dialog', () => {
  const nodes = [
    { ref: 1, role: 'link', name: 'Settings', observationInView: true, observationChrome: true, observationLandmark: 'nav' },
    { ref: 2, role: 'combobox', name: 'Assign reviewer', observationInView: true, observationLandmark: 'main' },
    { ref: 3, role: 'option', name: 'Jordan Lee', observationInView: true, observationLandmark: 'main' },
    { ref: 4, role: 'option', name: 'Alex Rivera', observationInView: true, observationLandmark: 'main' },
    { ref: 5, role: 'button', name: 'Delete branch', observationInView: true, observationLandmark: 'dialog' },
  ]
  const res = pruneA11yNodes(nodes, 'assign reviewer alex')
  assert.equal(res.pruned, true)
  assert.equal(res.fallback, false)
  assert.deepEqual(res.items.map(n => n.ref), [2, 4, 5])
})

test('structural-only combobox context does not suppress zero-match fallback', () => {
  const nodes = [
    { ref: 1, role: 'combobox', name: 'Language', observationInView: true, observationLandmark: 'main' },
    { ref: 2, role: 'button', name: 'Ship it', observationInView: true, observationLandmark: 'main' },
  ]
  const res = pruneA11yNodes(nodes, 'approve change')
  assert.equal(res.pruned, false)
  assert.equal(res.fallback, true)
  assert.equal(res.items.length, 2, 'structural context alone is not a literal query match')
  assert.equal(res.cited, undefined)
  assert.match(res.note ?? '', /icon-only or synonym/)
})

test('ambiguous synonym or icon-only button falls back safely to full static observation', () => {
  const elements = [
    { ref: 1, kind: 'button', label: 'Cancel', observationInView: true, observationLandmark: 'main' },
    { ref: 2, kind: 'button', label: 'Ship it', selector: '#btn-lgtm-stamp', observationInView: true, observationLandmark: 'main' },
    { ref: 3, kind: 'link', label: 'Copy link', observationInView: true, observationLandmark: 'main' },
  ]
  const res = pruneSnapshotElements(elements, 'approve change')
  assert.equal(res.pruned, false)
  assert.equal(res.fallback, true)
  assert.equal(res.omittedCount, 0)
  assert.equal(res.cited, undefined)
  assert.equal(res.items.length, 3, 'full static observation is preserved on zero matches')
  assert.match(res.note ?? '', /icon-only or synonym/)
})
