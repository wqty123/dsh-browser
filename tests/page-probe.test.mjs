// The page probe, executed for real in a minimal page.
//
// The probe is a string that runs in someone else's page: console/network/dialog capture, settle
// detection, element lookup and overlay probing. Nothing in the suite touched it before, and the
// failure modes are exactly the ones that stay invisible until a user hits them — a wrapped fetch
// that eats a rejection, a dialog replacement that returns the wrong value, a second install that
// wipes the buffer the first one collected.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'

import { dragScript, PROBE_INSTALL_SCRIPT, PROBE_VERSION, probeCallScript, pageOperationScript } from '../lib/browser/page-probe.js'
import { redactBodyText, sensitiveBodyKey } from '../lib/browser/body-redaction.js'
import { install, makePage } from './helpers/page-probe-fixture.mjs'


test('installing twice keeps the buffers the first install collected', () => {
  const { page, probe } = install()
  assert.equal(probe.version, PROBE_VERSION)
  page.console.log('first')
  const again = vm.runInNewContext(PROBE_INSTALL_SCRIPT, page)
  assert.equal(again, PROBE_VERSION)
  assert.equal(page.__dshProbe, probe, 'the same object, not a fresh one')
  assert.equal(page.__dshProbe.read('console', '', 5).length, 1, 'the line survived the second install')
})

test('console lines are captured with their level, newest last', () => {
  const { page } = install()
  page.console.warn('careful')
  page.console.log('value', 42)
  const rows = page.__dshProbe.read('console', '', 5)
  // Spread: the rows come from the page's realm, and a strict compare checks the prototype too.
  assert.deepEqual([...rows.map(row => `${row.level}:${row.text}`)], ['warn:careful', 'log:value 42'])
})

test('summary and findText normalize whitespace without deleting lowercase s', () => {
  const { page, probe } = install()
  const text = 'This is\t a session\n success'
  page.document.body.innerText = text
  assert.equal(probe.summary().text, 'This is a session success')
  const node = { nodeValue: text, parentElement: null }
  page.document.createTreeWalker = () => {
    let next = node
    return { nextNode: () => { const current = next; next = null; return current } }
  }
  page.document.createRange = () => ({
    setStart() {}, setEnd() {},
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 40, height: 10 }),
  })
  const hits = probe.findText('session', false)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].text, 'This is a session success')
  assert.equal(hits[0].x, 30)
  assert.equal(hits[0].y, 25)
  assert.equal(probe.findText('missing', false).length, 0)
  assert.equal(probe.findText('', false).length, 0)
  page.document.body.innerText = ''
  assert.equal(probe.summary().text, '')
})



test('summary and url expose the logical guest location inside a proxied Web sidebar page', () => {
  const logical = 'https://logical.example/forms/post'
  const { page, probe } = install({ __dshGuestLocation: { href: logical } })
  assert.equal(probe.summary().url, logical)
  assert.equal(vm.runInNewContext(pageOperationScript({ operation: 'url' }), page), JSON.stringify(logical))
})

test('summary truncates inside the UTF-16 budget without splitting a surrogate pair', () => {
  const { page, probe } = install()
  page.document.body.innerText = `${'x'.repeat(399)}😀tail`
  assert.equal(probe.summary().text, `${'x'.repeat(399)}…`)
})

test('loginStatus classifies visible sign-in controls without exposing values', () => {
  const node = (tag, attrs = {}, text = '') => ({
    tagName: tag,
    type: attrs.type,
    innerText: text,
    textContent: text,
    getAttribute: name => attrs[name] ?? null,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 20 }),
    querySelectorAll: () => [],
  })
  const user = node('INPUT', { type: 'text', name: 'email', autocomplete: 'username' })
  const password = node('INPUT', { type: 'password', name: 'password' })
  const google = node('BUTTON', {}, 'Continue with Google')
  const documentOverride = {
    querySelector: () => null,
    querySelectorAll(selector) {
      if (selector === 'input, textarea') return [user, password]
      if (selector === 'button, [role=button], a') return [google]
      if (selector === 'iframe, frame') return []
      return []
    },
  }
  const { probe } = install({
    document: { ...makePage().document, ...documentOverride, body: { innerText: 'Sign in to continue' } },
    location: { href: 'https://login.fixture.test/signin', origin: 'https://login.fixture.test' },
  })
  const status = probe.loginStatus()
  assert.equal(status.status, 'form')
  assert.equal(status.exactOrigin, 'https://login.fixture.test')
  assert.equal(status.usernameField.described.includes('input'), true)
  assert.equal(status.passwordField.described.includes('input'), true)
  assert.equal(status.providerButtons[0].provider, 'google')
  assert.equal(JSON.stringify(status).includes('secret-password'), false)
})


test('loginStatus ignores CAPTCHA disclosures, account links, and postal fields', () => {
  const node = (tag, attrs = {}, text = '') => ({
    tagName: tag,
    type: attrs.type,
    innerText: text,
    textContent: text,
    getAttribute: name => attrs[name] ?? null,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 20 }),
    querySelectorAll: () => [],
  })
  const postal = node('INPUT', { type: 'text', name: 'postalCode', autocomplete: 'postal-code' })
  const documentOverride = {
    querySelector: () => null,
    querySelectorAll(selector) {
      if (selector === 'input, textarea') return [postal]
      if (selector === 'button, [role=button], a') return []
      if (selector === 'iframe, frame') return []
      return []
    },
  }
  const { probe } = install({
    document: { ...makePage().document, ...documentOverride, body: { innerText: 'My account. Protected by reCAPTCHA. Shipping address' } },
    location: { href: 'https://shop.fixture.test/checkout', origin: 'https://shop.fixture.test' },
  })
  const status = probe.loginStatus()
  assert.equal(status.status, 'unknown')
  assert.equal(status.codeFields.length, 0)
})

