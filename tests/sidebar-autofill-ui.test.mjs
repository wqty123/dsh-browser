import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { autofillInpageScript } from '../src/browser/autofill-inpage-script.ts'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')

test('sidebar BrowserBody removes native select and emoji/text icons and mounts findBar inside content', () => {
  const body = read('../src/client/view/BrowserBody.tsx')
  assert.equal(body.includes('<select'), false, 'no native select in sidebar toolbar')
  assert.equal(body.includes('🔑'), false, 'no color key emoji in sidebar toolbar')
  assert.equal(body.includes('>⋯<'), false, 'no text ellipsis in overflow button')
  assert.ok(body.includes('<KeyIcon />'), 'uses monochrome SVG KeyIcon')
  assert.ok(body.includes('<StopIcon />'), 'uses monochrome SVG StopIcon')
  assert.ok(body.includes('<MoreIcon />'), 'uses monochrome SVG MoreIcon')
  assert.match(body, /aria-haspopup=\{multi \? 'menu' : undefined\}/, 'multi-account button exposes menu semantics')
  const contentSection = body.split('className={css.content}')[1] ?? ''
  assert.ok(contentSection.includes('className={css.findBar}'), 'findBar renders inside .content as floating overlay')
})

test('sidebar Browser.module.css clamps menus, wraps popupBanner, and floats findBar without shifting viewport', () => {
  const css = read('../src/client/view/Browser.module.css')
  assert.match(css, /\.overflowMenu,\s*\.accountMenu[\s\S]*width:\s*min\(220px,\s*calc\(100% - 16px\)\)/)
  assert.match(css, /\.popupBanner\s*\{[\s\S]*flex-wrap:\s*wrap/)
  assert.match(css, /\.loadProgress\s*\{[\s\S]*top:\s*0;/)
  assert.match(css, /\.findBar\s*\{[\s\S]*position:\s*absolute;[\s\S]*z-index:\s*25;[\s\S]*top:\s*8px;[\s\S]*right:\s*8px;/)
})

test('in-page autofill script compiles cleanly and implements flip, width clamping, scroll cap, and SVG remove icon', () => {
  const source = autofillInpageScript({ transport: 'binding', token: 'verify-token', capture: 'none' })
  assert.doesNotThrow(() => new Function(source), 'embedded in-page script parses as valid JavaScript')
  assert.ok(source.includes('parts.listNode.getBoundingClientRect()'), 'measures rendered dropdown box before positioning')
  assert.ok(source.includes('rect.top - boxRect.height - gap'), 'flips upward when bottom space is insufficient')
  assert.ok(source.includes('window.innerWidth - boxWidth - margin'), 'clamps left coordinate against real rendered width')
  assert.ok(source.includes('max-height:280px;overflow-x:hidden;overflow-y:auto;overscroll-behavior:contain'), 'caps dropdown height with contained scroll')
  assert.ok(source.includes('createElementNS(ns, \'svg\')'), 'renders monochrome SVG icon for profile remove action')
  assert.equal(source.includes("remove.textContent = '×'"), false, 'no plain text cross character in remove button')
})
