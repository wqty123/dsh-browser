import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionOperationJournal } from '../lib/browser/session-journal.js'

test('operation journal owns sequencing, isolation, truncation, and clearing', () => {
  const journal = new SessionOperationJournal()
  journal.record('browser:a', 'navigate', { url: 'https://a.test/' }, true)
  journal.record('browser:a', 'click', { x: 1, y: 2 }, true)
  journal.record('browser:b', 'key', { key: 'Enter' }, true)

  assert.deepEqual(journal.entries('browser:a').map(entry => [entry.seq, entry.action]), [[1, 'navigate'], [2, 'click']])
  assert.deepEqual(journal.entries('browser:b').map(entry => [entry.seq, entry.action]), [[1, 'key']])

  for (let i = 0; i < 510; i++) journal.record('browser:a', 'execute', { script: String(i) }, true)
  const bounded = journal.entries('browser:a')
  assert.equal(bounded.length, 500)
  assert.equal(bounded.at(-1).seq, 512, 'sequence numbers survive truncation')

  journal.clear('browser:a')
  assert.deepEqual(journal.entries('browser:a'), [])
  journal.record('browser:a', 'navigate', { url: 'https://again.test/' }, true)
  assert.equal(journal.entries('browser:a')[0].seq, 1, 'a cleared session starts a clean journal')
  assert.equal(journal.entries('browser:b')[0].seq, 1, 'clearing is isolated')
})
