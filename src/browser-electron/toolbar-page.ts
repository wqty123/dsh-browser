/**
 * Toolbar page assets for the self-hosted Electron browser. Kept out of the
 * window manager because the inline DOM script is large and independently
 * testable.
 * @module dsh-browser/browser-electron/toolbar-page
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const TOOLBAR_PRELOAD = `const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('bridge', {
  post: (action, payload) => ipcRenderer.send('toolbar-action', action, payload),
  onTabs: cb => ipcRenderer.on('tabs', (_e, payload) => cb(payload)),
  onDownloads: cb => ipcRenderer.on('downloads', (_e, payload) => cb(payload)),
  onError: cb => ipcRenderer.on('user-action-error', (_e, text) => cb(text)),
  onBanner: cb => ipcRenderer.on('credential-banner', (_e, payload) => cb(payload)),
  onFind: cb => ipcRenderer.on('find-state', (_e, state) => cb(state)),
  onSuggestions: cb => ipcRenderer.on('suggestions', (_e, state) => cb(state)),
  onDismissSuggestions: cb => ipcRenderer.on('dismiss-suggestions', cb),
})
ipcRenderer.on('focus-address', () => {
  const el = document.getElementById('addr')
  if (el) { el.focus(); el.select() }
})
ipcRenderer.on('focus-find', () => {
  const el = document.getElementById('findinput')
  if (el) { el.focus(); el.select() }
})
ipcRenderer.on('commit-address', (_e, url) => {
  const el = document.getElementById('addr')
  if (el) { el.value = url; el.blur() }
})
ipcRenderer.on('toolbar-viewport', (_e, height) => {
  document.documentElement.style.setProperty('--window-height', height + 'px')
})
`


export const TOOLBAR_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
:root { color-scheme: light dark; --bg: #f5f6f8; --surface: #fff; --tab-active: #fff; --text: #1f2328; --muted: #59636e; --border: rgba(31,35,40,.16); --accent: #2563eb; --hover: rgba(31,35,40,.07); --error: #b42318; --shadow: 0 4px 16px rgba(31,35,40,.16); }
@media (prefers-color-scheme: dark) {
  :root { --bg: #1e2024; --surface: #26292f; --tab-active: #343841; --text: #e8eaed; --muted: #a5aeb9; --border: rgba(255,255,255,.16); --accent: #59a8ff; --hover: rgba(255,255,255,.09); --error: #ffaaa3; --shadow: 0 4px 16px rgba(0,0,0,.3); }
}
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { height: 100%; overflow: hidden; font-family: system-ui, "Segoe UI", sans-serif; font-size: 12px; }
body { background: transparent; color: var(--text); position: relative; }
svg { width: 14px; height: 14px; flex: none; vertical-align: middle; }
button { font: inherit; }
button:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
#loadbar { position: absolute; left: 0; top: 0; width: 0; height: 2px; background: var(--accent); opacity: 0; z-index: 4; transition: opacity .15s; }
#loadbar.on { opacity: 1; width: 100%; animation: loadslide 1s linear infinite; }
@keyframes loadslide { from { transform: translateX(-100%) scaleX(.35); } to { transform: translateX(100%) scaleX(.35); } }
.nav { display: flex; align-items: center; gap: 4px; padding: 4px 6px; height: 32px; position: relative; background: var(--bg); border-bottom: 1px solid var(--border); }
button.tool { background: transparent; border: none; color: inherit; width: 28px; height: 24px; border-radius: 4px; cursor: pointer; font-size: 13px; line-height: 1; flex: 0 0 auto; }
button.tool:hover { background: var(--hover); }
.addrwrap { flex: 1; min-width: 0; position: relative; height: 24px; }
#addr { width: 100%; min-width: 0; height: 24px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: inherit; padding: 0 10px; font: inherit; outline: none; }
#overlays { position: absolute; top: 64px; left: 0; right: 0; padding: 8px; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; max-height: calc(var(--window-height, 800px) - 64px); overflow-y: auto; }
#overlays:not(:has(.open, .show)) { display: none; }
#overlays > div { flex: none; max-width: 100%; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); box-shadow: var(--shadow); }
body.header #overlays { display: none; }
body.overlay .strip, body.overlay .nav, body.overlay #loadbar { display: none; }
body.overlay #overlays { top: 0; }
body.overlay #overlays > div { width: calc(var(--card-width, 400) * 1px); }
body.overlay #suggest { align-self: flex-end; margin: 0; }
#suggest { --card-width: 680; }
#findbar { --card-width: 340; }
#suggest { display: none; align-self: stretch; margin: 0 64px 0 100px; overflow: auto; max-height: 176px; padding: 4px; }
#suggest.open { display: block; }
.srow { padding: 6px 9px; border-radius: 4px; cursor: pointer; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.srow .st, .srow .su { display: inline; }
.srow .su { margin-left: 7px; }
.srow.active, .srow:hover { background: var(--hover); }
.srow .st { font-size: 12px; }
.srow .su { color: var(--muted); font-size: 11px; overflow: hidden; text-overflow: ellipsis; }
#addr:focus { border-color: var(--accent); box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 20%, transparent); }
#newtab { font-size: 15px; }
.strip { display: flex; align-items: center; gap: 2px; padding: 4px 6px; height: 32px; overflow-x: auto; background: var(--bg); }
.strip::-webkit-scrollbar { height: 4px; }
.tab { display: flex; align-items: center; gap: 6px; max-width: 220px; min-width: 90px; height: 24px; padding: 0 4px 0 10px; border-radius: 6px; color: var(--muted); cursor: pointer; white-space: nowrap; flex: 0 0 auto; }
.tab:hover { background: var(--hover); }
.tab.active { background: var(--tab-active); color: var(--text); box-shadow: inset 0 0 0 1px var(--border); }
.tab .tt { overflow: hidden; text-overflow: ellipsis; flex: 1; }
.tab .x, .tab .audio { display: grid; place-items: center; width: 18px; height: 18px; border: 0; border-radius: 3px; color: inherit; background: transparent; cursor: pointer; flex: 0 0 auto; }
.tab .x:hover, .tab .audio:hover { background: var(--hover); }
#dls { display: none; width: 400px; padding: 7px 10px; font-size: 11px; }
#dls.open { display: flex; align-items: center; gap: 7px; }
#dls .dname { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#dls button, #banner button { flex: none; border: 1px solid var(--border); border-radius: 4px; background: transparent; color: inherit; padding: 3px 6px; font: inherit; cursor: pointer; }
#err { display: none; width: 400px; font-size: 12px; line-height: 1.5; color: var(--error); padding: 8px 10px; overflow-wrap: anywhere; }
#err.show { display: block; }
#banner { display: none; align-items: center; flex-wrap: wrap; gap: 6px; padding: 8px 10px; font-size: 12px; }
#banner.show { display: flex; }
#banner .text { flex: 1 1 200px; min-width: 0; overflow-wrap: anywhere; }
#banner button:hover, #dls button:hover { background: var(--hover); }
#findbar { display: none; align-items: center; gap: 4px; width: 340px; padding: 5px 6px; }
#findbar.open { display: flex; }
#findinput { flex: 1; min-width: 0; width: 170px; height: 24px; border: 1px solid var(--border); border-radius: 5px; background: transparent; color: inherit; padding: 0 7px; font: inherit; outline: none; }
#findinput:focus { border-color: var(--accent); }
#findcount { min-width: 38px; color: var(--muted); text-align: center; font-size: 11px; font-variant-numeric: tabular-nums; }
#findbar button { width: 22px; height: 22px; border: 0; border-radius: 4px; background: transparent; color: inherit; cursor: pointer; font-size: 12px; }
#findbar button:hover { background: var(--hover); }
.tab .favicon { width: 14px; height: 14px; flex: 0 0 auto; order: -1; border-radius: 2px; }
</style>
</head>
<body>
  <div id="loadbar"></div>
  <div class="strip" id="strip"></div>
  <div class="nav">
    <button class="tool" id="back" title="Back" aria-label="Back"></button>
    <button class="tool" id="fwd" title="Forward" aria-label="Forward"></button>
    <button class="tool" id="reload" title="Reload" aria-label="Reload"></button>
    <div class="addrwrap"><input id="addr" aria-label="Search or enter address" placeholder="Search or enter address" spellcheck="false"></div>
    <button class="tool" id="fillkey" title="Fill saved sign-in" aria-label="Fill saved sign-in"></button>
    <button class="tool" id="newtab" title="New tab" aria-label="New tab"></button>
  </div>
  <div id="overlays">
  <div id="suggest"></div>
  <div id="findbar">
    <input id="findinput" aria-label="Find in page" placeholder="Find in page" spellcheck="false">
    <span id="findcount">0/0</span>
    <button id="findprev" title="Previous match" aria-label="Previous match"></button>
    <button id="findnext" title="Next match" aria-label="Next match"></button>
    <button id="findclose" title="Close find" aria-label="Close find"></button>
  </div>
  <div id="banner"><span class="text" id="bannertext"></span><button id="bannerok"></button><button id="bannerno">Not now</button></div>
  <div id="dls" role="status"></div>
  <div id="err" role="alert"></div>
  </div>
<script>
// The body runs inside an IIFE on purpose. The preload above exposes
// window.bridge via contextBridge.exposeInMainWorld(), which installs a
// NON-CONFIGURABLE global property. A top-level const/let named bridge here
// would hit HasRestrictedGlobalProperty and throw a SyntaxError at PARSE time
// — an early error, so the whole script is discarded: nothing gets bound, the
// address bar and nav buttons go silently dead, and the user sees no error.
// Function scope sidesteps that check (the tb name below stops the collision
// from returning by habit) and keeps these bindings off the page global.
// Keep this block free of backticks — it lives inside a TS template literal.
(() => {
const tb = window.bridge
const headerMode = document.body?.classList.contains('header') === true
const overlayMode = document.body?.classList.contains('overlay') === true
const addr = document.getElementById('addr')
const strip = document.getElementById('strip')
const errBox = document.getElementById('err')
const suggest = document.getElementById('suggest')
const loadbar = document.getElementById('loadbar')
const dls = document.getElementById('dls')
const reloadBtn = document.getElementById('reload')
const findbar = document.getElementById('findbar')
const findinput = document.getElementById('findinput')
const findcount = document.getElementById('findcount')
function icon(name) {
  const paths = {
    back: '<path d="m14 6-6 6 6 6M8 12h12"/>',
    forward: '<path d="m10 6 6 6-6 6M4 12h12"/>',
    reload: '<path d="M20 7v5h-5M20 12a8 8 0 1 0-2 5M20 7l-3-3"/>',
    close: '<path d="m6 6 12 12M6 18 18 6"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    key: '<circle cx="8" cy="9" r="5"/><path d="m12 13 8 8m-5-5 3-3m0 6 3-3"/>',
    up: '<path d="m6 15 6-6 6 6"/>',
    down: '<path d="m6 9 6 6 6-6"/>',
    muted: '<path d="M11 5 6 9H3v6h3l5 4V5Zm5 4 6 6m-6 0 6-6"/>',
    audio: '<path d="M11 5 6 9H3v6h3l5 4V5Zm4 3a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14"/>',
  }
  return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths[name] + '</svg>'
}
for (const [id, name] of [['back', 'back'], ['fwd', 'forward'], ['reload', 'reload'], ['fillkey', 'key'], ['newtab', 'plus'], ['findprev', 'up'], ['findnext', 'down'], ['findclose', 'close']]) {
  document.getElementById(id).innerHTML = icon(name)
}
// Report the actual stack, including wrapped error/banner text and download expiry.
// Transparent WebContentsView + transparent body keep the page visible around the cards.
if (!headerMode && typeof ResizeObserver !== 'undefined') {
  const overlays = document.getElementById('overlays')
  let lastSize = ''
  const measure = () => {
    const visible = Array.from(overlays.children).filter(el => getComputedStyle(el).display !== 'none')
    const width = visible.length ? Math.max(...visible.map(el => Number(getComputedStyle(el).getPropertyValue('--card-width')) || 400)) + 16 : 0
    const height = visible.length ? Math.ceil(overlays.getBoundingClientRect().height) : 0
    const size = width + ':' + height
    if (size !== lastSize) { lastSize = size; post('overlay-resize', { width, height }) }
  }
  const observer = new ResizeObserver(measure)
  observer.observe(overlays)
  for (const card of overlays.children) observer.observe(card)
  // Hidden native views do not get animation/layout frames. DOM mutations still
  // run, so an incoming Find/suggestions update can size and reveal the view.
  new MutationObserver(measure).observe(overlays, { subtree: true, childList: true, attributes: true, characterData: true })
}
let showErrT = 0
let historyEntries = []
let suggestions = []
let suggestIndex = -1
let suggestOpen = false
let activeLoading = false
let activeViewId = ''
let downloadHideT = 0
function showErr(text) {
  errBox.textContent = String(text)
  if (!text) { errBox.classList.remove('show'); return }
  errBox.classList.add('show')
  clearTimeout(showErrT)
  showErrT = setTimeout(() => errBox.classList.remove('show'), 5000)
}
function post(action, payload) { tb.post(action, payload || {}) }
function selectAddress() {
  if (typeof addr.focus === 'function') addr.focus()
  if (typeof addr.select === 'function') addr.select()
}
function renderFindState(state) {
  const value = state || {}
  const query = String(value.query || '')
  if (findinput.value !== query) findinput.value = query
  const matches = Number(value.matches || 0)
  const active = Number(value.activeMatch || 0)
  findcount.textContent = matches > 0 ? String(active) + '/' + String(matches) : '0/0'
  if (value.open === true) findbar.classList.add('open')
  else findbar.classList.remove('open')
}
function closeFindBar() {
  renderFindState({ open: false, query: '', matches: 0, activeMatch: 0 })
  post('find-close')
}
function rankHistory(query) {
  const q = String(query || '').trim().toLowerCase()
  if (q === '') return []
  const seen = {}
  const rows = []
  for (const entry of historyEntries) {
    const url = String(entry && entry.url || '')
    if (url === '' || seen[url]) continue
    seen[url] = true
    const title = String(entry && entry.title || '')
    const ul = url.toLowerCase()
    const tl = title.toLowerCase()
    const bare = ul.replace(new RegExp('^https?://'), '')
    let host = bare
    try { host = new URL(url).hostname.toLowerCase() } catch (error) {}
    let score = 0
    if (ul.indexOf(q) === 0) score = 120
    else if (bare.indexOf(q) === 0) score = 110
    else if (host.indexOf(q) === 0) score = 100
    else if (tl.indexOf(q) === 0) score = 80
    else if (tl.indexOf(q) !== -1) score = 45
    else if (bare.indexOf(q) !== -1) score = 25
    if (score > 0) rows.push({ url: url, title: title, score: score })
  }
  rows.sort((a, b) => b.score - a.score)
  return rows.slice(0, 8)
}
function hideSuggestions() {
  suggestOpen = false
  suggestIndex = -1
  suggestions = []
  suggest.classList.remove('open')
  suggest.textContent = ''
  if (headerMode) post('suggestions', { rows: [], index: -1 })
  if (overlayMode) post('dismiss-suggestions')
}
function chooseSuggestion(row) {
  if (!row) return
  addr.value = row.url
  hideSuggestions()
  post('navigate', { url: row.url })
  addr.blur()
}
function renderSuggestions() {
  suggestions = rankHistory(addr.value)
  suggestIndex = -1
  renderSuggestionRows()
  if (headerMode) post('suggestions', { rows: suggestions, index: suggestIndex })
}
function renderSuggestionRows() {
  suggest.textContent = ''
  suggestOpen = suggestions.length > 0
  if (!suggestOpen) { suggest.classList.remove('open'); return }
  for (const row of suggestions) {
    const el = document.createElement('div')
    el.className = 'srow'
    const st = document.createElement('div')
    st.className = 'st'
    st.textContent = row.title !== '' ? row.title : row.url
    const su = document.createElement('div')
    su.className = 'su'
    su.textContent = row.url
    el.appendChild(st)
    el.appendChild(su)
    el.onmousedown = e => {
      if (e && typeof e.preventDefault === 'function') e.preventDefault()
      chooseSuggestion(row)
    }
    suggest.appendChild(el)
  }
  suggest.classList.add('open')
}
function markSuggestion() {
  for (let i = 0; i < suggest.children.length; i += 1) {
    suggest.children[i].className = 'srow' + (i === suggestIndex ? ' active' : '')
  }
  const selected = suggest.children[suggestIndex]
  if (selected) selected.scrollIntoView({ block: 'nearest' })
  if (headerMode) post('suggestions', { rows: suggestions, index: suggestIndex })
}
if (tb.onSuggestions) tb.onSuggestions(state => {
  if (!overlayMode) return
  suggestions = state.rows || []
  suggestIndex = Number(state.index ?? -1)
  renderSuggestionRows()
  markSuggestion()
})
if (tb.onDismissSuggestions) tb.onDismissSuggestions(() => { if (headerMode) hideSuggestions() })
document.getElementById('back').onclick = () => post('back')
document.getElementById('fwd').onclick = () => post('forward')
document.getElementById('reload').onclick = () => post(activeLoading ? 'stop' : 'reload', activeLoading && activeViewId !== '' ? { viewId: activeViewId } : {})
document.getElementById('findprev').onclick = () => post('find-step', { backward: true })
document.getElementById('findnext').onclick = () => post('find-step', {})
document.getElementById('findclose').onclick = closeFindBar
findinput.addEventListener('input', () => post('find-query', { query: findinput.value }))
findinput.addEventListener('keydown', e => {
  if (e.key === 'Enter') {
    if (typeof e.preventDefault === 'function') e.preventDefault()
    post('find-step', { backward: e.shiftKey === true })
  }
  if (e.key === 'Escape') {
    if (typeof e.preventDefault === 'function') e.preventDefault()
    closeFindBar()
  }
})
document.getElementById('newtab').onclick = () => {
  const v = addr.value.trim()
  post('new-tab', v !== '' ? { url: v } : {})
  addr.value = ''
  hideSuggestions()
}
addr.addEventListener('keydown', e => {
  if (e.isComposing || e.keyCode === 229) return
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (suggestions.length > 0) {
      if (e && typeof e.preventDefault === 'function') e.preventDefault()
      suggestIndex = e.key === 'ArrowDown'
        ? (suggestIndex + 1) % suggestions.length
        : (suggestIndex <= 0 ? suggestions.length - 1 : suggestIndex - 1)
      markSuggestion()
    }
    return
  }
  if (e.key === 'Escape') { hideSuggestions(); return }
  if (e.key === 'Enter') {
    if (suggestIndex >= 0 && suggestions[suggestIndex]) { chooseSuggestion(suggestions[suggestIndex]); return }
    const v = addr.value.trim()
    if (v !== '') { post('navigate', { url: v }); addr.blur(); hideSuggestions() }
  }
})
addr.addEventListener('input', renderSuggestions)
addr.addEventListener('focus', selectAddress)
addr.addEventListener('click', selectAddress)
addr.addEventListener('blur', () => setTimeout(hideSuggestions, 120))
if (typeof document.addEventListener === 'function') {
  document.addEventListener('keydown', e => {
    const key = String(e.key || '').toLowerCase()
    if ((e.ctrlKey || e.metaKey) && !e.altKey && key === 'l') {
      if (typeof e.preventDefault === 'function') e.preventDefault()
      selectAddress()
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && key === 'f') {
      if (typeof e.preventDefault === 'function') e.preventDefault()
      post('find-open')
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && key === 't') {
      if (typeof e.preventDefault === 'function') e.preventDefault()
      post('reopen-closed-tab')
    }
  })
}
tb.onTabs(payload => {
  const tabs = (payload && payload.tabs) || []
  historyEntries = (payload && payload.history) || []
  strip.textContent = ''
  for (const t of tabs) {
    const el = document.createElement('div')
    el.className = 'tab' + (t.active ? ' active' : '')
    const tt = document.createElement('span')
    tt.className = 'tt'
    tt.textContent = (t.title && t.title !== '') ? t.title : ((t.url && t.url !== '' && t.url !== 'about:blank') ? t.url : 'New tab')
    tt.title = t.url || ''
    el.appendChild(tt)
    if (t.audible || t.muted) {
      const audio = document.createElement('button')
      audio.type = 'button'
      audio.className = 'audio'
      audio.innerHTML = icon(t.muted ? 'muted' : 'audio')
      audio.title = t.muted ? 'Unmute tab' : 'Mute tab'
      audio.setAttribute('aria-label', audio.title)
      audio.onclick = e => { e.stopPropagation(); post('toggle-mute', { viewId: t.viewId }) }
      el.appendChild(audio)
    }
    const x = document.createElement('button')
    x.type = 'button'
    x.className = 'x'
    x.innerHTML = icon('close')
    x.title = 'Close tab'
    x.setAttribute('aria-label', 'Close tab')
    x.onclick = e => { e.stopPropagation(); post('close', { viewId: t.viewId }) }
    el.appendChild(x)
    if (t.favicon) {
      const favicon = document.createElement('img')
      favicon.className = 'favicon'
      favicon.src = t.favicon
      favicon.alt = ''
      el.appendChild(favicon)
    }
    el.onclick = () => post('activate', { viewId: t.viewId })
    el.onauxclick = e => {
      if (e && e.button === 1) {
        if (typeof e.preventDefault === 'function') e.preventDefault()
        post('close', { viewId: t.viewId })
      }
    }
    strip.appendChild(el)
  }
  const act = tabs.find(t => t.active)
  activeViewId = act && act.viewId ? String(act.viewId) : ''
  activeLoading = !!(act && act.loading)
  reloadBtn.innerHTML = icon(activeLoading ? 'close' : 'reload')
  reloadBtn.title = activeLoading ? 'Stop loading' : 'Reload'
  reloadBtn.setAttribute('aria-label', reloadBtn.title)
  if (activeLoading) loadbar.classList.add('on')
  else loadbar.classList.remove('on')
  if (act && document.activeElement !== addr) addr.value = act.url || ''
})
if (tb.onDownloads) tb.onDownloads(payload => {
  const rows = (payload && payload.downloads) || []
  const row = rows.find(d => d.state === 'progressing') || rows[0]
  dls.textContent = ''
  clearTimeout(downloadHideT)
  downloadHideT = 0
  if (!row) { dls.classList.remove('open'); return }
  const name = document.createElement('span')
  name.className = 'dname'
  name.textContent = row.filename || 'download'
  const state = document.createElement('span')
  const total = Number(row.total || 0)
  const received = Number(row.received || 0)
  state.textContent = row.state === 'completed'
    ? 'done'
    : row.state === 'progressing' && total > 0
      ? Math.floor(received * 100 / total) + '%'
      : row.state === 'progressing'
        ? Math.max(0, Math.floor(received / 1024)) + ' KB'
        : String(row.state || '')
  dls.appendChild(name)
  dls.appendChild(state)
  if (row.state === 'completed' && row.path) {
    const show = document.createElement('button')
    show.textContent = 'Show in folder'
    show.onclick = () => post('show-download', { path: row.path })
    dls.appendChild(show)
  }
  dls.classList.add('open')
  if (!rows.some(d => d.state === 'progressing')) {
    downloadHideT = setTimeout(() => dls.classList.remove('open'), row.state === 'completed' ? 8000 : 5000)
  }
})
document.getElementById('fillkey').onclick = () => post('credential-fill')
const bannerBox = document.getElementById('banner')
const bannerText = document.getElementById('bannertext')
const bannerOk = document.getElementById('bannerok')
let bannerId = ''
if (tb.onBanner) tb.onBanner(payload => {
  if (!payload || typeof payload.id !== 'string') {
    bannerId = ''
    bannerBox.classList.remove('show')
    return
  }
  bannerId = payload.id
  const origin = String(payload.origin || '')
  const username = String(payload.username || '')
  if (payload.kind === 'update') {
    bannerText.textContent = 'Update the saved password for ' + username + ' on ' + origin + '?'
    bannerOk.textContent = 'Update'
  } else if (payload.kind === 'otpauth') {
    bannerText.textContent = 'Attach two-factor codes to the saved login for ' + origin + '?'
    bannerOk.textContent = 'Attach 2FA'
  } else {
    bannerText.textContent = 'Save the password for ' + username + ' on ' + origin + '?'
    bannerOk.textContent = 'Save'
  }
  bannerBox.classList.add('show')
})
const closeBanner = () => { bannerBox.classList.remove('show') }
bannerOk.onclick = () => { if (bannerId !== '') post('credential-banner', { id: bannerId, choice: 'confirm' }); closeBanner() }
document.getElementById('bannerno').onclick = () => { if (bannerId !== '') post('credential-banner', { id: bannerId, choice: 'dismiss' }); closeBanner() }
tb.onError(text => showErr(text))
if (tb.onFind) tb.onFind(renderFindState)
})()
</script>
</body>
</html>
`

/** Temp dir for the toolbar files; written once per process. */
export const TOOLBAR_DIR = join(tmpdir(), `dsh-browser-toolbar-${process.pid}`)
let toolbarFilesReady = false

/** Write the toolbar's html + preload to disk once. */
export function ensureToolbarFiles(): void {
  if (toolbarFilesReady) return
  toolbarFilesReady = true
  mkdirSync(TOOLBAR_DIR, { recursive: true })
  writeFileSync(join(TOOLBAR_DIR, 'preload.js'), TOOLBAR_PRELOAD)
  writeFileSync(join(TOOLBAR_DIR, 'toolbar.html'), TOOLBAR_HTML.replace('<body>', '<body class="header">'))
  writeFileSync(join(TOOLBAR_DIR, 'overlay.html'), TOOLBAR_HTML.replace('<body>', '<body class="overlay">'))
}
