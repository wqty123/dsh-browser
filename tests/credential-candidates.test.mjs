import { test } from 'node:test'
import assert from 'node:assert/strict'
import { publishCredentialCandidate, credentialCandidate, consumeCredentialCandidate, discardCredentialCandidates } from '../src/client/browser/credential-candidates.ts'

test('credential candidates are scoped, overwritten, erased and expire', t => {
  let now = 1_800_000_000_000
  t.mock.method(Date, 'now', () => now)
  const first = publishCredentialCandidate({ owner: 'session', pageId: 'page', url: 'https://example.com/login', username: 'user', password: 'secret-one' })
  assert.equal(first.origin, 'https://example.com')
  assert.equal(credentialCandidate('session', 'page'), first)
  assert.equal(credentialCandidate('other', 'page'), undefined)
  const second = publishCredentialCandidate({ owner: 'session', pageId: 'page', url: 'https://example.com/login', username: 'user', password: 'secret-two' })
  assert.equal(first.password, '')
  assert.equal(credentialCandidate('session', 'page'), second)
  now += 2 * 60_000
  assert.equal(credentialCandidate('session', 'page'), undefined)

  const third = publishCredentialCandidate({ owner: 'session', pageId: 'page', url: 'https://example.com/login', username: 'user', password: 'secret-three' })
  consumeCredentialCandidate(third)
  assert.equal(third.password, '')
  assert.equal(credentialCandidate('session', 'page'), undefined)
  assert.equal(publishCredentialCandidate({ owner: 'session', pageId: 'page', url: 'file:///tmp/x', username: 'user', password: 'secret' }), undefined)

  const closed = publishCredentialCandidate({ owner: 'session', pageId: 'closed-page', url: 'https://example.com/login', username: 'user', password: 'closed-secret' })
  discardCredentialCandidates('session', 'closed-page')
  assert.equal(closed.password, '')
  assert.equal(credentialCandidate('session', 'closed-page'), undefined)
})