test('loginStatus distinguishes password visibility text, CAPTCHA entry, and digit-code fields', () => {
  const node = (attrs = {}, text = '') => ({
    tagName: 'INPUT',
    type: attrs.type,
    innerText: text,
    textContent: text,
    getAttribute: name => attrs[name] ?? null,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 20 }),
    querySelectorAll: () => [],
  })
  const installWith = (inputs, body) => install({
    document: { ...makePage().document,
      querySelector: () => null,
      querySelectorAll(selector) {
        if (selector === 'input, textarea') return inputs
        if (selector === 'button, [role=button], a' || selector === 'iframe, frame') return []
        return []
      },
      body: { innerText: body },
    },
    location: { href: 'https://login.fixture.test/signin', origin: 'https://login.fixture.test' },
  })
  const password = installWith([node({ type: 'password', name: 'password' })], 'Press and hold to show your password').probe.loginStatus()
  assert.equal(password.status, 'form')
  const captcha = installWith([], 'Enter the CAPTCHA to continue').probe.loginStatus()
  assert.equal(captcha.status, 'challenge')
  const sms = installWith([node({ type: 'text', name: 'code', placeholder: '6-digit code' })], 'We sent you a message').probe.loginStatus()
  assert.equal(sms.status, 'code')
  assert.equal(sms.codeFields.length, 1)
  const card = installWith([node({ type: 'text', name: 'securityCode', autocomplete: 'cc-csc', placeholder: 'Security code' })], 'Sign out. Card payment').probe.loginStatus()
  assert.equal(card.status, 'authenticated')
  assert.equal(card.codeFields.length, 0)
  const digitPassword = installWith([node({ type: 'password', name: 'password', placeholder: '8-digit password' })], 'Sign in').probe.loginStatus()
  assert.equal(digitPassword.status, 'form')
  assert.equal(digitPassword.codeFields.length, 0)
  const perimeter = installWith([], 'Press and Hold').probe.loginStatus()
  assert.equal(perimeter.status, 'challenge')
  const explicitOtp = installWith([node({ type: 'text', name: 'securityCode', autocomplete: 'one-time-code', placeholder: 'Security code' })], 'Verify').probe.loginStatus()
  assert.equal(explicitOtp.status, 'code')
  const viewPassword = installWith([node({ type: 'password', name: 'password' })], 'Press and hold to view your password').probe.loginStatus()
  assert.equal(viewPassword.status, 'form')
  const mixed = installWith([node({ type: 'password', name: 'password' })], 'Press and hold to show your password. Press and hold to verify').probe.loginStatus()
  assert.equal(mixed.status, 'challenge')
})


test('checkoutEvidence classifies payment surfaces without exposing field values', () => {
  const field = (attrs, value) => ({
    tagName: 'INPUT', type: attrs.type || 'text', value,
    innerText: '', textContent: '',
    getAttribute: name => attrs[name] ?? null,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 20 }),
    querySelectorAll: () => [],
  })
  const button = text => ({
    tagName: 'BUTTON', innerText: text, textContent: text,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 10, top: 80, width: 140, height: 30 }),
    querySelectorAll: () => [],
  })
  const nodes = [field({ autocomplete: 'cc-number', name: 'cardNumber' }, '4111111111111111'), field({ autocomplete: 'cc-csc', name: 'cvc' }, '123'), button('Pay now')]
  const { probe } = install({ document: { ...makePage().document,
    querySelector: () => null,
    querySelectorAll(selector) {
      if (selector === 'input, textarea, select, button, [role=button], a') return nodes
      return []
    },
    body: { innerText: 'Order summary\nTotal $42.00' },
    title: 'Checkout',
  }, location: { href: 'https://shop.fixture.test/pay', origin: 'https://shop.fixture.test', hostname: 'shop.fixture.test' } })
  const report = probe.checkoutEvidence()
  assert.equal(report.status, 'payment')
  assert.equal(report.cardFields.length, 2)
  assert.equal(report.cardFields.map(row => row.kind).join(','), 'number,cvc')
  assert.equal(report.totals[0], 'Total $42.00')
  assert.equal(JSON.stringify(report).includes('4111111111111111'), false)
  assert.equal(JSON.stringify(report).includes('123'), false)
})


test('checkoutEvidence distinguishes disclosures, real challenges, and payment navigation', () => {
  const node = (tag, text, attrs = {}) => ({
    tagName: tag, innerText: text, textContent: text,
    getAttribute: name => attrs[name] ?? null,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 20 }),
    querySelectorAll: () => [],
  })
  const installWith = (nodes, body, widget = null) => install({ document: { ...makePage().document,
    querySelector: selector => selector.includes('g-recaptcha') ? widget : null,
    querySelectorAll(selector) {
      if (selector === 'input, textarea, select, button, [role=button], a') return nodes
      return []
    },
    body: { innerText: body }, title: 'Checkout',
  }, location: { href: 'https://shop.fixture.test/pay', origin: 'https://shop.fixture.test', hostname: 'shop.fixture.test' } }).probe
  assert.equal(installWith([], 'Protected by reCAPTCHA. Card payment').checkoutEvidence().status, 'not_checkout')
  assert.equal(installWith([], 'Security check', {}).checkoutEvidence().status, 'challenge')
  const navigation = installWith([node('BUTTON', 'Continue to payment', { id: 'continue-to-pay', value: 'continue-to-pay' }), node('A', 'Payment methods')], 'Shipping').checkoutEvidence()
  assert.equal(navigation.status, 'checkout')
  assert.equal(navigation.paymentButtons.length, 0)
  const payment = installWith([node('BUTTON', 'Pay now')], 'Order total').checkoutEvidence()
  assert.equal(payment.status, 'payment')
  assert.equal(payment.paymentButtons.length, 1)
  const nativeSubmit = installWith([node('INPUT', '', { type: 'submit', value: 'Pay now' })], 'Order total').checkoutEvidence()
  assert.equal(nativeSubmit.status, 'payment')
  assert.equal(installWith([node('BUTTON', 'Pay: $42.00')], 'Order total').checkoutEvidence().status, 'payment')
  const selection = installWith([node('BUTTON', 'Confirm', { title: 'Payment method' })], 'Shipping').checkoutEvidence()
  assert.equal(selection.paymentButtons.length, 0)
  assert.equal(installWith([node('A', 'How to pay?')], 'Help').checkoutEvidence().paymentButtons.length, 0)
})

test('locate scores visible candidates without acting', () => {
  const node = (text, attrs = {}) => ({
    tagName: 'BUTTON', innerText: text, textContent: text,
    getAttribute: name => attrs[name] ?? null,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 20 }),
    querySelectorAll: () => [],
  })
  const checkout = node('Continue to checkout')
  const documentOverride = {
    querySelector: () => null,
    querySelectorAll(selector) {
      if (selector === 'button, [role=button], a, input, textarea, select, [contenteditable=true], h1, h2, h3, label') return [checkout]
      if (selector === 'iframe, frame') return []
      return []
    },
  }
  const { probe } = install({ document: { ...makePage().document, ...documentOverride, body: { innerText: 'cart' } } })
  const found = probe.locate('checkout button', 5)
  assert.equal(found.status, 'found')
  assert.equal(found.candidates[0].x, 60)
  assert.equal(found.candidates[0].y, 30)
  assert.equal(probe.locate('missing control', 5).status, 'not_visible')
  const cancelOnly = install({ document: { ...makePage().document, ...documentOverride, body: { innerText: 'cart' } } }).probe.locate('export button', 5)
  assert.equal(cancelOnly.status, 'not_visible')
  const tie = probe.locate('checkout', 1)
  assert.equal(tie.candidates.length, 1)
})

