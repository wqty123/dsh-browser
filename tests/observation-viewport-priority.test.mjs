import test from 'node:test'
import assert from 'node:assert/strict'
import { OBSERVATION_PRIORITY_SOURCE } from '../lib/browser/observation-priority.js'
import { formatA11y, formatSnapshot, omissionSummary } from '../lib/tool-browser/observation-format.js'

const page = new Function(`${OBSERVATION_PRIORITY_SOURCE}; return { select: __dshObsSelect, viewport: __dshObsViewport, omitted: __dshObsOmitted, climb: __dshObsClimb }`)()

function candidate(scanIndex, { inView = false, near = false, chrome = false, landmark = 'other', position = 'below fold' } = {}) {
  return { scanIndex, inView, near, chrome, landmark, position }
}

test('in-viewport main content is selected ahead of off-screen nav chrome in DOM order', () => {
  const chromeRows = Array.from({ length: 60 }, (_, i) => candidate(i, { chrome: true, landmark: 'nav', position: 'above fold' }))
  const viewportRows = Array.from({ length: 20 }, (_, i) => candidate(60 + i, { inView: true, near: true, landmark: 'main', position: 'in viewport' }))
  const { selected } = page.select([...chromeRows, ...viewportRows], 40, false)
  assert.equal(selected.filter(c => c.inView && !c.chrome).length, 20, 'every in-viewport main control fits')
  assert.ok(selected.every(c => c.scanIndex >= 60) === false, 'the rest of the budget backfills off-screen rows')
  assert.deepEqual(selected.map(c => c.scanIndex), [...selected.map(c => c.scanIndex)].sort((a, b) => a - b), 'selection is re-sorted into scan order for ref assignment')
})

test('in-viewport chrome never exceeds a quarter of the budget while main content exists', () => {
  const mainRows = Array.from({ length: 40 }, (_, i) => candidate(i, { inView: true, near: true, landmark: 'main', position: 'in viewport' }))
  const chromeRows = Array.from({ length: 30 }, (_, i) => candidate(40 + i, { inView: true, near: true, chrome: true, landmark: 'header', position: 'in viewport' }))
  const { selected } = page.select([...chromeRows, ...mainRows], 40, false)
  const chromeCount = selected.filter(c => c.chrome).length
  assert.ok(chromeCount <= Math.max(10, Math.floor(40 * 0.25)), `chrome capped at 10, got ${chromeCount}`)
  assert.equal(selected.filter(c => !c.chrome).length, 40 - chromeCount === 40 ? 40 : selected.filter(c => !c.chrome).length)
  assert.ok(selected.filter(c => !c.chrome).length >= 30, 'main content fills the rest of the budget')
})

test('unused chrome slots backfill when other buckets are exhausted', () => {
  const mainRows = Array.from({ length: 5 }, (_, i) => candidate(i, { inView: true, near: true, landmark: 'main', position: 'in viewport' }))
  const chromeRows = Array.from({ length: 30 }, (_, i) => candidate(5 + i, { inView: true, near: true, chrome: true, landmark: 'nav', position: 'in viewport' }))
  const { selected } = page.select([...chromeRows, ...mainRows], 40, false)
  assert.equal(selected.length, 35, 'everything fits once chrome backfills the leftover budget')
  assert.ok(selected.filter(c => c.chrome).length > 10, 'chrome backfills past the quarter cap when nothing else remains')
})

test('viewportOnly restricts selection to elements intersecting the viewport', () => {
  const rows = [
    ...Array.from({ length: 10 }, (_, i) => candidate(i, { landmark: 'main', position: 'below fold' })),
    ...Array.from({ length: 8 }, (_, i) => candidate(10 + i, { inView: true, near: true, landmark: 'main', position: 'in viewport' })),
  ]
  const { selected, omitted, eligibleCount } = page.select(rows, 40, true)
  assert.equal(eligibleCount, 8)
  assert.equal(selected.length, 8)
  assert.ok(selected.every(c => c.inView))
  assert.equal(omitted.length, 0, 'filtered-out rows are narrowing, not truncation')
})

