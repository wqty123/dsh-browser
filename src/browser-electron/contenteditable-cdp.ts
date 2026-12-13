/**
 * Trusted-CDP contenteditable pipeline helpers.
 *
 * Modern rich-text editors (ProseMirror, Slate, Lexical, Quill, CodeMirror) own their DOM
 * through an internal document state machine and reconcile it against trusted beforeinput /
 * InputEvent sequences. Writing `el.textContent` from page script destroys their internal
 * block/leaf nodes and either reverts on the next animation frame or crashes the reconciler,
 * so contenteditable targets are never mutated in-page: the in-page scripts below only locate,
 * focus and read back, while the provider drives real selection/keyboard/insertText input.
 *
 * The `*_SOURCE` strings are embedded page source, not executed in Node.
 * @module dsh-browser/browser-electron/contenteditable-cdp
 */
import { DEEP_DOM_SOURCE } from '../browser/deep-dom.ts'
import { REQUEST_SUBMIT_SOURCE } from './form-submit-script.ts'

/**
 * In-page preparation for one already retargeted element. Resolves the outermost editing
 * host, stamps it with a short-lived identity attribute (editors re-render their children, so
 * the original target node may not survive the input), scrolls it into view, focuses it, and
 * reports whether focus landed inside the host (when not, the provider clicks it for real so
 * Slate/ProseMirror initialize their selection), the platform modifier family, and the
 * normalized text before any input. For append input the selection is collapsed to the end of
 * the host so insertion lands after existing content.
 */
export const CONTENTEDITABLE_PREPARE_SOURCE = `
const __dshPrepareContenteditable = (el, forAppend) => {
  const token = 'e' + Math.random().toString(36).slice(2) + Date.now().toString(36)
  let host = el
  while (host.parentElement && host.parentElement.isContentEditable === true) host = host.parentElement
  try { host.setAttribute('data-dsh-cdp-edit', token) } catch {}
  host.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' })
  const doc = host.ownerDocument
  const activeWithin = () => {
    let active = doc.activeElement
    for (;;) {
      if (!active) return false
      if (active === host) return true
      // An embedded native input/textarea inside the host swallows the key input for itself;
      // only contenteditable content inside the host counts as editor focus.
      if (host.contains(active) && active.tagName !== 'INPUT' && active.tagName !== 'TEXTAREA') return true
      if (active.shadowRoot && active.shadowRoot.activeElement) { active = active.shadowRoot.activeElement; continue }
      return false
    }
  }
  // Focus that predates our own programmatic focus is the only signal the editor was genuinely
  // activated (a real pointer interaction installed its selection): focus host.focus() wins
  // here is DOM-only, and Slate/ProseMirror still reject trusted key input until a real click.
  const preFocused = activeWithin()
  if (!preFocused) {
    try { host.focus() } catch {}
  }
  try {
    const selection = doc.getSelection()
    if (forAppend === true) {
      selection.selectAllChildren(host)
      selection.collapseToEnd()
    } else if (host !== el) {
      // A child target (one paragraph inside a larger document) keeps the write scoped to
      // itself: the covering selection is set here and the pipeline skips Select-All, so the
      // worst failure is an insertion at the caret — never the loss of sibling content.
      try { el.setAttribute('data-dsh-cdp-scope', token) } catch {}
      selection.selectAllChildren(el)
    }
  } catch {}
  const text = () => String(host.innerText ?? '').replace(/[\\u200B\\uFEFF]/g, '').replace(/\\n+$/u, '')
  return {
    host,
    focused: preFocused,
    mac: /mac|iphone|ipad|ipod/iu.test(String(navigator.platform || navigator.userAgent || '')),
    before: text(),
    scoped: host !== el,
    token,
  }
}
`

/**
 * Build a standalone readback script for the stamped editing host. Waits one animation frame
 * plus a macrotask so framework reconcilers that revert foreign mutations on the next frame
 * have run, then answers the normalized visible text (zero-width characters and the trailing
 * newline an empty ProseMirror/Slate paragraph keeps are stripped). With `unstamp` the
 * identity attribute is removed again — the final read of a sequence passes it.
 */