test('locate does not let generic element words or a truncated limit hide ambiguity', () => {
  const node = text => ({
    tagName: 'BUTTON', innerText: text, textContent: text,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 20 }),
    querySelectorAll: () => [],
  })
  const nodes = [node('Cancel'), node('Export CSV'), node('Export PDF')]
  const { probe } = install({ document: { ...makePage().document,
    querySelector: () => null,
    querySelectorAll(selector) {
      if (selector === 'button, [role=button], a, input, textarea, select, [contenteditable=true], h1, h2, h3, label') return nodes
      return []
    },
    body: { innerText: 'exports' },
  } })
  assert.equal(probe.locate('export button', 5).status, 'ambiguous')
  assert.equal(probe.locate('export button', 1).status, 'ambiguous', 'limit truncation does not hide a tie')
  assert.equal(probe.locate('delete button', 5).status, 'not_visible', 'the generic word button alone cannot confirm Cancel')
})

test('locate uses the requested control type to break ties', () => {
  const node = (tag, text) => ({
    tagName: tag, innerText: text, textContent: text,
    getAttribute: name => name === 'type' && tag === 'INPUT' ? 'text' : null,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 20 }),
    querySelectorAll: () => [],
  })
  const nodes = [node('INPUT', 'Search'), node('BUTTON', 'Search')]
  const { probe } = install({ document: { ...makePage().document,
    querySelector: () => null,
    querySelectorAll(selector) {
      if (selector === 'button, [role=button], a, input, textarea, select, [contenteditable=true], h1, h2, h3, label') return nodes
      return []
    },
    body: { innerText: 'search' },
  } })
  const found = probe.locate('search button', 5)
  assert.equal(found.status, 'found')
  assert.equal(found.candidates[0].described.includes('Search'), true)
  assert.equal(found.candidates[0].targetText, 'Search')
})

test('locate type words prefer controls without erasing exact non-control labels', () => {
  const node = (tag, text, attrs = {}) => ({
    tagName: tag, innerText: text, textContent: text,
    getAttribute: name => attrs[name] ?? (name === 'type' && tag === 'INPUT' ? 'text' : null),
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 20 }),
    querySelectorAll: () => [],
  })
  const installWith = nodes => install({ document: { ...makePage().document,
    querySelector: () => null,
    querySelectorAll(selector) {
      if (selector === 'button, [role=button], a, input, textarea, select, [contenteditable=true], h1, h2, h3, label') return nodes
      return []
    },
    body: { innerText: 'x' },
  } }).probe
  const contact = installWith([node('H2', 'Contact Form'), node('INPUT', 'Contact name')]).locate('contact form', 5)
  assert.equal(contact.status, 'found')
  assert.equal(contact.candidates[0].score >= contact.candidates.at(-1).score, true)
  const image = installWith([node('INPUT', 'Search', { type: 'image', 'aria-label': 'Search' })]).locate('search button', 5)
  assert.equal(image.status, 'found')
  const combo = installWith([node('SELECT', 'Country')]).locate('country combo box', 5)
  assert.equal(combo.status, 'found')
})

test('a probe from before the whitespace fix is disposed and replaced', () => {
  let disposed = 0
  const { probe } = install({ __dshProbe: { version: PROBE_VERSION - 1, dispose() { disposed++ } } })
  assert.equal(disposed, 1)
  assert.equal(probe.version, PROBE_VERSION)
  assert.throws(() => install({ __dshProbe: { version: PROBE_VERSION - 1 } }), /reload this page/)
})

test('a fetch is recorded with its status, and its rejection still propagates', async () => {
  const failing = makePage({ fetch: async () => { throw new Error('offline') } })
  vm.runInNewContext(PROBE_INSTALL_SCRIPT, failing)
  const ok = install()
  const response = await ok.page.fetch('https://api.test/items', { method: 'post' })
  assert.equal(response.status, 200, 'the wrapped fetch returns what the real one returned')
  const row = ok.page.__dshProbe.read('network', 'items', 5).at(-1)
  assert.equal(row.method, 'POST')
  assert.equal(row.status, 200)
  assert.equal(row.kind, 'fetch')

  await assert.rejects(() => failing.fetch('https://api.test/boom'), /offline/, 'the rejection is not swallowed')
  const failed = failing.__dshProbe.read('network', 'boom', 5).at(-1)
  assert.equal(failed.status, 0, 'and the attempt is still recorded, with status 0')
})


test('explicit network body capture is opt-in, bounded and redacted', async () => {
  const response = { status: 200, headers: { get: () => null }, clone: () => ({ body: null }) }
  const { page } = install({ fetch: async () => response })
  await page.fetch('https://api.test/private', { method: 'POST', body: JSON.stringify({ password: 'before' }) })
  let row = page.__dshProbe.read('network', 'private', 5).at(-1)
  assert.equal(row.requestBodySnippet, undefined, 'bodies are not captured by default')
  assert.equal(page.__dshProbe.setNetworkBodyCapture(true), true)
  await page.fetch('https://api.test/private', { method: 'POST', body: JSON.stringify({
    password: 'secret-token',
    apiKey: 'api-key-secret',
    nested: { clientSecret: 'client-secret-value', privateKey: 'private-key-value' },
    keep: 'visible',
  }) })
  row = page.__dshProbe.read('network', 'private', 5).at(-1)
  assert.match(row.requestBodySnippet, /\[redacted\]/u)
  for (const leaked of ['secret-token', 'api-key-secret', 'client-secret-value', 'private-key-value']) assert.equal(row.requestBodySnippet.includes(leaked), false, leaked)
  assert.match(row.requestBodySnippet, /visible/u)

  await page.fetch('https://api.test/private', { method: 'POST', body: 'apiKey=form-api-secret&clientSecret=form-client-secret&keep=visible' })
  row = page.__dshProbe.read('network', 'private', 5).at(-1)
  assert.equal(row.requestBodySnippet.includes('form-api-secret'), false)
  assert.equal(row.requestBodySnippet.includes('form-client-secret'), false)
  assert.match(row.requestBodySnippet, /keep=visible/u)

  const exact = '😀'.repeat(4096)
  await page.fetch('https://api.test/private', { method: 'POST', body: exact })
  row = page.__dshProbe.read('network', 'private', 5).at(-1)
  assert.equal(row.requestBody, exact)
  assert.equal(row.requestBodyTruncated, false)
  await page.fetch('https://api.test/private', { method: 'POST', body: `${exact}x` })
  row = page.__dshProbe.read('network', 'private', 5).at(-1)
  assert.equal(row.requestBody, exact)
  assert.equal(row.requestBodyTruncated, true)
})