test('omission summary counts omitted controls by landmark region and fold position', () => {
  const omitted = [
    candidate(1, { landmark: 'nav', position: 'above fold' }),
    candidate(2, { landmark: 'nav', position: 'above fold' }),
    candidate(3, { landmark: 'main', position: 'below fold' }),
    candidate(4, { landmark: 'footer', position: 'below fold' }),
  ]
  const regions = page.omitted(omitted)
  assert.deepEqual(regions, [
    { region: 'nav', count: 2, position: 'above fold' },
    { region: 'main', count: 1, position: 'below fold' },
    { region: 'footer', count: 1, position: 'below fold' },
  ])
  assert.equal(omissionSummary(regions), 'omitted: nav 2 above fold, main 1 below fold, footer 1 below fold — scroll or pass selector to inspect')
})

test('landmark climb reads tag and role ancestry across shadow boundaries', () => {
  const host = { tagName: 'NAV', getAttribute: () => null, parentElement: null, ownerDocument: null }
  const shadowChild = {
    tagName: 'A',
    getAttribute: () => null,
    parentElement: null,
    ownerDocument: null,
    getRootNode() { return { nodeType: 11, host } },
  }
  assert.deepEqual(page.climb(shadowChild), { landmark: 'nav', chrome: true })
  const main = { tagName: 'MAIN', getAttribute: () => null, parentElement: null, ownerDocument: null }
  const insideMain = { tagName: 'BUTTON', getAttribute: () => null, parentElement: main, ownerDocument: null }
  assert.deepEqual(page.climb(insideMain), { landmark: 'main', chrome: false })
  const headerInMain = { tagName: 'HEADER', getAttribute: () => null, parentElement: main, ownerDocument: null }
  const insideHeaderInMain = { tagName: 'A', getAttribute: () => null, parentElement: headerInMain, ownerDocument: null }
  assert.equal(page.climb(insideHeaderInMain).chrome, false, 'chrome inside main is content, not chrome')
})

test('rendered snapshot hides positional selectors by default and prints them on opt-in', () => {
  const snapshot = {
    url: 'https://example.test/',
    elements: [{ ref: 1, kind: 'button', label: 'Save', x: 10, y: 10, selector: ':scope>body>div:nth-of-type(2)>button' }],
  }
  const hidden = formatSnapshot(snapshot)
  assert.ok(!hidden.includes(':scope>body'), 'default rendering omits the selector chain')
  const shown = formatSnapshot(snapshot, { selectors: true })
  assert.ok(shown.includes('{:scope>body>div:nth-of-type(2)>button}'), 'selectors: true restores the inline chain')
})

test('truncated snapshot and a11y render the landmark omission summary', () => {
  const omittedRegions = [
    { region: 'nav', count: 46, position: 'above fold' },
    { region: 'main', count: 218, position: 'below fold' },
  ]
  const snapshotText = formatSnapshot({ url: 'https://example.test/', elements: [], truncated: true, omittedRegions })
  assert.ok(snapshotText.includes('omitted: nav 46 above fold, main 218 below fold'), snapshotText)
  const a11yText = formatA11y({ url: 'https://example.test/', truncated: true, omittedRegions, nodes: [] })
  assert.ok(a11yText.includes('omitted: nav 46 above fold, main 218 below fold'), a11yText)
  const plain = formatSnapshot({ url: 'https://example.test/', elements: [], truncated: true })
  assert.ok(plain.includes('(snapshot truncated)'), 'the bare marker remains when no region evidence exists')
})

test('rendered a11y hides positional selectors by default and prints them on opt-in', () => {
  const value = {
    url: 'https://example.test/',
    nodes: [{ ref: 1, role: 'button', name: 'Save', states: ['enabled'], depth: 0, tag: 'button', x: 1, y: 1, selector: ':scope>body>button' }],
  }
  assert.ok(!formatA11y(value).includes(':scope>body'))
  assert.ok(formatA11y(value, { selectors: true }).includes('{:scope>body>button}'))
})

// End-to-end in real Chromium: the exact scripts the provider generates, captured through a
// recording host, run against a page whose DOM order front-loads header/nav chrome. After
// scrolling, the observation must surface the controls in the viewport — not the chrome
// that a raw DOM-order cutoff would spend the whole budget on.
const CHROME_SKIP = !process.env.DSH_TEST_CHROME && 'set DSH_TEST_CHROME to a Chromium executable'

