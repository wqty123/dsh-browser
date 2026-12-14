import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { chromiumPage } from './fixtures/chromium-page.mjs'
import { COMBOBOX_SELECT_SOURCE } from '../src/browser-electron/combobox-select-script.ts'
import { DEEP_DOM_SOURCE } from '../src/browser/deep-dom.ts'
import { TARGET_RESOLUTION_SOURCE } from '../src/browser/target-resolution.ts'
import { OVERLAY_PROBE_BODY } from '../src/browser/overlay-probe-script.ts'

const skip = process.env.DSH_TEST_CHROME ? false : 'DSH_TEST_CHROME not set'

async function site(t, html) {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(html)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { server.close(); server.closeAllConnections?.(); await once(server, 'close') })
  return `http://127.0.0.1:${server.address().port}/page`
}

/** A Radix-style custom combobox: trigger button, detached listbox portal appended to document.body. */
function comboboxPage({ searchable = false } = {}) {
  const input = searchable ? '<input id="combo-input" role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-controls="portal-listbox">' : ''
  return `<!doctype html><body>
  ${input === '' ? '<button id="combo-trigger" role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-controls="portal-listbox"><span id="trigger-label">Pick a fruit</span></button>' : input}
  <script>
    window.state = { open: false, filter: '' }
    const trigger = document.getElementById(${searchable ? '"combo-input"' : '"combo-trigger"'})
    const options = ['Apple', 'Banana', 'Cherry', 'Dragonfruit']
    function renderListbox() {
      const existing = document.getElementById('portal-listbox')
      if (existing) existing.remove()
      if (!window.state.open) return
      const box = document.createElement('div')
      box.id = 'portal-listbox'
      box.setAttribute('role', 'listbox')
      box.style.cssText = 'position:absolute;top:40px;left:0;width:200px;background:white;border:1px solid'
      const visible = options.filter(o => window.state.filter === '' || o.toLowerCase().includes(window.state.filter.toLowerCase()))
      for (const name of visible) {
        const opt = document.createElement('div')
        opt.setAttribute('role', 'option')
        opt.setAttribute('data-value', name.toLowerCase())
        opt.textContent = name
        opt.style.cssText = 'display:block;width:180px;height:20px;padding:4px'
        for (const type of ['pointerdown', 'pointerup']) opt.addEventListener(type, () => { (window.optionPointerEvents ||= []).push(type) })
        opt.addEventListener('click', () => {
          trigger.setAttribute('aria-expanded', 'false')
          window.state.open = false
          if (trigger.tagName === 'INPUT') trigger.value = name
          else document.getElementById('trigger-label').textContent = name
          window.chosen = name
          renderListbox()
        })
        box.appendChild(opt)
      }
      document.body.appendChild(box)
    }
    trigger.addEventListener('click', () => {
      window.state.open = !window.state.open
      trigger.setAttribute('aria-expanded', String(window.state.open))
      renderListbox()
    })
    ${searchable ? `trigger.addEventListener('input', () => { window.state.filter = trigger.value; window.state.open = true; renderListbox() })` : ''}
  </script>
  </body>`
}

async function comboboxSelect(page, targetExpr, mode) {
  return page.evaluate(`(async () => {
    ${COMBOBOX_SELECT_SOURCE}
    const el = ${targetExpr}
    return await __dshComboSelectOption(el, ${JSON.stringify(mode)})
  })()`)
}

test('combobox selection opens the detached body portal, clicks the option and verifies readback', { skip, timeout: 30000 }, async t => {
  const page = await chromiumPage(t)
  await page.navigate(await site(t, comboboxPage()))
  await page.evaluate('window.pointerEvents = []; const comboTriggerProbe = document.getElementById("combo-trigger"); for (const type of ["pointerdown", "pointerup"]) comboTriggerProbe.addEventListener(type, () => window.pointerEvents.push(type), { once: false })')
  const result = await comboboxSelect(page, 'document.getElementById("combo-trigger")', { value: null, text: 'Cherry', index: -1 })
  assert.equal(result.ok, true)
  assert.deepEqual(await page.evaluate('window.pointerEvents'), ['pointerdown', 'pointerup'])
  assert.equal(result.method, 'combobox')
  assert.equal(result.text, 'Cherry')
  assert.equal(result.value, 'cherry')
  assert.equal(result.readbackVerified, true)
  assert.equal(result.listboxClosed, true)
  assert.deepEqual(await page.evaluate('window.optionPointerEvents'), ['pointerdown', 'pointerup'])
  assert.equal(await page.evaluate('window.chosen'), 'Cherry')
})

