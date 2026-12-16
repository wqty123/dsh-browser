import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rewriteJavaScriptNavigation } from '../src/host/guest-js.ts'

test('direct location navigation rewrites to the guest proxy facade', () => {
  const source = 'location.replace("https://weibo.com/"); window.location.assign("/next"); location.href = "/home"; window.location = "/top"'
  const rewritten = rewriteJavaScriptNavigation(source)
  assert.ok(rewritten.includes('__dshGuestLocation.replace("https://weibo.com/")'))
  assert.ok(rewritten.includes('__dshGuestLocation.assign("/next")'))
  assert.ok(rewritten.includes('__dshGuestLocation.href = "/home"'))
  assert.ok(rewritten.includes('__dshGuestLocation.href= "/top"'))
  assert.ok(!rewritten.includes('window.location'))
})

test('direct location identity reads use the logical upstream URL', () => {
  const source = 'const endpoint = "https://" + window.location.host + "/visitor/genvisitor2"; const path = location.pathname + location.search; location.hash = "#next"'
  const rewritten = rewriteJavaScriptNavigation(source)
  assert.ok(rewritten.includes('__dshGuestLocation.host'))
  assert.ok(rewritten.includes('__dshGuestLocation.pathname'))
  assert.ok(rewritten.includes('__dshGuestLocation.search'))
  assert.ok(rewritten.includes('__dshGuestLocation.hash = "#next"'))
})

test('window destructuring uses a facade window and aliased object keys do not disable bare globals', () => {
  const source = 'const{history:r,location:o}=window; const cfg={location:ct}; let create=()=>location.protocol+"//"+location.host'
  const rewritten = rewriteJavaScriptNavigation(source)
  assert.ok(rewritten.includes('const{history:r,location:o}=__dshGuestWindow'))
  assert.ok(rewritten.includes('const cfg={location:ct}'))
  assert.ok(rewritten.includes('__dshGuestLocation.protocol'))
  assert.ok(rewritten.includes('__dshGuestLocation.host'))
})

test('regex literal quote and template characters do not desynchronize code scanning', () => {
  const source = 'const r = /"`<[a-z\\"]+>/.test(x); window.location.search; const q = a / b; location.href = "/next"'
  const rewritten = rewriteJavaScriptNavigation(source)
  assert.ok(rewritten.includes('__dshGuestLocation.search'))
  assert.ok(rewritten.includes('__dshGuestLocation.href = "/next"'))
  assert.ok(rewritten.includes('const q = a / b'))
})

test('nested template interpolation remains executable code and is rewritten', () => {
  const source = 'const x = `outer ${`inner ${window.location.host}`} ${location.search}`; const y = `literal location.href`'
  const rewritten = rewriteJavaScriptNavigation(source)
  assert.ok(rewritten.includes('`inner ${__dshGuestLocation.host}`'))
  assert.ok(rewritten.includes('${__dshGuestLocation.search}`'))
  assert.ok(rewritten.includes('`literal location.href`'))
})

test('string, comment, and template text is not rewritten', () => {
  const source = 'const s = "location.replace(x)"; // location.assign(x)\n/* window.location.href = x */ const t = `location.replace(x)`'
  assert.equal(rewriteJavaScriptNavigation(source), source)
})

test('comparison and object member spelling are not mistaken for navigation assignment', () => {
  const source = 'if (location == target) obj.location = value; location === other'
  assert.equal(rewriteJavaScriptNavigation(source), source)
})

test('a locally declared location is not rewritten, while window.location remains global', () => {
  const source = 'function f(location) { location.replace("local"); window.location.replace("global") }'
  const rewritten = rewriteJavaScriptNavigation(source)
  assert.ok(rewritten.includes('location.replace("local")'))
  assert.ok(rewritten.includes('__dshGuestLocation.replace("global")'))
})