async function captureOperationScript(operation) {
  const { ElectronBrowserProvider } = await import('../lib/browser-electron/provider.js')
  const { makeHost } = await import('./helpers/provider-host.mjs')
  const host = makeHost()
  const provider = new ElectronBrowserProvider(host)
  const sid = await provider.open()
  await provider.openUrl(sid, { url: 'https://fixture.test/' })
  const marker = operation === 'snapshot' ? 'const cap =' : 'const maxNodes'
  try { await provider.pageOperation(sid, { operation }) } catch { /* the stub answer is not the point; the captured script is */ }
  const script = host.events.evaluates.find(expression => expression.includes(marker))
  await provider.close(sid).catch(() => {})
  assert.ok(script, `the ${operation} script was evaluated`)
  return script
}


async function captureA11yScript() {
  const { ElectronBrowserProvider } = await import('../lib/browser-electron/provider.js')
  const { makeHost } = await import('./helpers/provider-host.mjs')
  const host = makeHost()
  const provider = new ElectronBrowserProvider(host)
  const sid = await provider.open()
  await provider.openUrl(sid, { url: 'https://fixture.test/' })
  // A 60-node budget matches the snapshot cap: with 170 controls on the fixture most
  // off-screen chrome is omitted, which is what the assertions below look at.
  try { await provider.pageOperation(sid, { operation: 'a11y', maxNodes: 60 }) } catch { /* capture only */ }
  const script = host.events.evaluates.find(expression => expression.includes('const maxNodes'))
  await provider.close(sid).catch(() => {})
  assert.ok(script, 'the a11y script was evaluated')
  return script
}

function fixtureHtml() {
  const nav = Array.from({ length: 80 }, (_, i) => `<a href="#n${i}">nav-link-${i}</a>`).join('')
  const visible = Array.from({ length: 10 }, (_, i) => `<button style="display:block;height:30px;width:200px">fold-button-${i}</button>`).join('')
  const below = Array.from({ length: 40 }, (_, i) => `<button style="display:block;height:30px;width:200px">below-button-${i}</button>`).join('')
  const footer = Array.from({ length: 20 }, (_, i) => `<a href="#f${i}">footer-link-${i}</a>`).join('')
  return `<header><nav>${nav}</nav></header><main><div style="height:2400px">spacer</div><div id="fold">${visible}</div><div style="height:3000px">${below}</div></main><footer>${footer}</footer>`
}

test('snapshot in real Chromium surfaces scrolled-to viewport controls ahead of off-screen nav chrome', { skip: CHROME_SKIP }, async t => {
  const script = await captureOperationScript('snapshot')
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const chrome = await chromiumPage(t)
  await chrome.evaluate(`document.body.innerHTML = ${JSON.stringify(fixtureHtml())}; true`)
  await chrome.evaluate('window.scrollTo(0, 2450); true')
  const result = await chrome.evaluate(script)
  assert.ok(result.elements.length > 0, 'elements were collected')
  const labels = result.elements.map(el => el.label)
  const foldCount = labels.filter(label => label.startsWith('fold-button')).length
  assert.equal(foldCount, 10, `all 10 in-viewport main buttons are listed (got ${foldCount})`)
  const navCount = labels.filter(label => label.startsWith('nav-link')).length
  const navOmitted = (result.omittedRegions ?? []).find(entry => entry.region === 'nav')?.count ?? 0
  assert.ok(navCount + navOmitted === 80, `every nav link is either listed or accounted for in the omission summary (got ${navCount} + ${navOmitted})`)
  assert.ok(navOmitted > 40, `off-screen nav chrome is mostly omitted, not budget-consuming (omitted ${navOmitted} of 80)`)
  assert.equal(result.truncated, true, 'the page exceeds the budget')
  assert.ok(Array.isArray(result.omittedRegions) && result.omittedRegions.some(entry => entry.region === 'nav' && entry.count > 0), `omission summary names nav (got ${JSON.stringify(result.omittedRegions)})`)
})

