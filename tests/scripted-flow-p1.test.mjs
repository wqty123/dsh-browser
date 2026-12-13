/**
 * Scripted-flow P1: dsh_browser_code end to end on a real headless Chromium against local fixture
 * pages (complex forms, pagination, file upload, OAuth manual takeover, Shadow DOM, Canvas and
 * cell timeout/cancel). Gated on DSH_TEST_CHROME like the other real-browser suites.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { codeBrowser, downloadFixtureBytes, fixtureSite, ITEMS } from './fixtures/scripted-flow-e2e.mjs'

const skip = process.env.DSH_TEST_CHROME ? false : 'DSH_TEST_CHROME not set'
const ok = result => { assert.equal(result.ok, true, result.output); return result }

test('complex form: labelled, placeholder, dependent select, radio, controlled input, validation and submit', { skip, timeout: 60000 }, async t => {
  const site = await fixtureSite(t)
  const { run } = await codeBrowser(t)
  const result = ok(await run(`await goto_url(${JSON.stringify(site.url('/form'))})
const firstFill = await fill([{ label: 'Full name', value: 'Alice Zhang' }, { label: 'Email', value: 'alice@example.test' }, { placeholder: 'Phone number', value: '+86 10 5555' }])
print(JSON.stringify(firstFill.fields))
print(await fill_input('#nick', '  ally '))
await select('#country', 'Japan')
await wait_for_element('#region:not([disabled]) option')
await select('#region', 'Osaka')
await fill([{ name: 'plan', kind: 'radio', value: 'pro' }, { label: 'Notes', kind: 'textarea', value: 'line one\\nline two' }, { label: 'Nickname', value: '  ally ' }])
await click('Create account')
print(await js('document.getElementById("error").textContent'))`))
  const firstFields = JSON.parse(result.output.trim().split('\n')[0])
  assert.deepEqual(firstFields.map(field => [field.target, field.readbackVerified]), [['Full name', true], ['Email', true], ['Phone number', true]])
  assert.match(result.output.trim().split('\n')[1], /^Input dispatched \(replace via input, outcome unverified\)\. Readback verified\./)
  assert.equal(site.state.forms.length, 0, 'client-side validation blocked the first submit')
  const done = ok(await run(`const termsFill = await fill([{ label: 'I accept the terms', kind: 'checkbox', value: 'true' }])
print(JSON.stringify(termsFill.fields))
await click('Create account')
await wait_for_element('#echo')
JSON.parse(await js('document.getElementById("echo").textContent'))`))
  const termsFields = JSON.parse(done.output.trim().split('\n')[0])
  assert.deepEqual(termsFields.map(field => [field.method, field.readbackVerified, field.inputType]), [['checkbox', true, 'checkbox']])
  assert.match(done.output, /Account created|alice@example\.test/)
  assert.deepEqual(site.state.forms, [{ full: 'Alice Zhang', email: 'alice@example.test', phone: '+86 10 5555', country: 'jp', region: 'Osaka',
    plan: 'pro', notes: 'line one\r\nline two', nick: 'ALLY', terms: 'yes' }])
})

test('folded input controls a select, checkbox, radio and clear in a real browser', { skip, timeout: 60000 }, async t => {
  const site = await fixtureSite(t)
  const { run } = await codeBrowser(t)
  const result = ok(await run(`await goto_url(${JSON.stringify(site.url('/form'))})
const input = tools.dsh_browser_input
await input({ target: { by: 'css', value: '#full' }, value: 'Alice', mode: 'replace' })
await input({ target: { by: 'css', value: '#full' }, value: ' Zhang', mode: 'append' })
print('appended=' + await js('document.getElementById("full").value'))
await input({ target: { by: 'css', value: '#full' }, mode: 'clear' })
await input({ target: { by: 'css', value: '#country' }, value: 'jp', mode: 'replace' })
await wait_for_element('#region:not([disabled]) option')
await input({ target: { by: 'css', value: '#region' }, optionIndex: 1 })
await js('region.add(new Option("Duplicate A", "same")); region.add(new Option("Duplicate B", "same"))')
await input({ target: { by: 'css', value: '#region' }, optionIndex: 3 })
await js('const rich=document.createElement("div"); rich.id="rich"; rich.contentEditable="true"; rich.innerHTML="<p><b>Hello</b></p>"; document.body.append(rich)')
await input({ target: { by: 'css', value: '#rich' }, value: ' world', mode: 'append' })
print('rich=' + await js('document.getElementById("rich").innerHTML'))
await js('const multi=document.createElement("select"); multi.id="multi"; multi.multiple=true; multi.innerHTML="<option value=a selected>A</option><option value=b>B</option>"; document.body.append(multi)')
await input({ target: { by: 'css', value: '#multi' }, optionValue: 'b' })
await input({ target: { by: 'css', value: 'input[name=plan][value=free]' }, checked: false })
await input({ target: { by: 'css', value: 'input[name=plan][value=pro]' }, value: true })
await input({ target: { by: 'css', value: 'input[name=plan][value=pro]' }, mode: 'clear' })
await input({ target: { by: 'css', value: 'input[name=terms]' }, checked: true })
await js('JSON.stringify({ full: full.value, country: country.value, region: region.value, regionIndex: region.selectedIndex, free: signup.plan[0].checked, pro: signup.plan[1].checked, terms: signup.terms.checked, multi: [...multi.selectedOptions].map(o => o.value) })')`))
  assert.match(result.output, /^appended=Alice Zhang$/m)
  assert.match(result.output, /^rich=<p><b>Hello world<\/b><\/p>$/m)
  assert.deepEqual(JSON.parse(result.output.trim().split('\n').at(-1)), { full: '', country: 'jp', region: 'same', regionIndex: 3, free: false, pro: false, terms: true, multi: ['b'] })
})

test('typing into a clicked input follows focus into an autocomplete overlay input', { skip, timeout: 60000 }, async t => {
  const site = await fixtureSite(t)
  const { run } = await codeBrowser(t)
  const result = ok(await run(`await goto_url(${JSON.stringify(site.url('/overlay-type'))})
await type('#query', 'abc')
await js('document.getElementById("typed-target").textContent')`))
  assert.equal(result.output.trim().split('\n').at(-1), 'overlay:abc')

  const typed = ok(await run(`try { await fill_input('#party-date', 'tomorrow') } catch (error) { print('dateError=' + error.message) }
try { await fill_input('#volume', '20') } catch (error) { print('rangeError=' + error.message) }
print(await fill_input('#party-date', '2026-02-03'))
print(await fill_input('#volume', '7'))`))
  assert.match(typed.output, /dateError=.*date value must use YYYY-MM-DD format/)
  assert.match(typed.output, /rangeError=.*outside min\/max 1\/10/)
  assert.match(typed.output, /Input dispatched \(replace via input, outcome unverified\)\. Readback verified\./)

  const suggestion = ok(await run(`await tools.dsh_browser_input({ target: { by: 'css', value: '#query' }, value: 'alp', mode: 'insert', selectSuggestion: 'Alpha result' })
print('chosen=' + await js('document.getElementById("suggestion-chosen").textContent'))
try { await tools.dsh_browser_input({ target: { by: 'css', value: '#query' }, value: 'zzz', mode: 'insert', selectSuggestion: 'Missing result' }) } catch (error) { print('missing=' + error.message) }`))
  assert.match(suggestion.output, /chosen=alpha/)
  assert.match(suggestion.output, /missing=.*suggestion_not_found: typed text was inserted/)
})

test('editable wrappers retarget deterministically while decoys and sibling inputs fail closed', { skip, timeout: 60000 }, async t => {
  const site = await fixtureSite(t)
  const { run } = await codeBrowser(t)
  const result = ok(await run(`await goto_url(${JSON.stringify(site.url('/overlay-type'))})
await tools.dsh_browser_input({ target: { by: 'css', value: '#card-wrapper' }, value: '411111', mode: 'replace' })
print('wrapper=' + await js('document.getElementById("real-card").value'))
try { await type('#decoy-wrapper', '123') } catch (error) { print('decoy=' + error.message) }
try { await type('#multi-wrapper', '123') } catch (error) { print('multi=' + error.message) }
await js('document.getElementById("real-decoy").value + "/" + document.getElementById("hidden-decoy").value')`))
  assert.match(result.output, /^wrapper=411111$/m)
  assert.match(result.output, /decoy=.*decoy_detected:/)
  assert.match(result.output, /multi=.*ambiguous:/)
  assert.equal(result.output.trim().split('\n').at(-1), '/')
})

test('click and input failures expose actionability classes instead of silent mis-targeting', { skip, timeout: 60000 }, async t => {
  const site = await fixtureSite(t)
  const { run } = await codeBrowser(t)
  const result = ok(await run(`await goto_url(${JSON.stringify(site.url('/overlay-type'))})
try { await tools.dsh_browser_click({ target: { by: 'css', value: '#covered-action' } }) } catch (error) { print('covered=' + error.message) }
try { await tools.dsh_browser_input({ target: { by: 'css', value: '#readonly-note' }, value: 'x', mode: 'insert' }) } catch (error) { print('readonly=' + error.message) }
try { await tools.dsh_browser_input({ target: { by: 'css', value: '#volume' }, value: '7', mode: 'insert' }) } catch (error) { print('range=' + error.message) }
const filled = await tools.dsh_browser_input({ fields: [{ selector: '#readonly-note', value: 'changed' }] })
print('fillReadonly=' + filled.fields[0].errorClass + ':' + filled.fields[0].error)`))
  assert.match(result.output, /covered=.*covered:/)
  assert.match(result.output, /readonly=.*not_editable: target is read-only/)
  assert.match(result.output, /range=.*not_editable: target is not a text-editable control/)
  assert.match(result.output, /fillReadonly=not_editable:not_editable: target is read-only/)
})

test('long form below the fold: clicking Submit order posts the form and keeps the tab intact', { skip, timeout: 60000 }, async t => {
  const site = await fixtureSite(t)
  const { run } = await codeBrowser(t)
  const done = ok(await run(`await goto_url(${JSON.stringify(site.url('/long-form'))})
await fill([
  { name: 'custname', value: 'Bob' },
  { name: 'custtel', value: '555-0100' },
  { name: 'custemail', value: 'bob@example.test' },
  { name: 'size', kind: 'radio', value: 'large' },
  { name: 'topping', kind: 'checkbox', value: 'true' },
  { name: 'comments', kind: 'textarea', value: 'Ring bell' },
])
await click('Submit order')
await wait_for_text('"custname"')
const tabs = (await list_tabs()).tabs
const raw = await js('(document.querySelector("pre") || document.body).textContent')
const body = JSON.parse(raw)
JSON.stringify({ tabCount: tabs.length, url: tabs[0]?.url, form: body.form })`))
  const summary = JSON.parse(done.output.trim().split('\n').at(-1))
  assert.equal(summary.tabCount, 1, 'no stray about:blank tab created on submit')
  assert.equal(summary.url, site.url('/long-form'))
  assert.equal(site.state.forms.length, 1, 'clicking Submit order posted to the server')
  assert.deepEqual(summary.form, {
    custname: 'Bob', custtel: '555-0100', custemail: 'bob@example.test',
    size: 'large', topping: 'bacon', comments: 'Ring bell',
  })
})

test('download saves a multi-chunk URL through the launched system browser carrier', { skip, timeout: 60000 }, async t => {
  const site = await fixtureSite(t)
  const { run, downloadDir } = await codeBrowser(t)
  const target = join(downloadDir, 'fixture-report.bin')
  const result = ok(await run(`await goto_url(${JSON.stringify(site.url('/form'))})
const saved = await call('download', { url: ${JSON.stringify(site.url('/report.bin'))}, savePath: ${JSON.stringify(target)} })
JSON.stringify(saved)`))
  const saved = JSON.parse(result.output.trim().split('\n').at(-1))
  const expected = downloadFixtureBytes()
  const expectedHash = createHash('sha256').update(expected).digest('hex')
  assert.equal(saved.path, target)
  assert.equal(saved.bytes, expected.length)
  assert.equal(saved.sha256, expectedHash)
  assert.equal(createHash('sha256').update(readFileSync(target)).digest('hex'), expectedHash)
})

test('semantic click waits for keyboard-driven smooth scrolling to settle', { skip, timeout: 60000 }, async t => {
  const site = await fixtureSite(t)
  const { run } = await codeBrowser(t)
  const result = ok(await run(`await goto_url(${JSON.stringify(site.url('/scroll-click'))})
await press_key('PageDown')
await click('Top action')
await js('document.getElementById("chosen").textContent')`))
  assert.equal(result.output.trim().split('\n').at(-1), 'top')
})

test('semantic click refuses a target replaced during scrolling instead of clicking stale coordinates', { skip, timeout: 60000 }, async t => {
  const site = await fixtureSite(t)
  const { run } = await codeBrowser(t)
  const result = ok(await run(`await goto_url(${JSON.stringify(site.url('/replace-on-scroll'))})
try { await click('Top action') } catch (error) { print('replaceGuarded=' + error.message) }
await js('document.getElementById("chosen").textContent')`))
  assert.match(result.output, /replaceGuarded=browser: click failed: target was replaced while scrolling/, 'a detached target is an explicit retryable error')
  assert.equal(result.output.trim().split('\n').at(-1), 'none', 'the stale zero-sized rectangle must not click the decoy at 0,0')
})

test('pagination: follows Next until it disappears, and a Load more feed until it is exhausted', { skip, timeout: 60000 }, async t => {
  const site = await fixtureSite(t)
  const { run } = await codeBrowser(t)
  const paged = ok(await run(`await goto_url(${JSON.stringify(site.url('/items'))})
const seen = []
for (let guard = 0; guard < 10; guard++) {
  seen.push(...await js('[...document.querySelectorAll(".item")].map(li => li.textContent)'))
  if (!await js('!!document.querySelector("a[rel=next]")')) break
  await click('Next ›')
  await wait_for_load()
}
print(JSON.stringify(seen))
await back()
print((await page_info()).url)`))
  const [list, url] = paged.output.trim().split('\n').slice(-2)
  assert.deepEqual(JSON.parse(list), ITEMS)
  assert.equal(url, site.url('/items?page=2'))
  const feed = ok(await run(`await goto_url(${JSON.stringify(site.url('/feed'))})
await wait_for_element('#feed .item')
for (let guard = 0; guard < 10 && await js('!!document.getElementById("more")'); guard++) {
  const before = await js('document.querySelectorAll("#feed .item").length')
  await click('#more')
  for (let i = 0; i < 40 && await js('document.querySelectorAll("#feed .item").length') === before; i++) await sleep(50)
}
JSON.stringify(await js('[...document.querySelectorAll("#feed .item")].map(li => li.textContent)'))`))
  assert.deepEqual(JSON.parse(feed.output.trim().split('\n').at(-1)), ITEMS)
})

test('file upload: a workspace file reaches the server byte for byte; a file outside the workspace is refused', { skip, timeout: 60000 }, async t => {
  const site = await fixtureSite(t)
  const { run, workspace } = await codeBrowser(t)
  const content = Buffer.from('id,name\n1,Alice\n2,Bob\n')
  const path = join(workspace, 'report.csv')
  writeFileSync(path, content)
  const outside = join(tmpdir(), `p1-outside-${process.pid}.txt`)
  writeFileSync(outside, 'secret')
  t.after(() => rmSync(outside, { force: true }))
  const result = ok(await run(`await goto_url(${JSON.stringify(site.url('/upload'))})
try { await upload_file('#file', ${JSON.stringify(outside)}) } catch (error) { print('refused: ' + error.message) }
const direct = await tools.dsh_browser_upload({ target: { by: 'css', value: 'input[type=file]', index: 1 }, path: ${JSON.stringify(path)} })
print('direct=' + JSON.stringify(direct))
const grant = await tools.dsh_browser_file_grant({ path: ${JSON.stringify(path)} })
print('grant=' + JSON.stringify(grant))
const uploaded = await tools.dsh_browser_upload({ target: { by: 'css', value: 'input[type=file]', index: 1 }, fileId: grant.fileId })
print('uploaded=' + JSON.stringify(uploaded))
print(await js('document.getElementById("picked").textContent'))
await click('Upload')
await wait_for_element('.file')
await js('document.querySelector(".file").textContent')`))
  assert.match(result.output, /refused: .*outside the task workspace/)
  assert.match(result.output, /direct=\{.*"ok":true/, 'the compatibility path form still succeeds')
  assert.match(result.output, /grant=\{.*"fileId":"f[0-9a-f]{12}".*"sha256":"[0-9a-f]{64}"/, 'the grant returns an opaque handle and integrity evidence')
  assert.match(result.output, /uploaded=\{.*"uses":1/, 'the handle upload records first use')
  assert.match(result.output, /uploaded=\{.*"ok":true/, 'the handle upload succeeds')
  assert.equal(result.output.includes(path), false, 'neither output exposes the local file path')
  assert.match(result.output, new RegExp(`picked: report\\.csv:${content.length}`))
  assert.deepEqual(site.state.uploads, [{ field: 'attachment', filename: 'report.csv', size: content.length, sha256: createHash('sha256').update(content).digest('hex') }])
})

test('OAuth manual takeover: the agent hands the provider sign-in to the human, a skip is not success, a done resumes on the signed-in page', { skip, timeout: 90000 }, async t => {
  const site = await fixtureSite(t)
  const requests = []
  const answers = ['rejected', 'allowed-once']
  const approval = {
    request: async request => {
      requests.push(request)
      const answer = answers.shift()
      if (answer === 'allowed-once') {
        // The human signs in at the provider; its page notices and redirects back through the callback.
        site.state.oauth.approved = true
        for (let i = 0; i < 100 && site.state.oauth.tokens.length === 0; i++) await new Promise(done => setTimeout(done, 50))
        await new Promise(done => setTimeout(done, 300))
      }
      return answer
    },
  }
  const { run } = await codeBrowser(t, { approval })
  const skipped = ok(await run(`await goto_url(${JSON.stringify(site.url('/app'))})
await click('Sign in with Example ID')
await wait_for_element('input[type=password]')
const first = await tools.dsh_browser_request_takeover({ reason: 'Sign in to Example ID', instructions: 'Enter the password and complete the human check' })
print(first.outcome)
await js('document.getElementById("robot").checked')`))
  assert.deepEqual(skipped.output.trim().split('\n').slice(-2), ['skipped', 'false'], 'a skipped takeover is reported as skipped and the human check is left alone')
  assert.equal(site.state.oauth.tokens.length, 0)
  const done = ok(await run(`const second = await tools.dsh_browser_request_takeover({ reason: 'Sign in to Example ID' })
print(second.outcome)
print(second.page.url)
print(second.page.fresh)
print(second.page.title)
await js('document.getElementById("who").textContent')`))
  assert.deepEqual(done.output.trim().split('\n').slice(-5), ['done', site.url('/app'), 'true', 'Dashboard', 'alice@example.test'])
  assert.equal(requests.length, 2)
  assert.ok(requests.every(request => request.toolName === 'dsh_browser_request_takeover' && /Sign in to Example ID/.test(request.displayReason.en)))
  assert.match(requests[0].displayReason.en, /complete the human check/)
  assert.deepEqual(site.state.oauth.tokens, ['tok-1'])
})

test('semantic text targets refuse ambiguous visible duplicates, ignore hidden duplicates, and honour explicit index', { skip, timeout: 60000 }, async t => {
  const site = await fixtureSite(t)
  const { run } = await codeBrowser(t)
  const ambiguous = ok(await run(`await goto_url(${JSON.stringify(site.url('/ambiguous'))})
try { await click('2 months free') } catch (error) { print(error.message) }
await js('document.getElementById("chosen").textContent')`))
  assert.match(ambiguous.output, /ambiguous text target/)
  assert.match(ambiguous.output, /#creator-card heading "creator"/, 'ambiguity evidence identifies the creator card')
  assert.match(ambiguous.output, /#business-card heading "business"/, 'ambiguity evidence identifies the business card')
  assert.equal(ambiguous.output.trim().split('\n').at(-1), 'none', 'an ambiguous click must not guess either card')

  const batch = ok(await run(`const batchResult = await tools.dsh_browser_do({ steps: [{ tap: { target: { by: 'text', value: '2 months free' } } }] })
print(batchResult.reason)
try { await tools.dsh_browser_hover({ target: { by: 'text', value: '2 months free' } }) } catch (error) { print(error.message) }
await js('document.getElementById("chosen").textContent')`))
  assert.match(batch.output, /ambiguous text target/, 'dsh_browser_do must use the same target truth as dsh_browser_click')
  assert.equal((batch.output.match(/ambiguous text target/g) || []).length, 2, 'hover must surface the same ambiguity instead of reporting a silent miss')
  assert.equal(batch.output.trim().split('\n').at(-1), 'none')

  const explicit = ok(await run(`await click({ text: '2 months free', index: 1 })
print(await js('document.getElementById("chosen").textContent'))
await click('Creator yearly billing')
print(await js('document.getElementById("chosen").textContent'))
await click('Learn more')
print(await js('document.getElementById("chosen").textContent'))
await click('Open documentation')
print(await js('document.getElementById("chosen").textContent'))
await click('Save draft')
print(await js('document.getElementById("chosen").textContent'))
try { await click('Save') } catch (error) { print('saveGuarded=' + error.message) }
print('afterSave=' + await js('document.getElementById("chosen").textContent'))
await click('Hidden extra')
print('hiddenExtra=' + await js('document.getElementById("chosen").textContent'))
await click('Submit draft')
print('submitDraft=' + await js('document.getElementById("chosen").textContent'))
await click('Hidden caption')
print('hiddenCaption=' + await js('document.getElementById("chosen").textContent'))
await js('document.getElementById("chosen").textContent')`))
  assert.deepEqual(explicit.output.trim().split('\n').filter(line => ['business', 'creator', 'learn', 'labelledby'].includes(line)), ['business', 'creator', 'learn', 'learn', 'labelledby'],
    'index selects the second visible duplicate, visible text is not masked by aria-label, and referenced accessible names remain clickable')
  assert.match(explicit.output, /saveGuarded=browser: click failed: ambiguous text target "Save": 2 visible matches/, 'a visible button input and a visible button are both counted')
  assert.match(explicit.output, /^afterSave=labelledby$/m, 'the refused duplicate save click changes nothing')
  assert.match(explicit.output, /^hiddenExtra=real-extra$/m, 'hidden descendant text does not impersonate the visible caption')
  assert.match(explicit.output, /^submitDraft=hidden-aria$/m, 'an accessible label hidden-text raw duplicate remains exactly targetable')
  assert.match(explicit.output, /^hiddenCaption=split-caption$/m, 'hidden interstitial text does not demote an exact visible caption to contains')
})

test('scoped accessibility reads one dynamic region without the whole-page firehose', { skip, timeout: 60000 }, async t => {
  const site = await fixtureSite(t)
  const { run } = await codeBrowser(t)
  const result = ok(await run(`await goto_url(${JSON.stringify(site.url('/ambiguous'))})
const full = await tools.dsh_browser_a11y({ maxNodes: 500 })
const scoped = await tools.dsh_browser_a11y({ selector: '#business-card', maxNodes: 500 })
const snap = await tools.dsh_browser_snapshot({ selector: '#business-card' })
const shallow = await tools.dsh_browser_snapshot({ selector: '#business-card', depth: 0 })
JSON.stringify({ full: full.count, scoped: scoped.count, names: scoped.nodes.map(node => node.role + ':' + node.name), depths: scoped.nodes.map(node => node.depth), snap: snap.elements.map(el => el.label), shallow: shallow.elements.length })`))
  assert.deepEqual(JSON.parse(result.output.trim().split('\n').at(-1)), {
    full: 14,
    scoped: 3,
    names: ['heading:Business', 'button:Business yearly billing', 'button:Open documentation'],
    depths: [1, 1, 1],
    snap: ['Business yearly billing', 'Open documentation'],
    shallow: 0,
  })
})

test('snapshot survives a form field named matches', { skip, timeout: 60000 }, async t => {
  const site = await fixtureSite(t)
  const { run } = await codeBrowser(t)
  const result = ok(await run(`await goto_url(${JSON.stringify(site.url('/named-matches'))})
const snap = await tools.dsh_browser_snapshot({})
JSON.stringify(snap.elements.map(el => el.label))`))
  assert.deepEqual(JSON.parse(result.output.trim().split('\n').at(-1)), ['Matches', 'Search'])
})

test('snapshot keeps legacy nested-root ordering at the element cap', { skip, timeout: 60000 }, async t => {
  const site = await fixtureSite(t)
  const { run } = await codeBrowser(t)
  const result = ok(await run(`await goto_url(${JSON.stringify(site.url('/root-order'))})
await wait_until('document.getElementById("outer-host").shadowRoot.querySelector("iframe").contentDocument?.querySelectorAll("button").length === 58')
const snap = await tools.dsh_browser_snapshot({})
JSON.stringify({ count: snap.elements.length, truncated: snap.truncated, first: snap.elements.slice(0, 3).map(el => el.label), last: snap.elements.at(-1)?.label, sibling: snap.elements.some(el => el.label === 'sibling shadow control') })`))
  assert.deepEqual(JSON.parse(result.output.trim().split('\n').at(-1)), {
    count: 60,
    // The cap no longer guesses truncation from `count === cap`: collection scans every
    // candidate before filling the budget, so exactly-at-cap with nothing omitted is a
    // complete read. (The sibling shadow control does not exist for the page at all —
    // outer-host's shadow root has no slot, so its light-DOM children never render.)
    truncated: false,
    first: ['top control', 'outer shadow control', 'frame 1'],
    last: 'frame 58',
    sibling: false,
  })
})

test('Shadow DOM: read, find, type and click reach nested open shadow roots and slotted content', { skip, timeout: 60000 }, async t => {
  const site = await fixtureSite(t)
  const { run } = await codeBrowser(t)
  const result = ok(await run(`await goto_url(${JSON.stringify(site.url('/shadow'))})
const text = await read()
print(text.includes('Outer shadow heading'), text.includes('Slotted light-DOM note'))
print(await find('Continue in shadow'))
await type('#user', 'bob')
await click('Continue in shadow')
try { await tools.dsh_browser_hover({ target: { by: 'xpath', value: '//*[@id="status"]' } }); print('xpath-hover-ok') } catch (error) { print('xpath-hover-error: ' + error.message) }
await js('document.getElementById("status").textContent')`))
  assert.match(result.output, /^true true$/m)
  assert.match(result.output, /Continue in shadow[^\n]* @ \d+,\d+/)
  assert.equal(result.output.trim().split('\n').at(-1), 'shadow user: bob')
  assert.match(result.output, /^xpath-hover-ok$/m, 'XPath hover keeps working when traversal reaches open shadow roots')
})

test('Canvas: a screenshot is returned and a coordinate click lands as a trusted event on the drawn control', { skip, timeout: 60000 }, async t => {
  const site = await fixtureSite(t)
  const { run } = await codeBrowser(t)
  const result = ok(await run(`await goto_url(${JSON.stringify(site.url('/canvas'))})
await screenshot()
const before = await js('board.toDataURL()')
const box = await js('(() => { const r = board.getBoundingClientRect(); return { x: r.left + board.clientLeft, y: r.top + board.clientTop } })()')
await click_at_xy(box.x + 320, box.y + 100)
await click_at_xy(box.x + 40, box.y + 40)
print(before !== await js('board.toDataURL()'))
JSON.stringify(await js('canvasHits()'))`))
  assert.equal(result.images.length, 1)
  const hits = JSON.parse(result.output.trim().split('\n').at(-1))
  assert.deepEqual(hits.map(hit => [hit.inside, hit.trusted]), [[true, true], [false, true]])
  assert.ok(Math.abs(hits[0].x - 320) <= 1 && Math.abs(hits[0].y - 100) <= 1, JSON.stringify(hits[0]))
  assert.match(result.output, /^true$/m, 'the canvas redrew after the hit')
})

test('timeout/cancel: a deadline or a cancel keeps printed output and the trace, and the tab stays usable', { skip, timeout: 90000 }, async t => {
  const site = await fixtureSite(t)
  const { run } = await codeBrowser(t)
  const items = JSON.stringify(site.url('/items'))
  ok(await run(`await goto_url(${JSON.stringify(site.url('/slow-script'))}); const kept = 1; 'ready'`))
  const deadline = await run(`print('before wait')
await wait_for_element('#never-appears', 2500)
print('unreachable')`, { timeoutMs: 1500 })
  assert.equal(deadline.ok, true)
  assert.match(deadline.output, /^before wait/)
  assert.match(deadline.output, /reached its 1500ms soft deadline but is still running/)
  assert.doesNotMatch(deadline.output, /unreachable/)
  await assert.rejects(run(`print(typeof kept)`, { timeoutMs: 1500 }), /previous cell is still running/)
  const collected = await run('', { timeoutMs: 5000 })
  assert.match(collected.output, /^before wait/)
  assert.doesNotMatch(collected.output, /unreachable/)
  let started = Date.now()
  const afterDeadline = ok(await run(`print(typeof kept); await goto_url(${items}); (await page_info()).title`))
  assert.deepEqual(afterDeadline.output.trim().split('\n').slice(-1), ['Items page 1 of 3'])
  assert.match(afterDeadline.output, /^number$/m, 'the continued REPL kept its variables')
  assert.ok(Date.now() - started < 8000, `recovered in ${Date.now() - started}ms`)

  // Cancel a navigation the server never answers, then navigate again in the same tab.
  const controller = new AbortController()
  setTimeout(() => controller.abort(new Error('user stopped')), 1000)
  const cancelled = await run(`print('navigating')
await goto_url(${JSON.stringify(site.url('/hang'))})
print('unreachable')`, { signal: controller.signal })
  assert.equal(cancelled.ok, false)
  assert.match(cancelled.output, /^navigating\nError: cell cancelled/)
  assert.deepEqual(cancelled.trace.map(entry => entry.tool), ['dsh_browser_open'])
  started = Date.now()
  const afterCancel = ok(await run(`await goto_url(${items}); (await page_info()).title`))
  assert.equal(afterCancel.output.trim().split('\n').at(-1), 'Items page 1 of 3')
  assert.ok(Date.now() - started < 8000, `a cancelled navigation must not stall the tab into quarantine (took ${Date.now() - started}ms)`)

  // A renderer stuck in page script past the soft deadline: the partial cell returns first,
  // collection waits for the renderer to recover, and the same tab remains usable.
  const busy = await run(`await goto_url(${JSON.stringify(site.url('/slow-script'))})
print('clicking')
await js('(() => { const end = Date.now() + 4000; while (Date.now() < end); return 1 })()')`, { timeoutMs: 1500 })
  assert.equal(busy.ok, true)
  assert.match(busy.output, /clicking/)
  assert.match(busy.output, /reached its 1500ms soft deadline but is still running/)
  const collectedBusy = await run('', { timeoutMs: 5000 })
  assert.equal(collectedBusy.ok, true)
  const afterBusy = ok(await run(`await goto_url(${items}); (await page_info()).title`))
  assert.equal(afterBusy.output.trim().split('\n').at(-1), 'Items page 1 of 3')
})

test('input evidence: commit events fire after input, filtering is classified, and multi-box OTP input fails closed', { skip, timeout: 60000 }, async t => {
  const site = await fixtureSite(t)
  const { run } = await codeBrowser(t)
  const result = ok(await run(`await goto_url(${JSON.stringify('URLHERE')})
await fill_input('#cm', 'abc')
print('evlog=' + await js('window.evlog.join(",")'))
const filtered = await tools.dsh_browser_input({ target: { by: 'css', value: '#flt' }, value: 'a1b2' })
print('filtered=' + JSON.stringify({ verified: filtered.readbackVerified, mismatch: filtered.readbackMismatch, actual: filtered.actualValue }))
try { await tools.dsh_browser_input({ target: { by: 'css', value: '#otp input' }, value: '1234' }); print('otp=no-error') } catch (error) { print('otp=' + error.message) }
const solo = await tools.dsh_browser_input({ target: { by: 'css', value: '#solo' }, value: '7' })
print('solo=' + JSON.stringify({ verified: solo.readbackVerified }))`.replace('URLHERE', site.url('/input-evidence'))))
  const lines = result.output.trim().split('\n')
  const evlog = lines.find(l => l.startsWith('evlog=')).slice('evlog='.length).split(',')
  assert.deepEqual(evlog, ['input', 'change', 'focusout', 'blur'], 'input/change then focusout/blur commit events, in order')
  const filtered = JSON.parse(lines.find(l => l.startsWith('filtered=')).slice('filtered='.length))
  assert.equal(filtered.verified, false)
  assert.equal(filtered.mismatch, 'filtered_or_truncated', 'a digit-filtered readback is classified, not a plain mismatch')
  assert.equal(filtered.actual, '12')
  assert.match(lines.find(l => l.startsWith('otp=')), /otp_multi_box/, 'a multi-character value in a single-character OTP box group fails closed')
  const solo = JSON.parse(lines.find(l => l.startsWith('solo=')).slice('solo='.length))
  assert.equal(solo.verified, true, 'a lone single-character box is not OTP-guarded')
})