export function contenteditableReadbackScript(token: string, options: { unstamp?: boolean; submit?: boolean; expected?: string } = {}): string {
  const { unstamp = false, submit = false, expected } = options
  return `(async () => {
    ${DEEP_DOM_SOURCE}
    ${submit ? REQUEST_SUBMIT_SOURCE : ''}
    const host = __dshQuery('[data-dsh-cdp-edit="${token}"]')
    if (!host) return { ok: false, error: 'editor host disappeared during input' }
    await new Promise(resolve => {
      // Background tabs never fire rAF (the memory note: minimized windows stop it), so the
      // frame wait races a plain timer; either alone is enough for the revert frame to pass.
      let done = false
      const finish = () => { if (!done) { done = true; resolve() } }
      const timer = setTimeout(finish, 100)
      if (typeof requestAnimationFrame === 'function') {
        // Two frames: a reconciler whose callback for the first frame was already queued when
        // the mutation landed reverts on the SECOND one, and a single-frame wait reads the
        // pre-revert state.
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => { clearTimeout(timer); finish() }, 0)))
      }
    })
    const reading = __dshQuery('[data-dsh-cdp-scope="${token}"]') || host
    const text = String(reading.innerText ?? '').replace(/[\\u200B\\uFEFF]/gu, '').replace(/\\n+$/u, '')
    // Structural emptiness, not textual: a paragraph holding only an image or embed reads as
    // empty text but clearing it still owes a deletion. Nonbreaking spaces are visible content
    // (editors use them as placeholders), so only collapsible whitespace is discounted; empty
    // formatting spans carry nothing, so only elements with inherent content count.
    const stripped = String(reading.textContent ?? '').replace(/[\\u200B\\uFEFF]/gu, '').replace(/[\\t\\n\\r ]/gu, '')
    // Content is what renders with both width and height — images, embeds and sized widgets —
    // except wrappers whose only payload is placeholder breaks: those borrow the break's line
    // height and must not count. Zero-width TEXT is not whitespace here, so a sized widget
    // holding only zero-width characters still fails breakOnly and stays content.
    const REPLACED = new Set(['IMG', 'VIDEO', 'AUDIO', 'IFRAME', 'CANVAS', 'OBJECT', 'EMBED', 'INPUT', 'SELECT', 'TEXTAREA', 'BUTTON', 'HR', 'SVG', 'MATH'])
    const breakOnly = node => {
      if (node.tagName === 'BR') return true
      // Replaced elements render their own content whatever their child nodes look like.
      if (REPLACED.has(node.tagName)) return false
      let sawChild = false
      for (const child of node.childNodes) {
        if (child.nodeType === 3) {
          const payload = String(child.textContent ?? '')
          // Non-collapsible characters (zero-width included) are real payload; collapsible
          // whitespace is serialization indentation — unless pre-like white-space renders it.
          if (payload.replace(/[\\t\\n\\r ]/gu, '') !== '') return false
          // pre, pre-wrap and break-spaces all preserve spaces visibly; pre-line collapses them.
          if (payload !== '' && ['pre', 'pre-wrap', 'break-spaces'].includes(String(getComputedStyle(node).whiteSpace ?? ''))) return false
        } else if (child.nodeType === 1) {
          sawChild = true
          if (!breakOnly(child)) return false
        }
      }
      return sawChild
    }
    const empty = stripped === '' && ![...reading.querySelectorAll('*')].some(node => {
      if (node.tagName === 'BR' || breakOnly(node)) return false
      const rect = node.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    })
    ${unstamp ? `try { host.removeAttribute('data-dsh-cdp-edit') } catch {}
    try { host.ownerDocument.querySelectorAll('[data-dsh-cdp-scope="${token}"]').forEach(node => node.removeAttribute('data-dsh-cdp-scope')) } catch {}` : ''}
    ${expected !== undefined ? `
    const expected = ${JSON.stringify(expected)}.replace(/[\\u200B\\uFEFF]/gu, '').replace(/\\n+$/u, '')
    const squash = value => value.replace(/\\s+/gu, '')
    const matches = text === expected || (expected !== '' && squash(text) === squash(expected))` : ''}
    let submitted
    if (${submit} && (${expected !== undefined} ? matches !== false : true)) {
      const form = host.form || host.closest('form')
      submitted = form ? requestFormSubmit(form) : false
    }
    return { ok: true, text, empty${expected !== undefined ? ', matches' : ''}, ...(submitted !== undefined ? { submitted } : {}) }
  })()`
}

/**
 * Build a script re-resolving the stamped host's viewport center after scrolling it back into
 * view. Batch fills prepare every field in one pass, so a point captured then is stale by the
 * time later prepares scrolled the page.
 */
