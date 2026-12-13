/**
 * Fixed page-content projection operation. The page serializer is static data in; this host-side
 * adapter owns evaluation budgets, interruption, and operator-configured output caps.
 * @module dsh-browser/browser-electron/provider-content-operation
 */

import { DEFAULT_OPERATION_TIMEOUT_MS } from '../../assets/browser-policy.mjs'
import type { BrowserContentRequest, BrowserExecuteResult, BrowserSessionId } from '../browser/types.ts'
import { BrowserError } from '../browser/types.ts'
import { DEEP_DOM_SOURCE } from '../browser/deep-dom.ts'
import { withTimeout, handleSendEvaluate, operationCommandOptions, type ElectronViewHandle, type Session, type Tab } from './provider-core.ts'

/** The narrow provider machinery content projection needs. */
export interface ContentOperationHost {
  readonly contentMaxChars?: number
  session(session: BrowserSessionId): Session
  activeTab(s: Session): Tab
  interrupt(handle: ElectronViewHandle, timedOut: boolean): void
  frameContexts?(tab: Tab): Promise<readonly import('./provider-core.ts').CdpFrameContext[]>
  evaluateFrame?(tab: Tab, frameTargetId: string, script: string, timeoutMs: number, signal?: AbortSignal): Promise<BrowserExecuteResult>
  closedShadowText?(tab: Tab, frameTargetId?: string): Promise<string>
}