test('snapshot viewportOnly in real Chromium returns only elements intersecting the viewport', { skip: CHROME_SKIP }, async t => {
  const { ElectronBrowserProvider } = await import('../lib/browser-electron/provider.js')
  const { makeHost } = await import('./helpers/provider-host.mjs')
  const host = makeHost()
  const provider = new ElectronBrowserProvider(host)
  const sid = await provider.open()
  await provider.openUrl(sid, { url: 'https://fixture.test/' })
  try { await provider.pageOperation(sid, { operation: 'snapshot', viewportOnly: true }) } catch { /* capture only */ }
  const script = host.events.evaluates.find(expression => expression.includes('const cap ='))
  await provider.close(sid).catch(() => {})
  assert.ok(script.includes('const viewportOnly = true'), 'the flag reaches the page script')
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const chrome = await chromiumPage(t)
  await chrome.evaluate(`document.body.innerHTML = ${JSON.stringify(fixtureHtml())}; true`)
  await chrome.evaluate('window.scrollTo(0, 2450); true')
  const result = await chrome.evaluate(script)
  const labels = result.elements.map(el => el.label)
  assert.ok(labels.length > 0 && labels.every(label => label.startsWith('fold-button') || label.startsWith('below-button')), `only viewport rows are returned (got ${labels.slice(0, 5).join(',')})`)
  assert.ok(labels.some(label => label.startsWith('fold-button')), 'the scrolled-to controls are present')
  assert.equal(result.truncated, false, 'viewport narrowing is not truncation')
})

test('snapshot viewportOnly in real Chromium respects containing-block and per-axis clipping', { skip: CHROME_SKIP }, async t => {
  const { ElectronBrowserProvider } = await import('../lib/browser-electron/provider.js')
  const { makeHost } = await import('./helpers/provider-host.mjs')
  const host = makeHost()
  const provider = new ElectronBrowserProvider(host)
  const sid = await provider.open()
  await provider.openUrl(sid, { url: 'https://fixture.test/' })
  try { await provider.pageOperation(sid, { operation: 'snapshot', viewportOnly: true }) } catch { /* capture only */ }
  const script = host.events.evaluates.find(expression => expression.includes('const cap ='))
  await provider.close(sid).catch(() => {})
  // Every case verified against Chromium hit-testing: fixed controls escape plain
  // overflow ancestors, in-flow controls are clipped per axis, absolute controls are
  // clipped only along their containing-block chain (a static wrapper with transform,
  // or will-change promising it, anchors them; transform-origin or inline boxes do not),
  // and scroll containers above the containing block still clip.
  const html = `
    <fieldset style="position:relative;overflow:hidden;display:inline;width:50px;height:20px;border:0;padding:0;margin:0">
      <button style="position:absolute;top:70px;left:5px;width:100px;height:20px;padding:0">fieldset clipped</button>
    </fieldset>
    <span style="position:relative;overflow:hidden;display:inline;width:50px;height:20px">
      <button style="position:absolute;top:400px;left:480px;width:100px;height:20px;padding:0">inline overflow escape</button>
    </span>
    <div style="overflow:hidden;height:30px;width:200px">
      <button style="position:fixed;top:120px;left:10px;width:150px;height:30px;padding:0">fixed overlay</button>
    </div>
    <div style="overflow-x:clip;overflow-y:visible;height:40px;width:120px">
      <button style="display:block;margin-top:50px;height:20px;width:80px;padding:0">axis escape</button>
    </div>
    <div style="overflow:hidden;height:40px;width:120px">
      <button style="display:block;margin-top:60px;height:20px;width:80px;padding:0">clipped away</button>
    </div>
    <div style="position:relative;height:150px;width:200px">
      <div style="overflow:hidden;height:40px;width:100px">
        <button style="position:absolute;top:100px;left:5px;width:100px;height:20px;padding:0">abs escape</button>
      </div>
    </div>
    <div style="overflow:hidden;height:50px;width:200px">
      <div style="position:relative;height:150px">
        <button style="position:absolute;top:80px;left:205px;width:100px;height:20px;padding:0">outer clipped</button>
      </div>
    </div>
    <div style="will-change:transform;overflow:hidden;height:40px;width:200px">
      <button style="position:fixed;top:50px;left:205px;width:100px;height:20px;padding:0">willchange clipped</button>
    </div>
    <div style="overflow:hidden;height:30px;width:200px">
      <div style="position:fixed;top:340px;left:300px;width:150px;height:60px">
        <button style="width:100px;height:20px;padding:0">panel escape</button>
      </div>
    </div>
    <div style="transform:translateX(0);overflow:hidden;height:40px;width:150px">
      <button style="position:absolute;top:60px;left:205px;width:100px;height:20px;padding:0">transform clipped</button>
    </div>
    <div style="will-change:transform-origin;overflow:hidden;height:40px;width:150px">
      <button style="position:absolute;top:60px;left:5px;width:100px;height:20px;padding:0">origin escape</button>
    </div>
    <div style="overflow:hidden;height:40px;width:150px">
      <span style="transform:translateX(0)">
        <button style="position:absolute;top:360px;left:480px;width:100px;height:20px;padding:0">inline escape</button>
      </span>
    </div>
    <div style="overflow:hidden;height:40px;width:150px">
      <span style="position:relative">
        <button style="position:absolute;top:60px;left:205px;width:100px;height:20px;padding:0">relspan clipped</button>
      </span>
    </div>
    <div style="backdrop-filter:blur(2px);overflow:hidden;height:40px;width:150px">
      <button style="position:fixed;top:60px;left:205px;width:100px;height:20px;padding:0">backdrop clipped</button>
    </div>
`
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const chrome = await chromiumPage(t)
  await chrome.command('Emulation.setDeviceMetricsOverride', { width: 800, height: 700, deviceScaleFactor: 1, mobile: false })
  await chrome.evaluate(`document.body.innerHTML = ${JSON.stringify(html)}; true`)
  const result = await chrome.evaluate(script)
  const labels = result.elements.map(el => el.label)
  const expectVisible = ['fixed overlay', 'axis escape', 'abs escape', 'panel escape', 'origin escape', 'inline escape', 'inline overflow escape']
  const expectHidden = ['clipped away', 'outer clipped', 'willchange clipped', 'transform clipped', 'relspan clipped', 'backdrop clipped', 'fieldset clipped']
  for (const label of expectVisible) assert.ok(labels.includes(label), `${label} should be visible (got ${labels.join(',')})`)
  for (const label of expectHidden) assert.ok(!labels.includes(label), `${label} should be clipped away (got ${labels.join(',')})`)
  await chrome.evaluate('document.body.style.overflow = "hidden"; true')
  const rooted = await chrome.evaluate(script)
  const rootedLabels = rooted.elements.map(el => el.label)
  assert.ok(rootedLabels.includes('panel escape'), 'body overflow propagates to the viewport instead of clipping at the body box')
})