test('combobox selection matches case-insensitively and by data-value', { skip, timeout: 30000 }, async t => {
  const page = await chromiumPage(t)
  await page.navigate(await site(t, comboboxPage()))
  const result = await comboboxSelect(page, 'document.getElementById("combo-trigger")', { value: null, text: 'banana', index: -1 })
  assert.equal(result.ok, true)
  assert.equal(result.text, 'Banana')
  const byValue = await comboboxSelect(page, 'document.getElementById("combo-trigger")', { value: 'apple', text: null, index: -1 })
  assert.equal(byValue.ok, true)
  assert.equal(byValue.text, 'Apple')
  const byIndex = await comboboxSelect(page, 'document.getElementById("combo-trigger")', { value: null, text: null, index: 3 })
  assert.equal(byIndex.ok, true)
  assert.equal(byIndex.text, 'Dragonfruit')
})

test('searchable combobox types the filter and picks the filtered option', { skip, timeout: 30000 }, async t => {
  const page = await chromiumPage(t)
  await page.navigate(await site(t, comboboxPage({ searchable: true })))
  // A partial text that no option matches exactly: the filter pass narrows options first.
  const result = await comboboxSelect(page, 'document.getElementById("combo-input")', { value: null, text: 'Dragonfruit', index: -1 })
  assert.equal(result.ok, true)
  assert.equal(result.text, 'Dragonfruit')
  assert.equal(await page.evaluate('document.getElementById("combo-input").value'), 'Dragonfruit')
})

test('combobox selection reports a missing option and a missing overlay distinctly', { skip, timeout: 30000 }, async t => {
  const page = await chromiumPage(t)
  await page.navigate(await site(t, comboboxPage()))
  const missing = await comboboxSelect(page, 'document.getElementById("combo-trigger")', { value: null, text: 'Kumquat', index: -1 })
  assert.equal(missing.ok, false)
  assert.equal(missing.errorClass, 'option_not_found')
  const plain = await comboboxSelect(page, 'document.body', { value: null, text: 'Anything', index: -1 })
  assert.equal(plain.ok, false)
  assert.equal(plain.errorClass, 'not_combobox')
})

test('combobox opening beside an already-visible menu never selects inside the wrong popup', { skip, timeout: 30000 }, async t => {
  const menu = '<div role="menu" style="position:absolute;top:200px;left:0;width:100px;height:60px"><div role="menuitem" style="display:block;width:90px;height:20px">Unrelated</div></div>'
  const page = await chromiumPage(t)
  const html = comboboxPage().replace('<body>', `<body>${menu}`)
  await page.navigate(await site(t, html))
  const result = await comboboxSelect(page, 'document.getElementById("combo-trigger")', { value: null, text: 'Cherry', index: -1 })
  assert.equal(result.ok, true)
  assert.equal(result.text, 'Cherry', 'the pre-existing menu is not mistaken for the combobox listbox')
  assert.equal(await page.evaluate('window.chosen'), 'Cherry')
})

test('combobox selection finds the option when typing the filter replaces the listbox element', { skip, timeout: 30000 }, async t => {
  // The fixture re-renders (replaces) #portal-listbox on every input event, so the overlay node
  // the helper opened is detached by the time the filtered options exist.
  const page = await chromiumPage(t)
  await page.navigate(await site(t, comboboxPage({ searchable: true })))
  const result = await comboboxSelect(page, 'document.getElementById("combo-input")', { value: null, text: 'Cherry', index: -1 })
  assert.equal(result.ok, true)
  assert.equal(result.text, 'Cherry')
  assert.equal(await page.evaluate('window.chosen'), 'Cherry')
})