export function contenteditablePointScript(token: string, scoped = false, checkCover = false): string {
  return `(() => {
    ${DEEP_DOM_SOURCE}
    let host = __dshQuery('[data-dsh-cdp-edit="${token}"]')
    if (!host) {
      // Two rows of one batch can target the same editing host: the later prepare overwrote
      // this row's stamp. Rows are filled strictly in order, so the scope stamp — unique per
      // row — re-finds the host and the stamp is restored for this row's own input.
      const scopeNode = __dshQuery('[data-dsh-cdp-scope="${token}"]')
      if (scopeNode) {
        host = scopeNode
        while (host.parentElement && host.parentElement.isContentEditable === true) host = host.parentElement
        try { host.setAttribute('data-dsh-cdp-edit', '${token}') } catch {}
      }
    }
    if (!host) return { ok: false }
    // Live focus is captured BEFORE the programmatic focus below: batch rows were prepared in
    // one pass, so the prepare-time focus answer is stale by the time this row is filled.
    const focusState = (() => {
      const doc = host.ownerDocument
      let active = doc.activeElement
      for (;;) {
        if (!active) return 'outside'
        if (active === host) return 'inside'
        if (host.contains(active)) return active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' ? 'embedded' : 'inside'
        if (active.shadowRoot && active.shadowRoot.activeElement) { active = active.shadowRoot.activeElement; continue }
        return 'outside'
      }
    })()
    host.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' })
    try { host.ownerDocument.activeElement !== host && host.focus() } catch {}
    ${scoped ? `const scope = __dshQuery('[data-dsh-cdp-scope="${token}"]')
    if (scope) {
      try {
        const selection = host.ownerDocument.getSelection()
        selection.selectAllChildren(scope)
      } catch {}
    } else {
      // The editor re-rendered the target away (a click in a sibling can trigger it): typing
      // now would land at whatever caret the click left, so the write must fail instead.
      return { ok: false, error: 'scope element lost to a re-render' }
    }` : ''}
    const rect = host.getBoundingClientRect()
    const pointX = Math.round(rect.x + rect.width / 2)
    const pointY = Math.round(rect.y + rect.height / 2)
    const composedContains = (ancestor, node) => {
      for (let current = node; current;) {
        if (current === ancestor) return true
        current = current.assignedSlot || current.parentNode || ((current.getRootNode && current.getRootNode().host) || null)
      }
      return false
    }
    ${checkCover ? `let hit = host.ownerDocument.elementFromPoint(pointX, pointY)
    for (let root = host.getRootNode && host.getRootNode(); root && root.host; root = root.host.getRootNode()) {
      if (hit === root.host && typeof root.elementFromPoint === 'function') hit = root.elementFromPoint(pointX, pointY) || hit
    }
    if (!hit || (hit !== host && !composedContains(host, hit) && !composedContains(hit, host))) {
      const name = hit ? hit.tagName + (hit.id ? '#' + hit.id : '') : 'nothing'
      return { ok: false, error: 'covered: ' + name + ' receives the activation click at the editor center; dismiss the overlay or choose the visible control', errorClass: 'covered' }
    }` : ''}
    const afterState = (() => {
      const doc = host.ownerDocument
      let active = doc.activeElement
      for (;;) {
        if (!active) return 'outside'
        if (active === host) return 'inside'
        if (host.contains(active)) return active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' ? 'embedded' : 'inside'
        if (active.shadowRoot && active.shadowRoot.activeElement) { active = active.shadowRoot.activeElement; continue }
        return 'outside'
      }
    })()
    return { ok: true, x: pointX, y: pointY, focused: afterState === 'inside', focusState, afterState }
  })()`
}

/** Normalize the requested text the same way the in-page readback normalizes visible text. */
export function normalizeEditableText(text: string): string {
  return text.replace(/[\u200B\uFEFF]/gu, '').replace(/\n+$/u, '')
}

/**
 * Compare a readback with the expected text. Editors join blocks with their own newline
 * placement (a Shift+Enter soft break and a paragraph split both render as line breaks), so
 * exact equality is preferred but whitespace-run equality still verifies the characters.
 */
export function editableTextMatches(actual: string, expected: string): boolean {
  if (actual === expected) return true
  const squash = (value: string) => value.replace(/\s+/gu, '')
  return expected !== '' && squash(actual) === squash(expected)
}
