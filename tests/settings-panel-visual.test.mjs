import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromiumPage } from './fixtures/chromium-page.mjs'
import { settingsPanelBundle } from './helpers/client-build.mjs'
import { SETTINGS_ROUTE, CREDENTIALS_ROUTE, COOKIE_STATUS_ROUTE, REFERENCE_LIST_ROUTE, RUNTIME_STATUS_ROUTE, COMPAT_REPORT_ROUTE } from '../assets/browser-policy.mjs'

const chrome = process.env.DSH_TEST_CHROME
const visualTest = chrome === undefined ? test.skip : test

const { DEFAULT_SETTINGS } = await import('../lib/browser-electron/settings-store.js')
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

visualTest('settings panel visual matrix renders every supported locale without horizontal overflow', async t => {
  const react = await reactBundle()
  const panel = settingsPanelBundle()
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
    if (url.pathname === SETTINGS_ROUTE) return json({ ok: true, settings: DEFAULT_SETTINGS, path: '/tmp/settings.json' })
    if (url.pathname === RUNTIME_STATUS_ROUTE) return json({ ok: true, runtime: { channel: 'sidebar', carrier: 'sidebar', readiness: 'ready', electron: { state: 'ready' }, bridge: { present: true, state: 'installed', running: true }, canProvision: false } })
    if (url.pathname === COMPAT_REPORT_ROUTE) return json({ ok: true, report: { generatedAt: '2026-01-01T00:00:00.000Z', decisions: [] } })
    if (url.pathname === CREDENTIALS_ROUTE) return json({ ok: true, credentials: [], protection: { mode: 'unavailable', available: false } })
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
})