/** Execute the fixed content operation under its caller's evaluation budget. */
export async function contentPageOperation(
  host: ContentOperationHost,
  session: BrowserSessionId,
  request: BrowserContentRequest,
  signal?: AbortSignal,
): Promise<BrowserExecuteResult> {
  const tab = host.activeTab(host.session(session))
  signal?.throwIfAborted()
  const selector = request.selector ?? ''
  const format = request.format
  // Per-format caps. A full HTML document is enormous, but the same limit applied to
  // plain text is no limit at all (a whole page of text measured 25,882 characters).
  // This bounds the common case instead of letting one call spend 25k-33k tokens.
  //
  // The plugin config overrides the lot when it is set — see `contentMaxChars`. The caller's
  // own `maxChars` still outranks both: an explicit per-call bound is the most specific
  // statement of intent there is.
  const maxChars = request.maxChars
    ?? host.contentMaxChars
    ?? (format === 'html' || format === 'json' ? 50_000 : 20_000)
  const script = `(() => {${DEEP_DOM_SOURCE}
    const root = ${selector === '' ? 'document.body' : `__dshQuery(${JSON.stringify(selector)})`}
    if (!root) return { ok: false, reason: 'selector not found' }
    const fmt = ${JSON.stringify(format)}
    // Both walkers pierce shadow roots and same-origin iframes (cross-origin
    // iframes stay opaque — the browser forbids reading them).
    let content = ''
    if (fmt === 'txt') {
      // Prefer the browser's own rendered text.
      //
      // Walking text nodes and joining them is not equivalent: pages that wrap
      // every character in its own element — one-character spans for a
      // per-character animation, which is common — produce one text node per
      // letter, and joining those with spaces turns every word into a column of
      // letters. The rendered text reassembles them the way a reader sees them,
      // and it also honours visibility, so hidden text does not leak out.
      // (No backticks in this comment: it lives inside a template literal.)
      const rendered = typeof root.innerText === 'string' ? root.innerText : ''
      if (rendered.trim() !== '') {
        content = rendered
      } else {
        // Fallback for nodes without layout (a detached root, or a fragment):
        // collect text directly, still piercing shadow roots and same-origin
        // iframes, and join without inventing separators beyond what the markup
        // already implies.
        const parts = []
        const textWalk = (node) => {
          if (node.nodeType === Node.TEXT_NODE) { const t = (node.textContent || '').trim(); if (t) parts.push(t); return }
          if (node.nodeType !== Node.ELEMENT_NODE) return
          const tag = node.tagName.toLowerCase()
          if (tag === 'script' || tag === 'style' || tag === 'noscript') return
          if (tag === 'iframe') {
            try { const d = node.contentDocument; if (d && d.body) for (const c of d.body.childNodes) textWalk(c) } catch { /* cross-origin */ }
            return
          }
          if (node.shadowRoot) for (const c of node.shadowRoot.childNodes) textWalk(c)
          for (const child of node.childNodes) textWalk(child)
        }
        textWalk(root)
        content = parts.join(' ')
      }
    }
    else if (fmt === 'html') content = root.outerHTML || ''
    // A DOM element has no own enumerable properties — everything lives on the prototype
    // chain — so JSON.stringify(root) is always "{}". That is not a structured view of
    // the page, it is an empty object the caller will read as "no data here" and then
    // retry with other selectors. Serialise the markup instead, which is what a caller
    // asking for JSON of an element can actually use.
    else if (fmt === 'json') content = JSON.stringify({ html: root.outerHTML, tag: root.tagName.toLowerCase() })
    else {
      // markdown: headings, paragraphs, links, lists (best-effort)
      const parts = []
      const walk = (node) => {
        if (node.nodeType === Node.TEXT_NODE) { const t = (node.textContent || '').trim(); if (t) parts.push(t); return }
        if (node.nodeType !== Node.ELEMENT_NODE) return
        const tag = node.tagName.toLowerCase()
        if (tag === 'script' || tag === 'style' || tag === 'noscript') return
        if (tag === 'iframe') {
          try { const d = node.contentDocument; if (d && d.body) for (const c of d.body.childNodes) walk(c) } catch { /* cross-origin */ }
          return
        }
        if (node.shadowRoot) for (const c of node.shadowRoot.childNodes) walk(c)
        if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4') parts.push('\\n' + '#'.repeat(Number(tag[1])) + ' ' + (node.textContent || '').trim() + '\\n')
        else if (tag === 'a') { const t = (node.textContent || '').trim(); if (t) parts.push('[' + t + '](' + (node.href || '') + ')') }
        else if (tag === 'li') parts.push('  - ' + (node.textContent || '').trim())
        else if (tag === 'p' || tag === 'div' || tag === 'section' || tag === 'article') { const t = (node.textContent || '').trim(); if (t) parts.push(t + '\\n') }
        else { for (const child of node.childNodes) walk(child) }
      }
      walk(root)
      // Join without a separator: each part already carries its own trailing
      // newline, so a space join would smear headings/links into run-on text.
      content = parts.join('')
    }
    const truncated = content.length > ${String(maxChars)}
    return { ok: true, content: content.slice(0, ${String(maxChars)}), truncated }
  })()`
  // Honor a per-call timeout: content evaluation can hang on a heavy page,
  // so a caller-supplied budget bounds it. Unlike a bare signal entry check,
  // withTimeout also interrupts a call already in flight.
  const timeoutMs = request.timeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS
  const result = await withTimeout(
    handleSendEvaluate(tab.handle, script, signal, operationCommandOptions(timeoutMs, signal)),
    timeoutMs,
    signal,
    `browser: content timed out after ${timeoutMs}ms`,
    timedOut => { host.interrupt(tab.handle, timedOut) },
  )
  if (!result.ok) throw new BrowserError(`browser: content evaluation failed: ${result.exception}`, 'BROWSER_CONTENT_FAILED')
  const value = result.value as { ok: boolean; reason?: string; content?: string; truncated?: boolean }
  const rootMissingScope = value.ok !== true && value.reason === 'selector not found'
  if (!value.ok && !rootMissingScope) throw new BrowserError(`browser: content fetch failed: ${value.reason ?? 'unknown'}`, 'BROWSER_CONTENT_FAILED')
  const pieces: Array<{ content: string; frame?: boolean }> = []
  let truncated = value.truncated === true
  if (value.ok && (value.content ?? '') !== '') pieces.push({ content: value.content ?? '', frame: false })
  if (host.frameContexts !== undefined && host.evaluateFrame !== undefined) {
    const contexts = await host.frameContexts(tab)
    for (const context of contexts) {
      try {
        const frameResult = await host.evaluateFrame(tab, context.targetId, script, timeoutMs, signal)
        if (!frameResult.ok) continue
        const frameValue = frameResult.value as { ok?: boolean; content?: string; truncated?: boolean }
        if (frameValue.ok !== true) continue
        truncated = truncated || frameValue.truncated === true
        if ((frameValue.content ?? '') !== '') pieces.push({ content: frameValue.content ?? '', frame: true })
      } catch {
        truncated = true
      }
    }
  }
  if (pieces.length === 0) throw new BrowserError(`browser: content fetch failed: ${value.reason ?? 'unknown'}`, 'BROWSER_CONTENT_FAILED')
  const closedParts: string[] = []
  if (host.closedShadowText !== undefined && (format === 'txt' || format === 'markdown')) {
    const rootClosed = await host.closedShadowText(tab)
    if (rootClosed !== '') closedParts.push(rootClosed)
    if (host.frameContexts !== undefined) {
      for (const context of await host.frameContexts(tab)) {
        const frameClosed = await host.closedShadowText(tab, context.targetId)
        if (frameClosed !== '') closedParts.push(frameClosed)
      }
    }
  }
  let content: string
  if (format === 'json') {
    const html = pieces.map(piece => {
      try { return String(JSON.parse(piece.content).html ?? '') } catch { return piece.content }
    }).join('\n')
    content = JSON.stringify({ html, tag: 'document', frames: pieces.filter(piece => piece.frame === true).length })
  } else {
    content = pieces.map(piece => piece.content).join(format === 'html' ? '\n' : '\n\n')
    if (closedParts.length > 0) content = [content, ...closedParts].filter(part => part !== '').join('\n\n')
  }
  if (content.length > maxChars) {
    content = content.slice(0, maxChars)
    truncated = true
  }
  return { ok: true, value: { content, truncated } }
}