test('body redaction is stable, precise and fail-closed on truncated credentials', () => {
  const alreadyRedacted = '{"token":"[redacted]","safe":1}'
  assert.equal(redactBodyText(alreadyRedacted), alreadyRedacted)
  const maskedUrl = '{"url":"https://example.test/?token=[redacted]","safe":1}'
  assert.equal(redactBodyText(maskedUrl), maskedUrl)
  assert.equal(redactBodyText('{"url":"https://example.test/?token=abc","safe":1}'), '{"url":"https://example.test/?token=[redacted]","safe":1}')
  assert.equal(redactBodyText('{"url":"https://example.test/?token=abc,def","safe":1}'), '{"url":"https://example.test/?token=[redacted]","safe":1}')
  assert.equal(redactBodyText('token=abc,def&safe=1'), 'token=[redacted]&safe=1')
  assert.equal(redactBodyText('token=[abc123]&safe=1'), 'token=[redacted]&safe=1')
  assert.equal(redactBodyText('token="abc123"&safe=1'), 'token=[redacted]&safe=1')
  assert.equal(redactBodyText('token={"k":"v"}&safe=1'), 'token=[redacted]&safe=1')
  assert.equal(redactBodyText('token=prefix[abc def]&safe=1'), 'token=[redacted]&safe=1')
  assert.equal(redactBodyText('token=abc[unclosed&safe=1'), 'token=[redacted]&safe=1')
  assert.equal(redactBodyText('password="abc def"'), 'password=[redacted]')
  assert.equal(redactBodyText('password=abc def&safe=1'), 'password=[redacted]&safe=1')
  assert.equal(redactBodyText('password="abc"def&safe=1'), 'password=[redacted]&safe=1')
  assert.equal(redactBodyText('token=prefix[abc def]'), 'token=[redacted]')
  assert.equal(redactBodyText('api%6Bey=secret&safe=1'), 'api%6Bey=[redacted]&safe=1')
  assert.equal(redactBodyText('note=don\'t&token=abc\'def&safe=1'), 'note=don\'t&token=[redacted]&safe=1')
  assert.equal(redactBodyText('x-client-secret: abc,def\nsafe: ok'), 'x-client-secret: [redacted]\nsafe: ok')
  assert.equal(redactBodyText('  x-api-key: abc,def\nsafe: ok'), '  x-api-key: [redacted]\nsafe: ok')
  assert.equal(redactBodyText('foo:\n  x-api-key: secret\nsafe: ok'), 'foo:\n  x-api-key: [redacted]\nsafe: ok')
  assert.equal(redactBodyText('x-api-key:\n  secret\nsafe: ok'), 'x-api-key:[redacted]\nsafe: ok')
  assert.equal(redactBodyText('Authorization: Bearer abc\n\n{}'), 'Authorization: [redacted]\n\n{}')
  assert.equal(redactBodyText('token:\n  first\n\n  second\nsafe: ok'), 'token:[redacted]\n\nsafe: ok')
  assert.equal(redactBodyText('Authorization: Bearer abc\n\n  {}'), 'Authorization: [redacted]\n\n  {}')
  assert.equal(redactBodyText('token: |\n  first\n\n  second\nsafe: ok'), 'token: [redacted]\n\nsafe: ok')
  assert.equal(redactBodyText('parent:\n  token: secret\n  status: ok'), 'parent:\n  token: [redacted]\n  status: ok')
  assert.equal(redactBodyText('------b\r\nContent-Disposition: form-data; name="password"\r\n\r\nsecret-value\r\n------b--\r\n'), '------b\r\nContent-Disposition: form-data; name="password"\r\n\r\n[redacted]\r\n------b--\r\n')
  assert.equal(redactBodyText('<root><password>secret</password><safe>ok</safe></root>'), '<root><password>[redacted]</password><safe>ok</safe></root>')
  assert.equal(redactBodyText('<root><password/><safe>ok</safe></root>'), '<root><password/><safe>ok</safe></root>')
  assert.equal(redactBodyText('<html><input><br><safe>ok</safe></html>'), '<html><input><br><safe>ok</safe></html>')
  assert.equal(redactBodyText('<input type="password" value="secret"><safe>ok</safe>'), '<input type="password" value="[redacted]"><safe>ok</safe>')
  assert.equal(redactBodyText('<input name="password" value="secret">'), '<input name="password" value="[redacted]">')
  assert.equal(redactBodyText('<textarea name="password">secret</textarea>'), '<textarea name="password">[redacted]</textarea>')
  assert.equal(redactBodyText('<!-- password=secret -->'), '<!-- password=[redacted]-->')
  assert.equal(redactBodyText('<![CDATA[password=secret]]>'), '<![CDATA[password=[redacted]]]>')
  assert.equal(typeof redactBodyText('<![CDATA['.repeat(12) + 'password=secret' + ']]>'.repeat(12)), 'string')
  let deeplyWrapped = 'password=secret'
  for (let index = 0; index < 10; index += 1) deeplyWrapped = JSON.stringify({ payload: deeplyWrapped })
  assert.equal(redactBodyText(deeplyWrapped).includes('secret'), false)
  assert.equal(redactBodyText('<x apiKey="secret" safe="ok"></x>'), '<x apiKey="[redacted]" safe="ok"></x>')
  assert.equal(redactBodyText('<div password="abc def"><b>ok</b></div>'), '<div password="[redacted]"><b>ok</b></div>')
  assert.equal(redactBodyText('<x apiKey="secret'), '<x apiKey=[redacted]')
  assert.equal(redactBodyText('<root><password>secret'), '<root><password>[redacted]')
  assert.equal(redactBodyText('{"payload":"{\\"apiKey\\":\\"secret\\",\\"safe\\":1}","ok":true}'), '{"payload":"{\\"apiKey\\":\\"[redacted]\\",\\"safe\\":1}","ok":true}')
  assert.equal(redactBodyText('{"html":"<div password=\\"abc def\\">x</div>","safe":1}'), '{"html":"<div password=\\"[redacted]\\">x</div>","safe":1}')
  assert.equal(redactBodyText('{"html":"<password>secret","safe":1}'), '{"html":"<password>[redacted]","safe":1}')
  assert.equal(redactBodyText('<a href="https://x/?token=secret&ok=1">x</a>'), '<a href="https://x/?token=[redacted]&ok=1">x</a>')
  assert.equal(redactBodyText('<x token=abc/def></x>'), '<x token=[redacted]></x>')
  assert.equal(redactBodyText('{"id":12345678901234567890,"token":"secret"}'), '{"id":12345678901234567890,"token":"[redacted]"}')
  assert.equal(redactBodyText('{"credentials":"secret"}'), '{"credentials":"[redacted]"}')
  assert.equal(redactBodyText('{"https://x/?token=secret&ok=1":true,"safe":1}'), '{"https://x/?token=[redacted]&ok=1":"[redacted]","safe":1}')
  assert.equal(redactBodyText('{"urls":["https://x/?token=secret&ok=1"],"safe":1}'), '{"urls":["https://x/?token=[redacted]&ok=1"],"safe":1}')
  assert.equal(redactBodyText('{"n":1.2300,"n":2,"token":"secret"}'), '{"n":1.2300,"n":2,"token":"[redacted]"}')
  assert.equal(redactBodyText('{"n":1e-9999,"token":"secret"}'), '{"n":1e-9999,"token":"[redacted]"}')
  assert.equal(redactBodyText('<x data=\'{"token":"secret"}\'></x>'), '<x data=\'{"token":"[redacted]"}\'></x>')
  assert.equal(redactBodyText('<x data="{\'token\':\'secret\'}"></x>'), '<x data="{\'token\':\'[redacted]\'}"></x>')
  assert.equal(redactBodyText('[info] password=secret'), '[info] password=[redacted]')
  assert.equal(redactBodyText('{"payload":"password=secret').includes('password=secret'), false)
  assert.equal(redactBodyText('Authorization: Bearer abc123=='), 'Authorization: [redacted]')
  assert.equal(redactBodyText('prefix Bearer abc123=='), 'prefix Bearer [redacted]')
  assert.equal(redactBodyText('<x a="\\"><password>secret</password></x>'), '<x a="\\"><password>[redacted]</password></x>')
  const manySignedUrls = JSON.stringify({ urls: Array.from({ length: 200 }, (_, index) => `https://example.test/${index}?token=sig-${index},suffix`) })
  assert.equal(redactBodyText(manySignedUrls).includes('sig-'), false)
  const preciseIds = '{"apiKey":"secret","id":9007199254740993}'
  assert.equal(redactBodyText(preciseIds), '{"apiKey":"[redacted]","id":9007199254740993}')
  assert.equal(redactBodyText('{"password":"secret-prefix').includes('secret-prefix'), false)
  assert.equal(redactBodyText('{"privateKey":{"d":"secret"},"keep":"ok"'), '{"privateKey":"[redacted]","keep":"ok"')
  assert.equal(sensitiveBodyKey('passwordRequired'), false)
  assert.equal(sensitiveBodyKey('apiKeyRequired'), false)
  assert.equal(sensitiveBodyKey('sessionIdLength'), false)
  assert.equal(sensitiveBodyKey('sessionTimeoutSeconds'), false)
  assert.equal(sensitiveBodyKey('sessionId'), true)
  assert.equal(sensitiveBodyKey('APIKey'), true)
  assert.equal(sensitiveBodyKey('apikey'), true)
  assert.equal(sensitiveBodyKey('JSESSIONID'), true)
  assert.equal(sensitiveBodyKey('accesstoken'), true)
  assert.equal(sensitiveBodyKey('clientsecret'), true)
  assert.equal(sensitiveBodyKey('tokenizer_class'), false)
  assert.equal(sensitiveBodyKey('password1'), true)
  assert.equal(sensitiveBodyKey('password2'), true)
  assert.equal(sensitiveBodyKey('cookies'), true)
  assert.equal(redactBodyText('{"note":"Bearer\\u0020escaped-secret"}'), '{"note":"Bearer [redacted]"}')
})

