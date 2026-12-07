import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DocumentPolicyStripStream } from '../lib/host/guest-html-stream.js'

function transform(input, chunkSize, xml = false) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input, 'latin1')
  const stream = new DocumentPolicyStripStream(xml)
  const parts = []
  for (let index = 0; index < bytes.length; index += chunkSize) parts.push(stream.write(bytes.subarray(index, index + chunkSize)))
  parts.push(stream.end())
  return Buffer.concat(parts)
}

test('meta CSP removal is stable across chunk boundaries', () => {
  const policy = '<meta http-equiv="Content-Security-Policy" content="font-src none">'
  const reportOnly = '<meta http-equiv="Content-Security-Policy-Report-Only" content="font-src none">'
  const html = `<html><head><meta charset="utf-8">${policy}${reportOnly}</head><body>ok</body></html>`
  const expected = html.replace(policy, '').replace(reportOnly, '')
  for (const size of [1, 2, 3, 7, 64, 4096]) assert.equal(transform(html, size).toString('latin1'), expected)
})

test('meta markup inside comments and raw-text elements passes through unchanged', () => {
  const policy = '<meta http-equiv="Content-Security-Policy" content="font-src none">'
  for (const html of [
    `<!-- ${policy} --><p>ok</p>`,
    `<script>${policy}</script><p>ok</p>`,
    `<style>${policy}</style><p>ok</p>`,
    `<textarea>${policy}</textarea><p>ok</p>`,
  ]) {
    for (const size of [1, 5, 4096]) assert.equal(transform(html, size).toString('latin1'), html)
  }
})

test('non-policy meta tags and non-UTF8 bytes keep their exact bytes', () => {
  const legacyPolicy = '<meta http-equiv="X-Content-Security-Policy" content="x">'
  const charset = '<meta charset="utf-8">'
  const input = Buffer.concat([
    Buffer.from(legacyPolicy + charset + '<p>caf', 'latin1'),
    Buffer.from([0xe9, 0xff, 0x00]),
    Buffer.from('</p>', 'latin1'),
  ])
  const output = transform(input, 2)
  assert.deepEqual(output, input)
})

test('an oversized markup token passes through instead of breaking the response', () => {
  const meta = '<meta http-equiv="Content-Security-Policy" content="' + 'x'.repeat(64 * 1024 + 1) + '">'
  assert.equal(transform(meta, 1024).toString('latin1'), meta)
})

test('a long image tag split across streams passes through byte-for-byte', () => {
  const policy = '<meta http-equiv="Content-Security-Policy" content="font-src none">'
  const image = '<img src="/pixel.png" alt="' + 'x'.repeat(70 * 1024) + '">'
  const html = '<p>before</p>' + image + policy + '<p>after</p>'
  for (const size of [977, 4096]) assert.equal(transform(html, size).toString('latin1'), html.replace(policy, ''))
})

test('XHTML self-closing raw-text tags do not swallow the following policy meta', () => {
  const policy = '<meta http-equiv="Content-Security-Policy" content="font-src none"/>'
  const html = `<script type="text/javascript" src="/x.js"></script><script/>${policy}<p>ok</p>`
  assert.equal(transform(html, 3, true).toString('latin1'), html.replace(policy, ''))
})

test('paired XHTML policy meta elements are removed with their end tag', () => {
  const policy = '<meta http-equiv="Content-Security-Policy" content="font-src none"></meta>'
  const html = `<script/>${policy}<p>ok</p>`
  assert.equal(transform(html, 3, true).toString('latin1'), '<script/><p>ok</p>')
})

test('whitespace-padded paired XHTML policy metas are removed across chunks', () => {
  const policy = '<meta http-equiv="Content-Security-Policy" content="font-src none">'
  const html = `${policy} \n\t</meta  ><p>ok</p>`
  assert.equal(transform(html, 2, true).toString('latin1'), '<p>ok</p>')
})

test('XHTML policy metas with content stay intact instead of orphaning their end tag', () => {
  const policy = '<meta http-equiv="Content-Security-Policy" content="font-src none">'
  const html = `${policy}<!-- note --></meta><p>ok</p>`
  assert.equal(transform(html, 3, true).toString('latin1'), html)
})

test('an oversized paired XHTML policy meta passes through with its end tag', () => {
  const open = '<meta http-equiv="Content-Security-Policy" content="' + 'x'.repeat(64 * 1024 + 1) + '">'
  const html = open + '</meta><p>ok</p>'
  assert.equal(transform(html, 1024, true).toString('latin1'), html)
})

test('an unclosed XHTML policy meta passes through instead of consuming the page', () => {
  const policy = '<meta http-equiv="Content-Security-Policy" content="font-src none">'
  const html = `${policy}<p>ok</p>`
  assert.equal(transform(html, 3, true).toString('latin1'), html)
})

test('an XHTML policy meta at end of stream passes through literally', () => {
  const policy = '<meta http-equiv="Content-Security-Policy" content="font-src none">'
  assert.equal(transform(policy, 3, true).toString('latin1'), policy)
})

test('an unfinished XHTML policy end tag is bounded and passes through literally', () => {
  const policy = '<meta http-equiv="Content-Security-Policy" content="font-src none">'
  const unfinished = '</meta' + 'x'.repeat(1024)
  const html = policy + unfinished + '<p>ok</p>'
  assert.equal(transform(html, 17, true).toString('latin1'), html)
})

test('incomplete markup at end of stream passes through literally', () => {
  const html = '<p>ok</p><meta http-equiv="Content-Security-Policy"'
  assert.equal(transform(html, 3).toString('latin1'), html)
})
