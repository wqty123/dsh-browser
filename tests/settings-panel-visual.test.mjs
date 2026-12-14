import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromiumPage } from './fixtures/chromium-page.mjs'
import { settingsPanelBundle } from './helpers/client-build.mjs'
import { SETTINGS_ROUTE, CREDENTIALS_ROUTE, COOKIE_STATUS_ROUTE, REFERENCE_LIST_ROUTE, RUNTIME_STATUS_ROUTE, COMPAT_REPORT_ROUTE } from '../assets/browser-policy.mjs'
import { TOOLBAR_HTML } from '../lib/browser-electron/toolbar-page.js'

const chrome = process.env.DSH_TEST_CHROME
const visualTest = chrome === undefined ? test.skip : test

const { DEFAULT_SETTINGS } = await import('../lib/host/settings-store.js')
const localeMessages = Object.fromEntries(await Promise.all(['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt'].map(async locale => [locale, (await import(`../assets/browser-panel-locales/${locale}.mjs`))[locale]])))
const requireFixture = createRequire(import.meta.url)
const { rolldown } = await import(pathToFileURL(createRequire(requireFixture.resolve('tsdown')).resolve('rolldown')).href)

async function reactBundle() {
  const bundle = await rolldown({ input: fileURLToPath(new URL('./fixtures/react-visual-entry.mjs', import.meta.url)), platform: 'browser' })
  try {
    const { output } = await bundle.generate({ format: 'iife' })
    return output[0].code
  } finally {
    await bundle.close()
  }
}

const BOOT = `
window.visualMount = async locale => {
  document.documentElement.lang = locale
  document.body.innerHTML = '<main id="root" class="dsh-bb-settings" style="width:100%;box-sizing:border-box"></main>'
  const dictionaries = new Map()
  let active = locale
  const localeService = {
    register(ns, values) { dictionaries.set(ns, values); return () => {} },
    bind(ns) { return key => dictionaries.get(ns)?.[active]?.[key] ?? key },
    getSnapshot() { return { active } },
    subscribe() { return () => {} },
  }
  let registration
  const ctx = {
    locale: localeService,
    effect(run) { const cleanup = run(); return typeof cleanup === 'function' ? cleanup : () => {} },
    slots: {
      inject(name, run) { if (name === 'settings.section') run() },
      register(spec, Component) { registration = { spec, Component }; return () => {} },
    },
  }
  const panel = window.__settingsPanelFactory(id => {
    if (id === 'react') return window.React
    throw new Error('unexpected require: ' + id)
  })
  panel.apply(ctx)
  if (!registration) throw new Error('settings section was not registered')
  const root = window.ReactDOMCreateRoot(document.getElementById('root'))
  root.render(window.React.createElement(registration.Component))
  await new Promise(resolve => setTimeout(resolve, 250))
  return true
}
window.visualMeasure = () => {
  const doc = document.documentElement
  const width = window.innerWidth
  const offenders = Array.from(document.querySelectorAll('button,input,select,summary,section,.dsh-bb-row'))
    .map(element => {
      const rect = element.getBoundingClientRect()
      return { text: (element.textContent || element.getAttribute('aria-label') || '').trim().slice(0, 80), left: rect.left, right: rect.right }
    })
    .filter(item => item.right - item.left > 1 && (item.left < -1 || item.right > width + 1))
    .slice(0, 8)
  return {
    width,
    scrollWidth: doc.scrollWidth,
    clientWidth: doc.clientWidth,
    bodyScrollWidth: document.body.scrollWidth,
    offenders,
    text: document.body.innerText,
  }
}
`