test('a11y in real Chromium prioritizes viewport nodes and computes selector chains for the selected only', { skip: CHROME_SKIP }, async t => {
  const script = await captureA11yScript()
  const { chromiumPage } = await import('./fixtures/chromium-page.mjs')
  const chrome = await chromiumPage(t)
  await chrome.evaluate(`document.body.innerHTML = ${JSON.stringify(fixtureHtml())}; true`)
  await chrome.evaluate('window.scrollTo(0, 2450); true')
  // The fixture holds exactly 150 interactive controls, the default budget: exactly-at-cap is
  // not truncation. Twenty more below-fold controls push the page past it.
  await chrome.evaluate(`document.querySelector('main').insertAdjacentHTML('beforeend', '<div style="height:900px">${Array.from({ length: 20 }, (_, i) => '<button style="display:block;height:30px;width:200px">tail-button-' + i + '</button>').join('')}</div>'); true`)
  const result = await chrome.evaluate(script)
  assert.ok(result.count > 0, 'nodes were collected')
  const names = result.nodes.map(node => node.name)
  assert.equal(names.filter(name => name.startsWith('fold-button')).length, 10, 'every in-viewport main control is listed')
  assert.ok(result.nodes.every(node => typeof node.selector === 'string' && node.selector !== ''), 'selector evidence is intact for actions')
  assert.equal(result.truncated, true)
  assert.ok(Array.isArray(result.omittedRegions) && result.omittedRegions.some(entry => entry.region === 'nav'), 'omission summary names nav')
})
