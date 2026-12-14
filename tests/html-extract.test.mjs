import test from 'node:test'
import assert from 'node:assert/strict'
import { extractHtml } from '../lib/tool-browser/html-extract.js'

test('html extraction converts simple tables to GFM markdown', () => {
  const out = extractHtml('<table><tr><th>Name</th><th>Price</th></tr><tr><td>Basic</td><td>$10</td></tr></table>')
  assert.match(out.markdown, /\| Name \| Price \|\n\| --- \| --- \|\n\| Basic \| \$10 \|/)
  assert.equal(out.hasComplexTable, false)
})

test('html extraction preserves complex tables as pruned table HTML', () => {
  const html = '<table class="x"><caption>Plans</caption><tr><th colspan="2">Feature</th></tr><tr><td>A</td><td rowspan="2">B</td></tr></table>'
  const out = extractHtml(html)
  assert.equal(out.hasComplexTable, true)
  assert.match(out.markdown, /<table>/)
  assert.match(out.markdown, /colspan="2"/)
  assert.match(out.markdown, /rowspan="2"/)
  assert.doesNotMatch(out.markdown, /class=/)
  assert.match(out.cleanHtml, /^<table>/)
  assert.match(out.cleanHtml, /<caption>Plans<\/caption>/)
})

test('html extraction preserves preformatted code and nested lists', () => {
  const html = '<pre><code class="language-js">if (ok) {\n  run()\n}</code></pre><ul><li>one<ul><li>nested</li></ul></li><li>two</li></ul><ol><li>first</li><li>second</li></ol>'
  const out = extractHtml(html)
  assert.match(out.markdown, /```js\nif \(ok\) \{\n  run\(\)\n\}\n```/)
  assert.match(out.markdown, /- one\n  - nested\n- two/)
  assert.match(out.markdown, /1\. first\n2\. second/)
  assert.match(out.cleanHtml, /<pre><code>if \(ok\) \{\n  run\(\)\n\}<\/code><\/pre>/)
})

test('html extraction strips page chrome and scopes main content', () => {
  const filler = 'useful content '.repeat(20)
  const html = `<html><head><title>Page title</title><style>bad</style><script>bad()</script></head><body><nav>navigation</nav><main><article><p>${filler}</p><svg><path/></svg></article></main><aside>aside</aside><footer>footer</footer></body></html>`
  const out = extractHtml(html)
  assert.equal(out.title, 'Page title')
  assert.match(out.markdown, /useful content/)
  assert.doesNotMatch(out.markdown, /navigation|aside|footer|bad\(\)/)
  assert.doesNotMatch(out.cleanHtml, /<script|<style|<svg|<nav|<footer|<aside/)
})

test('clean_html allowlists attributes and strips unsafe URLs and wrappers', () => {
  const html = '<div class="outer" onclick="x()"><span style="color:red"><p>Hello</p></span></div><a href="javascript:alert(1)" data-x="1" title="bad">bad link</a><a href="vbscript:alert(1)">vb</a><a href="java\tscript:alert(1)">tabbed</a><a href="data:text/html,<script>x</script>">data</a><a href="https://example.test" aria-label="good">good</a><img src="data:image/png;base64,' + 'x'.repeat(200) + '" alt="pix">'
  const out = extractHtml(html)
  assert.match(out.cleanHtml, /<p>Hello<\/p>/)
  assert.doesNotMatch(out.cleanHtml, /class=|style=|onclick=|data-x=|javascript:|vbscript:|data:|data:image/)
  assert.match(out.cleanHtml, /<a title="bad">bad link<\/a>/)
  assert.match(out.cleanHtml, /<a>vb<\/a>/)
  assert.match(out.cleanHtml, /<a>tabbed<\/a>/)
  assert.match(out.cleanHtml, /<a>data<\/a>/)
  assert.match(out.cleanHtml, /<a href="https:\/\/example\.test" aria-label="good">good<\/a>/)
  assert.match(out.cleanHtml, /<img alt="pix">/)
  assert.match(extractHtml('<div><p>one</p><p>two</p></div>').cleanHtml, /<div><p>one<\/p>\n<p>two<\/p>\n<\/div>/)
})

test('selector extraction supports tag id class attributes and descendants', () => {
  const html = '<main><section id="content"><div class="card featured" data-kind="product"><p>First</p></div><div class="card"><p>Second</p></div></section><table class="pricing"><tr><td>price</td></tr></table></main>'
  assert.match(extractHtml(html, { selector: '#content .card' }).markdown, /First/)
  assert.match(extractHtml(html, { selector: '#content .card' }).markdown, /Second/)
  assert.match(extractHtml(html, { selector: 'table.pricing' }).markdown, /price/)
  assert.match(extractHtml(html, { selector: '[data-kind="product"]' }).markdown, /First/)
  assert.match(extractHtml(html, { selector: 'main section' }).markdown, /First/)
  const missing = extractHtml(html, { selector: '.missing' })
  assert.equal(missing.selectorMatched, false)
  assert.equal(missing.markdown, '')
})