visualTest('Electron toolbar themes and concurrent overlays stay below tabs and report their full height', async t => {
  const bootstrap = `<script>
    window.events = {}; window.actions = [];
    window.bridge = {post: (action, payload) => window.actions.push({action, payload})};
    for (const name of ['Tabs', 'Downloads', 'Error', 'Banner', 'Find']) window.bridge['on' + name] = cb => window.events[name] = cb;
  </script>`
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end(TOOLBAR_HTML.replace('<script>', bootstrap + '<script>'))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const page = await chromiumPage(t)
  await page.command('Emulation.setDeviceMetricsOverride', { width: 1000, height: 800, deviceScaleFactor: 1, mobile: false })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  for (const theme of ['light', 'dark']) {
    await page.command('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
    await page.evaluate(`
      events.Tabs({ tabs: [{viewId:'v1', title:'Example', url:'https://example.com', active:true}], history: [{title:'Example docs', url:'https://example.com/docs'}] });
      events.Find({open:true, query:'Example', matches:3, activeMatch:1});
      events.Downloads({downloads:[{filename:'report.pdf', state:'progressing', received:50, total:100}]});
      events.Error('A long actionable error message '.repeat(12));
      events.Banner({id:'save', origin:'https://example.com', username:'alex@example.com'});
      document.getElementById('addr').value='example'; document.getElementById('addr').dispatchEvent(new Event('input'));
      new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    `)
    const state = await page.evaluate(`(() => {
      const ids = ['strip','nav','suggest','findbar','banner','dls','err'];
      const rects = ids.map(id => { const el = id === 'nav' ? document.querySelector('.nav') : document.getElementById(id); const r = el.getBoundingClientRect(); return {id, top:r.top, bottom:r.bottom, left:r.left, right:r.right, height:r.height}; });
      return {rects, body:getComputedStyle(document.body).backgroundColor, bg:getComputedStyle(document.querySelector('.nav')).backgroundColor, resize:actions.filter(a => a.action === 'overlay-resize').at(-1), error:document.getElementById('err').scrollHeight, svg:document.querySelectorAll('button svg').length};
    })()`)
    assert.equal(state.body, 'rgba(0, 0, 0, 0)', 'expanded toolbar never paints an opaque band')
    assert.equal(state.bg, theme === 'light' ? 'rgb(245, 246, 248)' : 'rgb(30, 32, 36)')
    assert.ok(state.svg >= 9, 'toolbar and tab buttons use SVG icons')
    for (let i = 2; i < state.rects.length; i += 1) {
      const rect = state.rects[i]
      assert.ok(rect.height > 0 && rect.left >= 0 && rect.right <= 1000, `${rect.id} is visible inside the viewport`)
      assert.ok(rect.top >= state.rects[i - 1].bottom, `${rect.id} never overlaps the previous row`)
    }
    assert.ok(64 + state.resize.payload.height >= state.rects.at(-1).bottom, 'host receives the entire wrapped error height')
    await page.evaluate(`document.getElementById('addr').dispatchEvent(new KeyboardEvent('keydown', {key:'Escape'})); events.Find({open:false}); events.Downloads({downloads:[]}); events.Banner(null); events.Error('');`)
  }
  await page.command('Emulation.setDeviceMetricsOverride', { width: 600, height: 230, deviceScaleFactor: 1, mobile: false })
  const selection = await page.evaluate(`(() => {
    events.Tabs({tabs:[], history:Array.from({length:8}, (_,i) => ({url:'https://example.com/' + i, title:'Example ' + i}))});
    const addr = document.getElementById('addr');
    addr.value = 'example'; addr.dispatchEvent(new Event('input'));
    for (let i=0;i<8;i++) addr.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowDown'}));
    const r = document.querySelector('#suggest .active').getBoundingClientRect();
    return {top:r.top, bottom:r.bottom, height:innerHeight};
  })()`)
  assert.ok(selection.top >= 64 && selection.bottom <= selection.height, 'keyboard-selected history row stays visible in a short window')
})

visualTest('settings panel visual matrix renders every supported locale without horizontal overflow', async t => {
  const react = await reactBundle()
  const panel = settingsPanelBundle()
  let savedDelivery
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    const json = value => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(value))
    }
    if (url.pathname === '/') {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>visual</title><body><script>window.__settingsPanelFactory=null;window.__ModuleLoader__={load(spec){window.__settingsPanelFactory=spec.factory}}</script><script src="/react.js"></script><script src="/panel.js"></script><script src="/boot.js"></script>')
      return
    }
    if (url.pathname === '/react.js') { response.writeHead(200, { 'content-type': 'text/javascript' }); response.end(react); return }
    if (url.pathname === '/panel.js') { response.writeHead(200, { 'content-type': 'text/javascript' }); response.end(panel); return }
    if (url.pathname === '/boot.js') { response.writeHead(200, { 'content-type': 'text/javascript' }); response.end(BOOT); return }
    if (url.pathname === SETTINGS_ROUTE) {
      if (request.method === 'PUT') {
        let body = ''
        request.on('data', chunk => { body += chunk })
        request.on('end', () => { savedDelivery = JSON.parse(body).delivery; json({ ok: true, settings: DEFAULT_SETTINGS }) })
        return
      }
      return json({ ok: true, settings: DEFAULT_SETTINGS, path: '/tmp/settings.json' })
    }
    if (url.pathname === RUNTIME_STATUS_ROUTE) return json({ ok: true, runtime: { channel: 'sidebar', carrier: 'sidebar', readiness: 'ready', electron: { state: 'ready' }, bridge: { present: true, state: 'installed', running: true }, canProvision: false } })
    if (url.pathname === COMPAT_REPORT_ROUTE) return json({ ok: true, report: { generatedAt: '2026-01-01T00:00:00.000Z', decisions: [] } })
    if (url.pathname === CREDENTIALS_ROUTE) {
      if (request.method === 'POST') {
        let body = ''
        request.on('data', chunk => { body += chunk })
        request.on('end', () => json(JSON.parse(body).action === 'generate-password'
          ? { ok: true, password: 'Generated-Fixture-42!' }
          : { ok: true, audit: { entries: [{ id: 'one', flags: { weak: true } }] } }))
        return
      }
      return json({ ok: true, credentials: [
        { id: 'one', origin: 'https://github.com', username: 'alex', hasTotp: true },
        { id: 'trash', origin: 'https://linear.app', username: 'deleted-user', deletedAt: '2026-12-01T00:00:00Z' },
      ], protection: { mode: 'unavailable', available: false } })
    }
    if (url.pathname === COOKIE_STATUS_ROUTE) return json({ ok: true, origin: 'https://example.com', url: 'https://example.com/', status: { stored: 0, sendable: 0, matching: 0, expired: 0, secureBlocked: 0, pathBlocked: 0, sameSiteStrict: 0, sameSiteLax: 0 }, assessment: { state: 'no-local-cookies', confidence: 'metadata-only', limitation: 'server-session-validity-not-provable' } })
    if (url.pathname === REFERENCE_LIST_ROUTE) return json({ ok: true, references: [] })
    json({ ok: true })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const page = await chromiumPage(t)
  const origin = `http://127.0.0.1:${server.address().port}`
  for (const locale of ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt']) {
    await page.navigate(`${origin}/?locale=${locale}`)
    assert.equal(await page.evaluate(`window.visualMount(${JSON.stringify(locale)})`), true, `${locale} mounts`)
    for (const width of [1280, 760, 390]) {
      await page.command('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false })
      await page.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      const measured = await page.evaluate('window.visualMeasure()')
      assert.ok(measured.scrollWidth <= width + 1, `${locale}@${width} document overflow: ${JSON.stringify(measured)}`)
      assert.deepEqual(measured.offenders, [], `${locale}@${width} overflowing controls`)
      assert.ok(measured.text.length > 100, `${locale}@${width} rendered text`)
      assert.ok(measured.text.includes(localeMessages[locale]['browser.channel']), `${locale}@${width} uses its own navigation label`)
    }
  }
  await page.navigate(`${origin}/`)
  await page.evaluate(`window.visualMount('en')`)
  await page.command('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: false })
  assert.equal(await page.evaluate(`document.querySelectorAll('[role=tab]').length`), 4, '4-tab segmented bar renders')
  assert.equal(await page.evaluate(`document.querySelector('.dsh-bb-health')?.getAttribute('data-tone')`), 'ok', 'unified Health Banner collapses in healthy state')
  await page.evaluate(`document.querySelector('[data-tab="permissions"]').click()`)
  await page.evaluate('new Promise(resolve => requestAnimationFrame(resolve))')
  await page.evaluate(`document.querySelector('[data-preset="developer"]').click()`)
  await page.evaluate('new Promise(resolve => requestAnimationFrame(resolve))')
  assert.equal(await page.evaluate(`document.querySelector('.dsh-bb-inline-confirm') !== null`), true, 'preset switch uses inline confirmation bar')
  assert.equal(await page.evaluate(`[...document.querySelectorAll('input[type=text]')].every(input => input.classList.contains('dsh-bb-input'))`), true, 'all text inputs in Permissions use dsh-bb-input')
  await page.evaluate(`document.querySelector('[data-tab="passwords"]').click()`)
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (await page.evaluate(`document.querySelector('.dsh-bb-vault-card') !== null`)) break
    await page.evaluate('new Promise(resolve => setTimeout(resolve, 20))')
  }
  const vault = await page.evaluate(`(() => {
    const pill = [...document.querySelectorAll('button[aria-pressed]')].find(b => b.textContent.startsWith('All'));
    const danger = document.querySelector('.dsh-bb-danger');
    return {weight: getComputedStyle(pill).fontWeight, background:getComputedStyle(pill).backgroundColor, danger:getComputedStyle(danger).color};
  })()`)
  assert.equal(vault.weight, '600')
  assert.notEqual(vault.background, 'rgba(0, 0, 0, 0)')
  await page.evaluate(`document.querySelector('button.dsh-bb-primary').click()`)
  await page.evaluate('new Promise(resolve => requestAnimationFrame(resolve))')
  await page.evaluate(`[...document.querySelectorAll('.dsh-bb-password-controls button')].find(b => !b.classList.contains('dsh-bb-password-eye')).click()`)
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (await page.evaluate(`document.querySelector('input[name=password]').value !== ''`)) break
    await page.evaluate('new Promise(resolve => setTimeout(resolve, 20))')
  }
  assert.equal(await page.evaluate(`document.querySelector('input[name=password]').value`), 'Generated-Fixture-42!')
  await page.evaluate(`document.querySelector('.dsh-bb-password-eye').click()`)
  await page.evaluate('new Promise(resolve => requestAnimationFrame(resolve))')
  assert.equal(await page.evaluate(`document.querySelector('input[name=password]').type`), 'text')
  assert.equal(await page.evaluate(`document.querySelector('input[name=password]').value`), 'Generated-Fixture-42!')
  await page.evaluate(`document.querySelector('.dsh-bb-password-eye').click()`)
  await page.evaluate('new Promise(resolve => requestAnimationFrame(resolve))')
  assert.equal(await page.evaluate(`document.querySelector('input[name=password]').type`), 'password')
  await page.evaluate(`[...document.querySelectorAll('button[aria-pressed]')].find(b => b.textContent.startsWith('Deleted')).click()`)
  await page.evaluate('new Promise(resolve => requestAnimationFrame(resolve))')
  assert.equal(await page.evaluate(`document.querySelector('.dsh-bb-vault-card').textContent.includes('Restore') && document.querySelector('.dsh-bb-danger').textContent === 'Purge'`), true)
  await page.evaluate(`document.querySelector('[data-tab="advanced"]').click()`)
  await page.evaluate('new Promise(resolve => requestAnimationFrame(resolve))')
  assert.equal(await page.evaluate(`document.querySelectorAll('select').length`), 0)
  assert.equal(await page.evaluate(`document.querySelector('input[type=url]')?.classList.contains('dsh-bb-input')`), true, 'telemetry uploadEndpoint uses dsh-bb-input')
  assert.equal(await page.evaluate(`document.querySelector('.dsh-bb-path-code')?.textContent`), '/tmp/settings.json', 'config path renders in monospace copy box')
  await page.evaluate(`document.querySelector('.dsh-bb-delivery-failure button').click()`)
  await page.evaluate('new Promise(resolve => requestAnimationFrame(resolve))')
  assert.equal(await page.evaluate(`document.querySelector('.dsh-bb-delivery-failure [role=listbox]') !== null`), true)
  for (const theme of ['light', 'dark']) {
    const colors = await page.evaluate(`(() => {
      document.documentElement.style.colorScheme = ${JSON.stringify(theme)};
      const list = document.querySelector('.dsh-bb-delivery-failure [role=listbox]');
      return {background:getComputedStyle(list).backgroundColor, options:[...list.querySelectorAll('[role=option]')].map(o => ({text:getComputedStyle(o).color, background:getComputedStyle(o).backgroundColor}))};
    })()`)
    assert.equal(colors.background, theme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(38, 41, 47)', `${theme} popup uses its own theme surface without host tokens`)
    const rgb = color => color.match(/[\d.]+/g).map(Number)
    const luminance = channels => channels.slice(0, 3).map(value => value / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0)
    for (const option of colors.options) {
      const surface = rgb(colors.background)
      const fill = rgb(option.background)
      const alpha = fill[3] ?? 1
      const background = fill.slice(0, 3).map((value, index) => value * alpha + surface[index] * (1 - alpha))
      const levels = [luminance(rgb(option.text)), luminance(background)].sort((a, b) => a - b)
      assert.ok((levels[1] + 0.05) / (levels[0] + 0.05) >= 4.5, `${theme} normal and active options meet WCAG AA text contrast: ${JSON.stringify(option)}`)
    }
  }
  await page.evaluate(`document.querySelectorAll('.dsh-bb-delivery-failure [role=option]')[1].click()`)
  await page.evaluate('new Promise(resolve => requestAnimationFrame(resolve))')
  assert.equal(await page.evaluate(`document.querySelector('input[name=onFail]').value`), 'stop')
  await page.evaluate(`document.querySelector('input[name=onFail]').closest('form').requestSubmit()`)
  for (let attempt = 0; attempt < 20 && savedDelivery === undefined; attempt += 1) await page.evaluate('new Promise(resolve => setTimeout(resolve, 20))')
  assert.equal(savedDelivery?.onFail, 'stop', 'custom Dropdown preserves the form submission value')
  // The server seeing the PUT body and the panel applying the response are separate moments:
  // wait for the client-side save to land instead of asserting on the network timing.
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await page.evaluate(`document.querySelector('.dsh-bb-toast')?.getAttribute('data-state')`) === 'saved') break
    await page.evaluate('new Promise(resolve => setTimeout(resolve, 20))')
  }
  assert.equal(await page.evaluate(`document.querySelector('.dsh-bb-toast')?.getAttribute('data-state')`), 'saved', 'floating save toast appears after saving')
})

