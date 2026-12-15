import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DocumentRewriteStream } from '../src/host/guest-html-rewrite.ts'
import { guestPath } from '../src/host/guest-paths.ts'

test('HTML rewriting streams bytes before the upstream document completes', () => {
  const stream = new DocumentRewriteStream({ base: new URL('https://ordinary.example/dir/page') })
  const first = Buffer.from(stream.write(Buffer.from('<img src="/actual.png">'))).toString('utf8')
  assert.ok(first.includes(guestPath('https://ordinary.example/actual.png')))
  assert.equal(Buffer.from(stream.write(Buffer.from('<p>tail'))).toString('utf8'), '<p>tail')
  assert.equal(Buffer.from(stream.end()).toString('utf8'), '')
})

test('streaming rewriting preserves doctypes and UTF-8 across chunk boundaries', () => {
  const base = new URL('https://ordinary.example/dir/page')
  const stream = new DocumentRewriteStream({ base })
  const output = Buffer.concat([
    stream.write(Buffer.from('<!doctype html><html><body><a href="/' + String.fromCodePoint(0x4e2d))),
    stream.write(Buffer.from(String.fromCodePoint(0x6587) + '">' + String.fromCodePoint(0x4e2d, 0x6587))),
    stream.write(Buffer.from('</a></body></html>')),
    stream.end(),
  ]).toString('utf8')
  assert.match(output, /^<!doctype html>/iu)
  assert.ok(output.includes(guestPath('https://ordinary.example/%E4%B8%AD%E6%96%87')))
  assert.ok(output.includes('>' + String.fromCodePoint(0x4e2d, 0x6587) + '</a>'))
})

test('HTML treats CDATA syntax as a bogus comment and keeps rewriting after it', () => {
  const stream = new DocumentRewriteStream({ base: new URL('https://ordinary.example/dir/page') })
  const output = Buffer.concat([
    stream.write(Buffer.from("<html><head><![CDATA['bogus]></head><body><img src=\"/after.png\">")),
    stream.end(),
  ]).toString('utf8')
  assert.ok(output.includes(guestPath('https://ordinary.example/after.png')))
})

test('inline script navigation is rewritten while string text remains unchanged', () => {
  const stream = new DocumentRewriteStream({ base: new URL('https://ordinary.example/page') })
  const output = Buffer.concat([
    stream.write(Buffer.from('<html><body><script>location.replace("https://weibo.com/"); const text="location.replace(x)"; window.location.href="/next"</script>')),
    stream.write(Buffer.from('<script>window.location = "/top"</script></body></html>')),
    stream.end(),
  ]).toString('utf8')
  assert.ok(output.includes('__dshGuestLocation.replace("https://weibo.com/")'))
  assert.ok(output.includes('const text="location.replace(x)"'))
  assert.ok(output.includes('__dshGuestLocation.href="/next"'))
  assert.ok(output.includes('__dshGuestLocation.href= "/top"'))
})

test('XML CDATA streams incrementally without buffering the section', () => {
  const stream = new DocumentRewriteStream({ base: new URL('https://ordinary.example/page'), xml: true })
  const first = stream.write(Buffer.from('<html><body><![CDATA[first segment'))
  const second = stream.write(Buffer.from(' second segment'))
  assert.equal(Buffer.from(first).toString('utf8'), '<html><body><![CDATA[first segme')
  assert.equal(Buffer.from(second).toString('utf8'), 'nt second segme')
  assert.equal(Buffer.from(stream.end()).toString('utf8'), 'nt')
})

test('XML CDATA chunk output does not split Unicode surrogate pairs', () => {
  const stream = new DocumentRewriteStream({ base: new URL('https://ordinary.example/page'), xml: true })
  const emoji = String.fromCodePoint(0x1f600)
  const output = Buffer.concat([
    stream.write(Buffer.from('<html><body><![CDATA[' + emoji + 'x')),
    stream.write(Buffer.from(' tail]]>')),
    stream.end(),
  ]).toString('utf8')
  assert.ok(output.includes(emoji + 'x tail]]>'))
})