test('html extraction detects javascript-only SPA shells', () => {
  const scripts = `<script type="module">${'x'.repeat(9000)}</script>`
  const out = extractHtml(`<html><head>${scripts}</head><body><div id="root"></div><noscript>JavaScript is required</noscript></body></html>`)
  assert.equal(out.spaShell, true)
  assert.equal(out.visibleChars < 200, true)
})

test('html extraction decodes entities and resolves markdown links', () => {
  const out = extractHtml('<p>Fish &amp; Chips &mdash; &#x1F600; &#169;</p><a href="../guide?q=1">Guide</a>', { baseUrl: 'https://example.test/docs/page.html' })
  assert.match(out.markdown, /Fish & Chips — 😀 ©/)
  assert.match(out.markdown, /\[Guide\]\(https:\/\/example\.test\/guide\?q=1\)/)
})

test('html extraction preserves relative links containing spaces', () => {
  const out = extractHtml('<a href="Chapter 1: Introduction.html">Chapter 1</a>', { baseUrl: 'https://example.test/docs/index.html' })
  assert.match(out.markdown, /\[Chapter 1\]\(https:\/\/example\.test\/docs\/Chapter%201:%20Introduction\.html\)/)
  assert.match(out.cleanHtml, /href="Chapter 1: Introduction\.html"/)
})

