import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const body = readFileSync(new URL('../src/client/view/BrowserBody.tsx', import.meta.url), 'utf8')

test('native credential capture uses lease-scoped host commands and the existing transient prompt path', () => {
  for (const required of [
    'DshBrowser.armCredentialCapture',
    'DshBrowser.pollCredentialCapture',
    'DshBrowser.disarmCredentialCapture',
    'publishCredentialCandidate({ owner, pageId, url: value.url',
    '<CredentialSavePrompt owner={sessionId} pageId={pageId} t={t} />',
  ]) assert.ok(body.includes(required), required)
  assert.match(body, /setTimeout\(\(\) => \{ void tick\(\) \}, 1_000\)/, 'polling is bounded instead of holding a host command open')
  assert.ok(body.includes('maxWaitMs: 600_000'), 'capture remains armed through a realistic login pause without becoming unbounded')
  assert.ok(body.includes('Date.now() - armedAt > 300_000'), 'the client refreshes the bounded host capture before it expires')
  assert.ok(body.includes('event.isTrusted !== true'), 'a trusted user correction clears the autofill suppression')
  assert.match(body, /failures \+= 1[\s\S]{0,240}setTimeout\(\(\) => \{ void tick\(\) \}, Math\.min\(5_000, 1_000 \* failures\)\)/, 'navigation-time native command failures back off instead of retiring the pump')
  assert.doesNotMatch(body, /catch \{\s+stopped = true/s, 'one transient native command error must not permanently stop capture')
})

test('native autofill is marked so capture does not prompt for the password the plugin just filled', () => {
  assert.ok(body.includes('passwordInput.__dshBrowserAutofilled = true'))
  const patch = readFileSync(new URL('../dsh-host-patch/sources/main/0019-feat-desktop-capture-native-sidebar-credential-candi.patch.gz', import.meta.url))
  assert.ok(patch.length > 0)
})