test('fetch and resource rows carry safe waterfall metadata without bodies', async () => {
  const response = {
    status: 200,
    headers: { get: name => name === 'content-length' ? '1234' : name === 'content-type' ? 'application/json' : null },
    type: 'basic',
    redirected: true,
  }
  const { page } = install({ fetch: async () => response })
  await page.fetch('https://api.test/items')
  const row = page.__dshProbe.read('network', 'items', 5).at(-1)
  assert.equal(row.bytes, 1234)
  assert.equal(row.type, 'application/json')
  assert.equal(row.responseType, 'basic')
  assert.equal(row.redirected, true)
  assert.equal(row.body, undefined)

  const observed = []
  const resourcePage = install({
    PerformanceObserver: class {
      constructor(callback) { this.callback = callback }
      observe() {
        this.callback({ getEntries: () => [{
          name: 'https://cdn.test/app.js', startTime: 10, duration: 55,
          transferSize: 900, encodedBodySize: 800, decodedBodySize: 2000,
          initiatorType: 'script', nextHopProtocol: 'h2',
          domainLookupStart: 1, domainLookupEnd: 3, connectStart: 3, secureConnectionStart: 4,
          connectEnd: 8, requestStart: 9, responseStart: 30, responseEnd: 50,
        }] })
      }
      disconnect() {}
    },
  })
  const resource = resourcePage.probe.read('network', 'app.js', 5).at(-1)
  assert.equal(resource.initiator, 'script')
  assert.equal(resource.protocol, 'h2')
  assert.equal(resource.encodedBytes, 800)
  assert.deepEqual({ ...resource.timing }, { dns: 2, connect: 5, tls: 4, ttfb: 21, download: 20 })
})