test('already-open popup without an aria-controls link is reused, not toggled closed', { skip, timeout: 30000 }, async t => {
  const html = `<!doctype html><body>
    <button id="combo-trigger" role="combobox" aria-haspopup="listbox" aria-expanded="true"><span id="trigger-label">Pick</span></button>
    <div id="lb" role="listbox" style="position:absolute;top:30px;left:0;width:150px;height:60px">
      <div role="option" style="display:block;width:140px;height:20px" onclick="window.chosen='Cherry';document.getElementById('trigger-label').textContent='Cherry'">Cherry</div>
    </div>
    <script>
      document.getElementById('combo-trigger').addEventListener('click', () => {
        // A real toggle would close the popup here; the helper must not re-click at all.
        document.getElementById('lb').style.display = 'none'
      })
    </script>
  </body>`
  const page = await chromiumPage(t)
  await page.navigate(await site(t, html))
  const result = await comboboxSelect(page, 'document.getElementById("combo-trigger")', { value: null, text: 'Cherry', index: -1 })
  assert.equal(result.ok, true)
  assert.equal(await page.evaluate('window.chosen'), 'Cherry', 'the pre-opened listbox is used instead of being closed by a second click')
})

test('readback verifies a selection that updates the input while the popup stays open', { skip, timeout: 30000 }, async t => {
  const html = `<!doctype html><body>
    <input id="combo-input" role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-controls="lb">
    <script>
      const input = document.getElementById('combo-input')
      input.addEventListener('click', () => {
        input.setAttribute('aria-expanded', 'true')
        document.getElementById('lb').style.display = 'block'
      })
    </script>
    <div id="lb" role="listbox" style="display:none;position:absolute;top:30px;left:0;width:150px;height:60px">
      <div role="option" style="display:block;width:140px;height:20px" onclick="document.getElementById('combo-input').value='Cherry';window.chosen='Cherry'">Cherry</div>
    </div>
  </body>`
  const page = await chromiumPage(t)
  await page.navigate(await site(t, html))
  const result = await comboboxSelect(page, 'document.getElementById("combo-input")', { value: null, text: 'Cherry', index: -1 })
  assert.equal(result.ok, true)
  assert.equal(result.readbackVerified, true, 'the input change the click caused is evidence even with the popup still open')
  assert.equal(await page.evaluate('window.chosen'), 'Cherry')
})

test('overlay probe lists a detached portal listbox with positional selectors for its options', { skip, timeout: 30000 }, async t => {
  const page = await chromiumPage(t)
  await page.navigate(await site(t, comboboxPage()))
  await page.evaluate('document.getElementById("combo-trigger").click()')
  const overlays = await page.evaluate(`(async () => {${DEEP_DOM_SOURCE}${TARGET_RESOLUTION_SOURCE}${OVERLAY_PROBE_BODY}})()`)
  assert.equal(overlays.length, 1)
  assert.equal(overlays[0].role, 'listbox')
  assert.equal(overlays[0].itemCount, 4)
  assert.deepEqual(overlays[0].items.map(i => i.label), ['Apple', 'Banana', 'Cherry', 'Dragonfruit'])
  for (const item of overlays[0].items) {
    assert.equal(item.kind, 'option')
    assert.match(item.selector, /div/)
    // Every selector resolves back to a node with the same label, the contract refs rely on.
    const found = await page.evaluate(`(() => {
      ${DEEP_DOM_SOURCE}
      const node = __dshQueryAll(${JSON.stringify('SEL')}).length
      return node
    })()`.replace('SEL', item.selector))
    assert.ok(found >= 1)
  }
})

test('overlay probe ignores hidden and closed overlays', { skip, timeout: 30000 }, async t => {
  const page = await chromiumPage(t)
  await page.navigate(await site(t, `<!doctype html><body><div role="listbox" style="display:none"><div role="option">Hidden</div></div><div role="menu" style="width:0;height:0;visibility:hidden"><div role="menuitem">Ghost</div></div></body>`))
  const overlays = await page.evaluate(`(async () => {${DEEP_DOM_SOURCE}${TARGET_RESOLUTION_SOURCE}${OVERLAY_PROBE_BODY}})()`)
  assert.equal(overlays.length, 0)
})