test('html extraction keeps invalid numeric character references as text', () => {
  const out = extractHtml('<p>before &#x110000; after</p>')
  assert.match(out.markdown, /before &#x110000; after/)
})

test('html extraction keeps greater-than signs inside quoted attributes', () => {
  const out = extractHtml('<a href="/x?a=1>2" title="after">x</a>', { baseUrl: 'https://example.test/' })
  assert.match(out.markdown, /\[x\]\(https:\/\/example\.test\/x\?a=1%3E2\)/)
  assert.match(out.cleanHtml, /title="after"/)
})

test('html extraction closes optional list and table end tags implicitly', () => {
  const out = extractHtml('<ul><li>one<li>two</ul><table><tr><th>A</th><th>B</th><tr><td>1<td>2<tr><td>3<td>4</table>')
  assert.match(out.markdown, /- one\n- two/)
  assert.match(out.markdown, /\| A \| B \|\n\| --- \| --- \|\n\| 1 \| 2 \|\n\| 3 \| 4 \|/)
})

test('html extraction ignores main regions concealed by hidden ancestors', () => {
  const hidden = `<div hidden><main>${'hidden content '.repeat(30)}</main></div>`
  const out = extractHtml(`${hidden}<p>visible page text</p>`)
  assert.match(out.markdown, /visible page text/)
  assert.doesNotMatch(out.markdown, /hidden content/)
})

test('html extraction treats apostrophes in unquoted attributes as text', () => {
  const out = extractHtml('<p title=don\'t>one</p><p>two</p>')
  assert.match(out.markdown, /one\n\ntwo/)
})

test('html extraction does not let template or menu contents close outer items', () => {
  const template = extractHtml('<p>before <template><p>inert</p></template> after</p>')
  assert.equal(template.markdown, 'before after')
  const menu = extractHtml('<ul><li>outer<menu><li>inner</li></menu>tail</li><li>next</li></ul>')
  assert.match(menu.markdown, /outer inner tail/)
  assert.match(menu.markdown, /- next/)
})

test('html extraction closes tags after empty attribute values', () => {
  const out = extractHtml('<p title=>x</p><a href="/next">next</a>', { baseUrl: 'https://example.test/' })
  assert.match(out.markdown, /^x/)
  assert.match(out.markdown, /\[next\]\(https:\/\/example\.test\/next\)/)
})

test('html extraction closes an unclosed paragraph before menu content', () => {
  const out = extractHtml('<p>para<menu><li>item</li></menu><p>after</p>', { selector: 'p' })
  assert.equal(out.markdown, 'para\n\nafter')
})

test('html extraction resolves table links and keeps cell line breaks inside rows', () => {
  const out = extractHtml('<table><tr><th>A</th></tr><tr><td><a href="/x">link</a><br>next</td></tr></table>', { baseUrl: 'https://example.test/docs/' })
  assert.match(out.markdown, /\[link\]\(https:\/\/example\.test\/x\)<br>next/)
  assert.equal((out.markdown.match(/\n\|/g) ?? []).length, 2)
})

test('html extraction concatenates preformatted child text without invented spaces', () => {
  const out = extractHtml('<pre><code>one</code><code>two</code></pre>')
  assert.match(out.markdown, /onetwo/)
})

test('html extraction preserves explicit line breaks in preformatted code', () => {
  const out = extractHtml('<pre><code>git status<br>git diff</code></pre>')
  assert.match(out.markdown, /git status\ngit diff/)
})

test('html extraction widens code fences around literal backtick runs', () => {
  const out = extractHtml('<pre><code>before<br>```<br>after</code></pre>')
  assert.match(out.markdown, /^````\nbefore\n```\nafter\n````$/m)
})

test('html extraction handles code blocks with many backtick runs', () => {
  const out = extractHtml(`<pre><code>${'`<br>'.repeat(120000)}</code></pre>`)
  assert.match(out.markdown, /^```\n/)
})

test('html extraction flattens deeply nested markup instead of overflowing the stack', () => {
  const depth = 5000
  const html = `${'<div>'.repeat(depth)}deep text${'</div>'.repeat(depth)}`
  const out = extractHtml(html)
  assert.match(out.markdown, /deep text/)
})

test('html extraction keeps content on the element at the depth boundary', () => {
  const depth = 255
  const html = `${'<div>'.repeat(depth)}<section id="boundary">boundary text <strong>nested text</strong></section>${'</div>'.repeat(depth)}`
  const out = extractHtml(html, { selector: '#boundary' })
  assert.match(out.markdown, /boundary text nested text/)
})

test('html extraction does not close boundary elements from flattened descendants', () => {
  const depth = 255
  const html = `${'<div>'.repeat(depth)}<section id="boundary">before <section>inner</section> after</section>${'</div>'.repeat(depth)}`
  const out = extractHtml(html, { selector: '#boundary' })
  assert.match(out.markdown, /before inner after/)
})

test('html extraction separates adjacent flattened paragraphs', () => {
  const depth = 255
  const html = `${'<div>'.repeat(depth)}<section id="boundary"><p>one</p><p>two</p></section>${'</div>'.repeat(depth)}`
  const out = extractHtml(html, { selector: '#boundary' })
  assert.match(out.markdown, /one two|one\s+two/)
})

test('html extraction keeps newline-wrapped safe links', () => {
  const out = extractHtml('<a href="https://example.test/some-\nwrapped-path">wrapped</a>')
  assert.match(out.markdown, /\[wrapped\]\(https:\/\/example\.test\/some-wrapped-path\)/)
  assert.match(out.cleanHtml, /href="https:\/\/example\.test\/some-/)
})

test('html extraction preserves flattened line breaks beyond the parser depth cap', () => {
  const depth = 520
  const html = `${'<div>'.repeat(depth)}<pre><code>one<br>two</code></pre>${'</div>'.repeat(depth)}`
  const out = extractHtml(html)
  assert.equal(out.markdown, 'one\ntwo')
  assert.match(out.cleanHtml, /<br>/)
})

test('html extraction suppresses hidden and inert content beyond the depth cap', () => {
  const depth = 520
  const hidden = '<div hidden><img alt="hidden pixel" src="https://example.test/hidden.png"></div><template><img alt="template pixel" src="https://example.test/template.png"></template>'
  const html = `${'<div>'.repeat(depth)}${hidden}<p>visible</p>${'</div>'.repeat(depth)}`
  const out = extractHtml(html)
  assert.match(out.markdown, /visible/)
  assert.doesNotMatch(out.markdown, /hidden pixel|template pixel/)
  assert.doesNotMatch(out.cleanHtml, /hidden\.png|template\.png/)
})

test('html extraction keeps visible landmark text beyond the depth cap', () => {
  const depth = 520
  const html = `${'<div>'.repeat(depth)}<nav>deep landmark</nav><p>visible</p>${'</div>'.repeat(depth)}`
  const out = extractHtml(html)
  assert.match(out.markdown, /deep landmark/)
  assert.match(out.markdown, /visible/)
})

test('html extraction keeps template markup from closing outer scope elements', () => {
  assert.equal(extractHtml('<head><title>T</title><template><p>inert</p></template><p>visible</p>').markdown, 'visible')
  const options = extractHtml('<select><option>one<template><option>inert</option></template><option>two</select>')
  assert.match(options.cleanHtml, /<option>one<\/option><option>two<\/option>/)
  assert.doesNotMatch(options.cleanHtml, /inert/)
})

test('html extraction closes unclosed head and option elements', () => {
  assert.equal(extractHtml('<head><title>T</title><p>visible</p>').markdown, 'visible')
  const options = extractHtml('<select><option>one<option>two</select>')
  assert.doesNotMatch(options.cleanHtml, /<option>one<option>/)
  assert.match(options.markdown, /onetwo|one two/)
})