test('trusted human input advances a generation while synthetic events do not', () => {
  const { page } = install()
  const before = page.__dshProbe.summary()
  assert.equal(before.humanGeneration, 0)
  for (const listener of page.document._listeners.click ?? []) listener({ type: 'click', isTrusted: false })
  assert.equal(page.__dshProbe.summary().humanGeneration, 0, 'agent-synthesized events are not human activity')
  page.__dshProbe.agentMouseAt = Date.now()
  for (const listener of page.document._listeners.click ?? []) listener({ type: 'click', isTrusted: true })
  assert.equal(page.__dshProbe.summary().humanGeneration, 0, 'trusted CDP input inside the agent suppression window is not human activity')
  for (const listener of page.document._listeners.input ?? []) listener({ type: 'input', isTrusted: true, target: { type: 'checkbox' } })
  assert.equal(page.__dshProbe.summary().humanGeneration, 0, 'a checkbox click cascade is agent input')
  page.__dshProbe.agentMouseAt = 0
  page.__dshProbe.agentKeyAt = Date.now()
  for (const listener of page.document._listeners.click ?? []) listener({ type: 'click', isTrusted: true, target: { tagName: 'BUTTON' } })
  assert.equal(page.__dshProbe.summary().humanGeneration, 0, 'a key activation click cascade is agent input')
  page.__dshProbe.agentKeyAt = 0
  for (const listener of page.document._listeners.keydown ?? []) listener({ type: 'keydown', isTrusted: true })
  const after = page.__dshProbe.summary()
  assert.equal(after.humanGeneration, 1)
  assert.equal(after.humanKind, 'keydown')
  assert.equal(typeof after.humanMs, 'number')
})

test('XHR relative URLs are normalized before redirect reporting', () => {
  class XHR {
    constructor() { this.listeners = {}; this.status = 200; this.responseURL = 'https://fixture.test/api' }
    open(method, url) { this.opened = [method, url] }
    addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener) }
    removeEventListener(type, listener) { this.listeners[type] = (this.listeners[type] ?? []).filter(item => item !== listener) }
    getResponseHeader(name) { return name === 'content-length' ? '20' : name === 'content-type' ? 'text/plain' : null }
    send() { for (const listener of this.listeners.loadend ?? []) listener.call(this) }
  }
  const { page } = install({ XMLHttpRequest: XHR })
  const xhr = new page.XMLHttpRequest()
  xhr.open('GET', '/api')
  xhr.send()
  const row = page.__dshProbe.read('network', '/api', 5).at(-1)
  assert.equal(row.finalUrl, '')
  assert.equal(row.bytes, 20)

  const redirected = new page.XMLHttpRequest()
  redirected.open('GET', '/api')
  redirected.responseURL = 'https://fixture.test/elsewhere'
  redirected.send()
  assert.equal(page.__dshProbe.read('network', '/api', 5).at(-1).finalUrl, 'https://fixture.test/elsewhere')

  page.document.baseURI = 'https://fixture.test/app/'
  const direct = new page.XMLHttpRequest()
  direct.open('GET', 'api')
  direct.responseURL = 'https://fixture.test/app/api'
  direct.send()
  assert.equal(page.__dshProbe.read('network', 'api', 5).at(-1).finalUrl, '', 'document base resolution is not a redirect')
})

test('XHR body capture keeps UTF-16 truncation flags aligned at emoji boundaries', () => {
  class XHR {
    constructor() { this.listeners = {}; this.status = 200; this.responseText = '' }
    open(method, url) { this.opened = [method, url] }
    addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener) }
    removeEventListener(type, listener) { this.listeners[type] = (this.listeners[type] ?? []).filter(item => item !== listener) }
    getResponseHeader() { return null }
    getAllResponseHeaders() { return '' }
    send() { for (const listener of this.listeners.loadend ?? []) listener.call(this) }
  }
  const { page, probe } = install({ XMLHttpRequest: XHR })
  probe.setNetworkBodyCapture(true)
  const exact = '😀'.repeat(32768)
  const xhr = new page.XMLHttpRequest()
  xhr.open('POST', '/api')
  xhr.responseText = exact
  xhr.send(exact)
  const row = probe.read('network', '/api', 5).at(-1)
  assert.equal(row.requestBody.length, 8192)
  assert.equal(row.requestBodyTruncated, true)
  assert.equal(row.responseBody, exact)
  assert.equal(row.responseBodyTruncated, false)

  const overflow = new page.XMLHttpRequest()
  overflow.open('POST', '/api')
  overflow.responseText = '😀'.repeat(33000)
  overflow.send('')
  const truncated = probe.read('network', '/api', 5).at(-1)
  assert.equal(truncated.responseBody.length, 65536)
  assert.equal(truncated.responseBody.endsWith('😀'), true)
  assert.equal(truncated.responseBodyTruncated, true)
})

test('restricted resource timing omits unavailable phases and cache entries use encoded size', () => {
  const { probe } = install({
    PerformanceObserver: class {
      constructor(callback) { this.callback = callback }
      observe() {
        this.callback({ getEntries: () => [
          { name: 'https://cdn.test/restricted.js', startTime: 10, duration: 30, transferSize: 100, responseEnd: 40 },
          { name: 'https://cdn.test/cache.js', startTime: 50, duration: 1, transferSize: 0, encodedBodySize: 700, decodedBodySize: 1400 },
        ] })
      }
      disconnect() {}
    },
  })
  const restricted = probe.read('network', 'restricted', 5).at(-1)
  assert.equal(restricted.timing.ttfb, 0)
  assert.equal(restricted.timing.download, 0)
  const cached = probe.read('network', 'cache', 5).at(-1)
  assert.equal(cached.bytes, 700)
  assert.equal(cached.decodedBytes, 1400)
})

test('dialogs are answered by policy, and recorded either way', () => {
  const { page, probe } = install()
  assert.equal(page.confirm('native?'), 'native-confirm')
  assert.equal(probe.dialogPolicy, 'native')
  assert.equal(probe.read('dialogs', '', 5).length, 0)
  assert.equal(probe.setDialogPolicy('dismiss'), 'dismiss')
  assert.equal(page.confirm('delete?'), false)
  assert.equal(page.alert('hi'), undefined)
  assert.equal(page.prompt('name?', 'x'), null)
  assert.equal(probe.read('dialogs', '', 5).length, 3)

  assert.equal(probe.setDialogPolicy('accept'), 'accept')
  assert.equal(page.confirm('sure?'), true)
  assert.equal(page.prompt('name?', 'typed'), 'typed')
  const last = probe.read('dialogs', '', 5).at(-1)
  assert.equal(last.answered, 'accepted')
  assert.equal(probe.setDialogPolicy('native'), 'native')
  assert.equal(page.confirm('restored?'), 'native-confirm')
})

test('an invalid policy is refused rather than applied', () => {
  const { probe } = install()
  assert.equal(probe.setDialogPolicy('maybe'), 'native')
  assert.equal(probe.dialogPolicy, 'native')
})

test('settle reports what it can see, and clears a buffer without touching the others', () => {
  const { page, probe } = install()
  page.console.log('x')
  const settle = probe.settle()
  assert.equal(settle.pending, 0)
  assert.equal(settle.readyState, 'complete')
  assert.ok(Number.isFinite(settle.quietMs))

  probe.clear('console')
  assert.equal(probe.read('console', '', 5).length, 0)
  assert.equal(Array.isArray(probe.read('network', '', 5)), true, 'the other buffers are untouched')
})


