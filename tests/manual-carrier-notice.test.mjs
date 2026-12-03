import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { zh, en, ja, es, fr, de, ru, pt } from '../src/client/locales.ts'

test('the Web iframe manual carrier exposes a localized automation limitation', () => {
  for (const locale of [zh, en, ja, es, fr, de, ru, pt]) {
    assert.equal(typeof locale['manual.automationUnavailable'], 'string')
    assert.ok(locale['manual.automationUnavailable'].length > 20)
  }
  const body = readFileSync(new URL('../src/client/view/BrowserBody.tsx', import.meta.url), 'utf8')
  assert.match(body, /sandboxed !== undefined && <p className=\{css\.manualNotice\} role="status">\{t\('manual\.automationUnavailable'\)\}<\/p>/)
  const styles = readFileSync(new URL('../src/client/view/Browser.module.css', import.meta.url), 'utf8')
  assert.match(styles, /\.manualNotice\s*\{/)
})
