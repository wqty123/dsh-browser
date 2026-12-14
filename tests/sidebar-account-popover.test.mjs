import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromiumPage } from './fixtures/chromium-page.mjs'
import { CREDENTIALS_ROUTE } from '../assets/browser-policy.mjs'

test('sidebar account menu fits 340px/300px and supports keyboard selection and dismissal', {
  skip: !process.env.DSH_TEST_CHROME && 'set DSH_TEST_CHROME to a Chromium executable', timeout: 30000,
}, async t => {
  const require = createRequire(import.meta.url)
  const { rolldown } = await import(pathToFileURL(createRequire(require.resolve('tsdown')).resolve('rolldown')).href)
  const bundle = await rolldown({ input: fileURLToPath(new URL('./fixtures/browser-chrome-client.tsx', import.meta.url)), platform: 'browser',
    transform: { define: { 'process.env.NODE_ENV': '"production"' } },
    plugins: [{ name: 'browser-chrome-host-stubs', resolveId(id) {
      if (id === '@deepseek-ai/dsh-client-ui-primitives') return '\0primitives'
      if (id.endsWith('/StartPage.tsx')) return '\0start-page'
    }, async load(id) {
      if (id === '\0primitives') return `export const Button='button', Tooltip=({children})=>children;
        export const IconChevronLeftOutlineRegular=()=>null, IconChevronRightOutlineRegular=()=>null,
        IconLinkOutlineRegular=()=>null, IconRefreshOutlineRegular=()=>null, IconRightUpOutlineRegular=()=>null;
        export const SHIELD_OUTLINE_PATH='', ICON_REGULAR_STROKE=1;`
      if (id === '\0start-page') return `export const EngineSettingsDialog=()=>null, SearchEngineMenu=()=>null, ShortcutDialog=()=>null, StartPage=()=>null;`
      if (!id.endsWith('.css')) return
      const css = await readFile(id, 'utf8')
      const names = Object.fromEntries([...css.matchAll(/\.([a-zA-Z][\w-]*)/gu)].map(match => [match[1], match[1]]))
      return { code: `const style=document.createElement('style');style.textContent=${JSON.stringify(css)};document.head.append(style);export default ${JSON.stringify(names)}`, moduleType:'js' }
    } }],
  })
  const { output } = await bundle.generate({ format:'esm' }).finally(() => bundle.close())
  const javascript = output.find(chunk => chunk.type === 'chunk').code
  const used = []
  const server = createServer(async (req, res) => {
    const json = value => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)) }
    if (req.url === '/client.js') { res.setHeader('content-type', 'text/javascript'); res.end(javascript); return }
    if (req.url.startsWith(CREDENTIALS_ROUTE)) {
      if (req.method === 'GET') return json({ok:true,credentials:[{id:'one',username:'alice.long.account@example.test'},{id:'two',username:'bob@example.test'}]})
      let body = ''; for await (const chunk of req) body += chunk
      const data = JSON.parse(body)
      if (data.action === 'use') used.push(data.id)
      return json({ok:true,token:'test-gesture',credential:{username:'bob',password:'synthetic'}})
    }
    if (req.url !== '/') return json({ok:true})
    res.setHeader('content-type', 'text/html')
    res.end(`<!doctype html><style>body{margin:0;font:13px system-ui;--dsw-alias-label-primary:#202124;--dsw-alias-label-secondary:#626773;--dsw-alias-bg-base:#fff;--dsw-alias-bg-layer-1:#f7f8fa;--dsw-alias-border-l2:#ccc;--dsw-alias-interactive-bg-hover:#e7e8ec}#sidebar{position:absolute;right:0;top:0;width:340px;height:480px}</style><div id="sidebar"></div><script type="module" src="/client.js"></script>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections?.() })
  const page = await chromiumPage(t)
  await page.command('Runtime.enable')
  page.onEvent(event => { if (event.method === 'Runtime.exceptionThrown') console.error(event.params.exceptionDetails) })
  await page.navigate(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(`new Promise((resolve,reject)=>{let n=0;const timer=setInterval(()=>{if(document.querySelector('[aria-haspopup="menu"]')){clearInterval(timer);resolve(true)}else if(++n>100){clearInterval(timer);reject(Error('account button missing'))}},20)})`)
  const key = async key => {
    const windowsVirtualKeyCode = {Escape:27,ArrowDown:40,Enter:13}[key]
    await page.command('Input.dispatchKeyEvent', {type:'keyDown',key,code:key,windowsVirtualKeyCode,...key === 'Enter' ? {text:'\r'} : {}})
    await page.command('Input.dispatchKeyEvent', {type:'keyUp',key,code:key,windowsVirtualKeyCode})
  }
  const menuOpen = () => page.evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(!!document.querySelector('.accountMenu')))))")
  for (const width of [340, 300]) {
    await page.evaluate(`document.querySelector('#sidebar').style.width='${width}px';document.querySelector('[aria-haspopup="menu"]').click()`)
    assert.equal(await menuOpen(), true)
    const bounds = await page.evaluate("(()=>{const s=document.querySelector('#sidebar').getBoundingClientRect(),m=document.querySelector('.accountMenu').getBoundingClientRect();return {left:m.left-s.left,right:m.right-s.left,selects:document.querySelectorAll('select').length,icon:document.querySelector('[aria-haspopup=menu] svg').getBoundingClientRect().width}})()")
    assert.ok(bounds.left >= 0 && bounds.right <= width, JSON.stringify(bounds))
    assert.equal(bounds.selects, 0)
    assert.equal(bounds.icon, 14)
    await key('Escape')
    assert.equal(await menuOpen(), false)
    assert.equal(await page.evaluate("document.activeElement.getAttribute('aria-haspopup')"), 'menu')
  }
  await page.evaluate("document.querySelector('[aria-haspopup=menu]').click()")
  assert.equal(await menuOpen(), true)
  await key('ArrowDown'); await key('Enter')
  assert.equal(await menuOpen(), false)
  await page.evaluate("new Promise(r=>setTimeout(r,100))")
  assert.deepEqual(used, ['two'])
  await page.evaluate("document.querySelector('[aria-haspopup=menu]').click()")
  assert.equal(await menuOpen(), true)
  await page.evaluate("document.querySelector('input').focus()")
  assert.equal(await menuOpen(), false)
})