test('settle excludes old long-poll requests while keeping them visible as evidence', () => {
  const { probe } = install()
  probe.pendingStarts.push({ at: Date.now() - 6000 })
  probe.pending = 1
  const settled = probe.settle()
  assert.equal(settled.pending, 0)
  assert.equal(settled.longPollPending, 1)

  probe.pendingStarts.push({ at: Date.now() })
  probe.pending = 2
  const active = probe.settle()
  assert.equal(active.pending, 1)
  assert.equal(active.longPollPending, 1)
})

test('find resolves text to a centre point, and says what it found', () => {
  const { page } = install()
  const hit = page.__dshProbe.find({ text: 'agree' })
  assert.equal(hit.x, 60)
  assert.equal(hit.y, 30)
  assert.match(hit.described, /div/)
  assert.equal(page.__dshProbe.find({ css: '#missing' }), null, 'a miss is null, not an exception')
})

test('overlayAt reports what covers a point, and the dismiss control when there is one', () => {
  const page = makePage()
  const button = {
    tagName: 'BUTTON',
    innerText: 'Accept all',
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 100, top: 200, width: 80, height: 24 }),
  }
  const banner = {
    tagName: 'DIV',
    innerText: 'Cookies',
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 180, width: 400, height: 60 }),
    querySelectorAll: () => [button],
    parentElement: null,
  }
  page.document.elementFromPoint = () => banner
  page.getComputedStyle = () => ({ position: 'fixed', zIndex: '9999' })
  vm.runInNewContext(PROBE_INSTALL_SCRIPT, page)
  const cover = page.__dshProbe.overlayAt(120, 210)
  assert.equal(cover.covers, 'div "Cookies"')
  assert.equal(cover.dismiss.label, 'Accept all')
  assert.equal(cover.dismiss.x, 140)
  assert.equal(cover.dismiss.y, 212)
})

test('overlayAt does not take the found target own child, also in a shadow root, for an overlay', () => {
  const element = (tagName, parentElement, extra = {}) => ({ tagName, innerText: 'Login', parentElement, getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 100, top: 200, width: 80, height: 24 }), querySelectorAll: () => [], ...extra })
  const button = element('BUTTON', null)
  const icon = element('I', button)
  const page = makePage()
  page.document.querySelector = () => button
  page.document.querySelectorAll = () => [button]
  page.document.elementFromPoint = () => icon
  page.getComputedStyle = () => ({ position: 'static', zIndex: '0' })
  vm.runInNewContext(PROBE_INSTALL_SCRIPT, page)
  const hit = page.__dshProbe.find({ css: 'button[type=submit]' })
  assert.deepEqual({ ...page.__dshProbe.overlayAt(hit.x, hit.y) }, { covers: null, dismiss: null })

  const host = element('X-FORM', null)
  const inner = element('SPAN', null, { parentNode: null })
  const shadowButton = element('BUTTON', null, { parentNode: { host } })
  inner.parentElement = shadowButton
  host.shadowRoot = { elementFromPoint: () => inner }
  page.document.elementFromPoint = () => host
  page.__dshProbe.lastFound = shadowButton
  assert.equal(page.__dshProbe.overlayAt(140, 212).covers, null, 'a hit inside the shadow tree of the target lands on it')

  const panel = element('SECTION', null)
  const modal = element('DIV', panel, { innerText: 'Dialog' })
  const close = element('BUTTON', modal, { innerText: 'Close' })
  modal.querySelectorAll = () => [close]
  page.document.elementFromPoint = () => close
  page.getComputedStyle = node => (node === modal ? { position: 'fixed', zIndex: '1000' } : { position: 'static', zIndex: '0' })
  page.__dshProbe.lastFound = panel
  assert.equal(page.__dshProbe.overlayAt(140, 212).dismiss.label, 'Close', 'a modal inside the target is still an overlay to dismiss')

  const banner = element('DIV', null)
  page.document.elementFromPoint = () => banner
  page.__dshProbe.lastFound = button
  page.getComputedStyle = () => ({ position: 'fixed', zIndex: '9999' })
  assert.equal(page.__dshProbe.overlayAt(140, 212).covers, 'div "Login"', 'a real overlay is still reported')
})

test('overlayAt descends into same-origin iframes (and nested shadow roots) with offset translation', () => {
  const page = makePage()
  const iframeDoc = {
    defaultView: null,
    documentElement: null,
    querySelector: () => null,
    querySelectorAll: () => [],
    elementFromPoint: () => null,
  }
  const iframe = {
    tagName: 'IFRAME',
    innerText: '',
    clientLeft: 2,
    clientTop: 3,
    ownerDocument: page.document,
    contentDocument: iframeDoc,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 100, top: 50, width: 400, height: 300 }),
    querySelectorAll: () => [],
    parentElement: null,
  }
  iframeDoc.defaultView = {
    frameElement: iframe,
    getComputedStyle: node => (node === modal ? { position: 'fixed', zIndex: '500' } : { position: 'static', zIndex: '0' }),
  }

  const button = {
    tagName: 'BUTTON',
    innerText: 'Submit',
    ownerDocument: iframeDoc,
    parentElement: null,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 20, top: 40, width: 80, height: 20 }),
    querySelectorAll: () => [],
  }
  const icon = {
    tagName: 'I',
    innerText: '',
    ownerDocument: iframeDoc,
    parentElement: button,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 30, top: 45, width: 10, height: 10 }),
    querySelectorAll: () => [],
  }
  const modal = {
    tagName: 'DIV',
    innerText: 'Cookie dialog',
    ownerDocument: iframeDoc,
    parentElement: null,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 300, height: 200 }),
    querySelectorAll: () => [dismissBtn],
  }
  const dismissBtn = {
    tagName: 'BUTTON',
    innerText: 'Accept',
    ownerDocument: iframeDoc,
    parentElement: modal,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 40, top: 60, width: 60, height: 20 }),
    querySelectorAll: () => [],
  }

  const seenCoords = []
  iframeDoc.querySelector = selector => (selector === '#inside' ? button : null)
  iframeDoc.querySelectorAll = () => [button]
  iframeDoc.elementFromPoint = (x, y) => {
    seenCoords.push([x, y])
    return icon
  }
  page.document.querySelector = () => null
  page.document.querySelectorAll = selector => (selector === '*' ? [iframe] : [])
  page.document.elementFromPoint = () => iframe
  page.getComputedStyle = () => ({ position: 'static', zIndex: '0' })

  vm.runInNewContext(PROBE_INSTALL_SCRIPT, page)
  const hit = page.__dshProbe.find({ css: '#inside' })
  // frameOffset = (100+2, 50+3) = (102, 53); button center = (20+40, 40+10) = (60, 50) -> (162, 103)
  assert.equal(hit.x, 162)
  assert.equal(hit.y, 103)
  assert.deepEqual({ ...page.__dshProbe.overlayAt(hit.x, hit.y) }, { covers: null, dismiss: null }, 'child inside same-origin iframe target is not an overlay')
  assert.deepEqual(seenCoords.at(-1), [60, 50], 'iframe elementFromPoint received iframe-local coordinates')

  // Real modal inside the same-origin iframe: must be reported with top-viewport dismiss coordinates.
  iframeDoc.elementFromPoint = () => modal
  const blocked = page.__dshProbe.overlayAt(hit.x, hit.y)
  assert.equal(blocked.covers, 'div "Cookie dialog"')
  assert.equal(blocked.dismiss.label, 'Accept')
  // dismiss center in iframe = (40+30, 60+10) = (70, 70); plus frameOffset (102, 53) = (172, 123)
  assert.equal(blocked.dismiss.x, 172)
  assert.equal(blocked.dismiss.y, 123)

  // Cross-origin iframe whose contentDocument throws SecurityError must degrade cleanly without throwing.
  const crossOriginFrame = {
    tagName: 'IFRAME',
    innerText: '',
    get contentDocument() { throw new Error('SecurityError: blocked cross-origin frame') },
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 200 }),
    querySelectorAll: () => [],
    parentElement: null,
  }
  page.document.elementFromPoint = () => crossOriginFrame
  const opaque = page.__dshProbe.overlayAt(100, 100)
  assert.equal(opaque.covers, 'iframe')
  assert.equal(opaque.dismiss, null)
})

