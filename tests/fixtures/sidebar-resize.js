import { IframePresentation } from '/src/client/view/IframePresentation.ts'

const sidebar = document.getElementById('sidebar')
const divider = document.getElementById('divider')
const viewport = document.getElementById('viewport')
let width = 320
let dragging = false
const moves = []
const ups = []

function layout() {
  sidebar.style.width = `${width}px`
  divider.style.right = `${width}px`
}

layout()
const presentation = new IframePresentation({ loaded() {}, observed() {}, failed() {}, remounted() {} })
presentation.mount('viewport')
presentation.show({ target: { kind: 'http', url: `${location.origin}/guest`, title: 'Guest' }, revision: 1, sandboxed: true })
const frame = viewport.querySelector('iframe')
window.frameLoaded = new Promise(resolve => frame.addEventListener('load', () => resolve(true), { once: true }))

divider.addEventListener('pointerdown', () => { dragging = true })
window.addEventListener('pointermove', event => {
  if (!dragging) return
  width = Math.min(560, Math.max(220, innerWidth - event.clientX))
  layout()
  moves.push(event.clientX)
})
window.addEventListener('pointerup', event => {
  if (!dragging) return
  dragging = false
  ups.push(event.clientX)
})

window.fixtureState = () => ({
  width,
  dragging,
  moves: [...moves],
  ups: [...ups],
  pointerEvents: frame.style.pointerEvents,
  computedPointerEvents: getComputedStyle(frame).pointerEvents,
  hit: document.elementFromPoint(innerWidth - 100, innerHeight / 2)?.tagName ?? '',
})