visualTest('settings panel: extension installer, tab keyboard navigation, policy-gate health, clipboard copy', async t => {
  const react = await reactBundle()
  const panel = settingsPanelBundle()
  let compatDecisions = []
  let compatHostKind = 'official-supported'
  let browserChannel = 'chrome'
  let systemProfile = 'user'
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    const json = value => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(value))
    }
    if (url.pathname === '/') {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<!doctype html><meta charset="utf-8"><title>visual</title><body><script>window.__settingsPanelFactory=null;window.__ModuleLoader__={load(spec){window.__settingsPanelFactory=spec.factory}}</script><script src="/react.js"></script><script src="/panel.js"></script><script src="/boot.js"></script>')
      return
    }
    if (url.pathname === '/react.js') { response.writeHead(200, { 'content-type': 'text/javascript' }); response.end(react); return }
    if (url.pathname === '/panel.js') { response.writeHead(200, { 'content-type': 'text/javascript' }); response.end(panel); return }
    if (url.pathname === '/boot.js') { response.writeHead(200, { 'content-type': 'text/javascript' }); response.end(BOOT); return }
    if (url.pathname === SETTINGS_ROUTE) return json({ ok: true, settings: { ...DEFAULT_SETTINGS, browser: { ...DEFAULT_SETTINGS.browser, channel: browserChannel, systemProfile } }, path: '/tmp/settings.json' })
    if (url.pathname === RUNTIME_STATUS_ROUTE) return json({ ok: true, runtime: { channel: browserChannel, carrier: browserChannel, readiness: 'ready', electron: { state: 'ready' }, bridge: { present: true, state: 'installed', running: true }, canProvision: false, extension: { browser: browserChannel, profile: systemProfile, connectionId: 'c1', state: 'connected' } } })
    if (url.pathname === COMPAT_REPORT_ROUTE) return json({ ok: true, report: { generatedAt: '2026-01-01T00:00:00.000Z', host: { kind: compatHostKind }, decisions: compatDecisions } })
    if (url.pathname === CREDENTIALS_ROUTE) return json({ ok: true, credentials: [], protection: { mode: 'unavailable', available: false } })
    if (url.pathname === COOKIE_STATUS_ROUTE) return json({ ok: true, status: {}, assessment: {} })
    if (url.pathname === REFERENCE_LIST_ROUTE) return json({ ok: true, references: [] })
    json({ ok: true })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const page = await chromiumPage(t)
  const origin = `http://127.0.0.1:${server.address().port}`
  const settle = async (frames = 3) => {
    for (let i = 0; i < frames; i += 1) await page.evaluate('new Promise(resolve => requestAnimationFrame(resolve))')
    await page.evaluate('new Promise(resolve => setTimeout(resolve, 60))')
  }

  // Deliberate default policy gates (including browser.passwordFill's generic policy-gate-off)
  // and unproven carrier capabilities stay in the detailed report but never count as health issues,
  // so the banner stays collapsed and healthy on a default install.
  compatDecisions = [
    { feature: 'browser.execute', status: 'unavailable', reasonCode: 'execute-gate-off', messageKey: 'compat.error.executeDisabled', evidence: [] },
    { feature: 'browser.passwordFill', status: 'unavailable', reasonCode: 'policy-gate-off', messageKey: 'compat.error.policyGate', evidence: [] },
    { feature: 'panel.open', status: 'unknown', reasonCode: 'carrier-capability-unknown', messageKey: 'compat.status.unknown', evidence: [] },
  ]
  await page.navigate(`${origin}/`)
  await page.evaluate(`window.dshDesktop = { platform: 'linux' }; window.visualMount('en')`)
  await settle(8)
  assert.equal(await page.evaluate(`document.querySelector('.dsh-bb-health')?.getAttribute('data-tone')`), 'ok', 'policy-gated denials do not degrade the health tone')
  assert.equal(await page.evaluate(`document.querySelector('.dsh-bb-health-body') === null`), true, 'banner does not auto-expand for deliberate policy gates')

  // The extension install flow is reachable again for a personal desktop browser profile.
  await page.evaluate(`document.querySelector('.dsh-bb-health-toggle').click()`)
  await settle()
  assert.equal(await page.evaluate(`[...document.querySelectorAll('.dsh-bb-health-body button')].some(b => b.textContent.includes('Install extension') || b.textContent.includes('extension'))`), true, 'install extension control renders inside expanded health details')
  for (const feature of ['browser.execute', 'browser.passwordFill', 'panel.open']) {
    assert.equal(await page.evaluate(`[...document.querySelectorAll('.dsh-bb-health-body')].some(el => el.textContent.includes(${JSON.stringify(feature)}))`), true, `${feature} still renders in the detailed compatibility report`)
  }

  // DSH Web's expected iframe sidebar has no native desktop sidebar surface. Those rows stay in
  // Compatibility details, but they are structurally inapplicable rather than health failures.
  browserChannel = 'sidebar'
  systemProfile = 'plugin'
  compatHostKind = 'web'
  compatDecisions = ['sidebar.acquire', 'sidebar.nativeViews', 'sidebar.childTabs'].map(feature => ({
    feature,
    status: 'unavailable',
    reasonCode: 'native-sidebar-host-not-applicable',
    messageKey: 'compat.status.unavailable',
    evidence: [],
  }))
  await page.navigate(`${origin}/?sidebar`)
  await page.evaluate(`delete window.dshDesktop; window.visualMount('en')`)
  await settle(8)
  assert.equal(await page.evaluate(`document.querySelector('.dsh-bb-health')?.getAttribute('data-tone')`), 'ok', 'web sidebar install stays healthy with inapplicable native rows')
  assert.equal(await page.evaluate(`document.querySelector('.dsh-bb-health-body') === null`), true, 'banner does not auto-expand for inapplicable native rows')
  await page.evaluate(`document.querySelector('.dsh-bb-health-toggle').click()`)
  await settle()
  assert.equal(await page.evaluate(`[...document.querySelectorAll('.dsh-bb-health-body button')].some(b => b.textContent.includes('Install extension') || b.textContent.includes('extension'))`), false, 'sidebar mode hides the install extension control')
  for (const feature of ['sidebar.acquire', 'sidebar.nativeViews', 'sidebar.childTabs']) {
    assert.equal(await page.evaluate(`[...document.querySelectorAll('.dsh-bb-health-body')].some(el => el.textContent.includes(${JSON.stringify(feature)}))`), true, `${feature} still renders in the detailed compatibility report`)
  }

  browserChannel = 'chrome'
  systemProfile = 'user'

  // Roving tabindex plus ArrowRight/ArrowLeft move both the active tab and focus, with wraparound.
  await page.evaluate(`document.querySelector('[data-tab="general"]').focus()`)
  assert.equal(await page.evaluate(`document.querySelector('[data-tab="general"]').tabIndex`), 0, 'active tab is tabbable')
  assert.equal(await page.evaluate(`document.querySelector('[data-tab="permissions"]').tabIndex`), -1, 'inactive tabs leave the tab order')
  const press = key => page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }))`)
  await press('ArrowRight')
  await settle()
  assert.equal(await page.evaluate(`document.activeElement?.getAttribute('data-tab')`), 'permissions', 'ArrowRight moves focus to the next tab')
  assert.equal(await page.evaluate(`document.querySelector('[data-panel="permissions"]').hidden`), false, 'ArrowRight activates the next tab panel')
  await press('ArrowRight')
  await press('ArrowRight')
  await settle()
  assert.equal(await page.evaluate(`document.activeElement?.getAttribute('data-tab')`), 'advanced', 'consecutive arrow presses walk the tab list')
  await press('ArrowRight')
  await settle()
  assert.equal(await page.evaluate(`document.activeElement?.getAttribute('data-tab')`), 'general', 'ArrowRight wraps around to the first tab')
  await press('ArrowLeft')
  await settle()
  assert.equal(await page.evaluate(`document.activeElement?.getAttribute('data-tab')`), 'advanced', 'ArrowLeft wraps around to the last tab')

  // Copying the config path only confirms after the clipboard write actually resolves.
  await page.evaluate(`document.querySelector('[data-tab="advanced"]').click()`)
  await settle()
  const copyButton = `([...document.querySelectorAll('.dsh-bb-path-box button')][0])`
  await page.evaluate(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new Error('denied')) } })`)
  await page.evaluate(`${copyButton}.click()`)
  await settle()
  assert.equal(await page.evaluate(`${copyButton}.textContent.trim()`), 'Copy', 'a rejected clipboard write never shows the Copied confirmation')
  await page.evaluate(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.resolve() } })`)
  await page.evaluate(`${copyButton}.click()`)
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (await page.evaluate(`${copyButton}.textContent.trim()`) === 'Copied') break
    await page.evaluate('new Promise(resolve => setTimeout(resolve, 20))')
  }
  assert.equal(await page.evaluate(`${copyButton}.textContent.trim()`), 'Copied', 'a resolved clipboard write shows the Copied confirmation')

  // A genuine desktop native-sidebar failure (not a policy gate or web-only absence) still counts.
  compatHostKind = 'official-supported'
  compatDecisions = [
    { feature: 'browser.execute', status: 'unavailable', reasonCode: 'execute-gate-off', messageKey: 'compat.error.executeDisabled', evidence: [] },
    { feature: 'sidebar.nativeViews', status: 'unavailable', reasonCode: 'native-surface-unavailable', messageKey: 'compat.error.nativeSurfaceUnavailable', evidence: [] },
  ]
  await page.navigate(`${origin}/?again`)
  await page.evaluate(`window.dshDesktop = { platform: 'linux' }; window.visualMount('en')`)
  await settle(8)
  assert.notEqual(await page.evaluate(`document.querySelector('.dsh-bb-health')?.getAttribute('data-tone')`), 'ok', 'non-policy unavailability still degrades the health tone')
})