test('a call on a page without the probe answers with an error instead of throwing', () => {
  const page = makePage()
  const value = vm.runInNewContext(probeCallScript('read', ['console', '', 5]), page)
  assert.equal(JSON.parse(value).error, 'probe-not-installed')
})

test('the drag gesture fires pointer and mouse events in order', () => {
  const page = makePage()
  const value = vm.runInNewContext(dragScript({ x: 10, y: 10 }, { x: 50, y: 50 }, 4), page)
  const parsed = JSON.parse(value)
  assert.equal(parsed.ok, true)
  const types = page.dispatched
  assert.equal(types[0], 'pointerdown')
  assert.ok(types.includes('pointermove') && types.includes('mousemove'))
  assert.equal(types.at(-1), 'mouseup')
})

test('an observation install leaves dialog function identities unchanged', () => {
  const page = makePage()
  const confirm = page.confirm
  const alert = page.alert
  const prompt = page.prompt
  vm.runInNewContext(PROBE_INSTALL_SCRIPT, page)
  page.__dshProbe.summary()
  assert.equal(page.confirm, confirm)
  assert.equal(page.alert, alert)
  assert.equal(page.prompt, prompt)
})

test('network cursors count completions and ignore previously completed responses', async () => {
  let complete
  const { page, probe } = install({ fetch: () => new Promise(resolve => { complete = resolve }) })
  const pending = page.fetch('/before-wait')
  const cursor = probe.networkCursor()
  complete({ status: 200 })
  await pending
  const row = probe.read('network', '', 5)[0]
  assert.ok(row.sequence > cursor.sequence, 'an in-flight response completed after the cursor')
  const second = probe.networkCursor()
  assert.equal(row.sequence > second.sequence, false, 'the old response cannot satisfy another wait')
  probe.clear('network')
  assert.equal(probe.networkCursor().sequence, second.sequence)
})

test('fixed operations reject JavaScript methods and serialize text as data', () => {
  assert.throws(() => pageOperationScript({ operation: 'probe', method: 'constructor', args: ['return 1'] }), /unsupported/)
  assert.throws(() => pageOperationScript({ operation: 'script', script: 'return 1' }), /unsupported/)
  const page = makePage()
  assert.equal(vm.runInNewContext(pageOperationScript({ operation: 'text', text: '"); globalThis.injected = true; (' }), page), 'false')
  assert.equal(page.injected, undefined)
})

test('probe secret redaction keeps whitespace escapes in generated page code', () => {
  assert.ok(PROBE_INSTALL_SCRIPT.includes('[ \\t]*:[ \\t]*'))
  assert.ok(PROBE_INSTALL_SCRIPT.includes('bearer(?:\\s'))
})

test('mutation observation includes open shadow roots', () => {
  const observed = []
  class CapturingMutationObserver {
    constructor(callback) { this.callback = callback }
    observe(target) { observed.push(target) }
    disconnect() {}
  }
  const page = makePage({ MutationObserver: CapturingMutationObserver })
  const shadow = { nodeType: 11, querySelectorAll: () => [] }
  const host = { tagName: 'DIV', shadowRoot: shadow, querySelectorAll: () => [] }
  page.document.querySelectorAll = selector => selector === '*' ? [host] : []
  vm.runInNewContext(PROBE_INSTALL_SCRIPT, page, { filename: 'page-probe.js' })
  assert.ok(observed.includes(page.document), 'the top document is observed')
  assert.ok(observed.includes(shadow), 'the open shadow root is observed')
})

test('summary rescans deep root identity and invalidates after a shadow root appears', () => {
  const observed = []
  const active = []
  class CapturingMutationObserver {
    constructor(callback) { this.callback = callback }
    observe(target) { observed.push(target); if (!active.includes(target)) active.push(target) }
    disconnect() { active.length = 0 }
  }
  const page = makePage({ MutationObserver: CapturingMutationObserver })
  const host = { tagName: 'DIV', querySelectorAll: () => [] }
  page.document.querySelectorAll = selector => selector === '*' ? [host] : []
  vm.runInNewContext(PROBE_INSTALL_SCRIPT, page, { filename: 'page-probe.js' })
  const before = page.__dshProbe.summary().mutationGeneration
  host.shadowRoot = { nodeType: 11, querySelectorAll: () => [] }
  const after = page.__dshProbe.summary()
  assert.equal(after.mutationGeneration, before + 1)
  assert.ok(observed.includes(host.shadowRoot), 'the newly discovered root is observed for later mutations')
  host.shadowRoot = undefined
  page.__dshProbe.summary()
  assert.deepEqual(active, [page.document], 'detached shadow trees stop being retained')
})
