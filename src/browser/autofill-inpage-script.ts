/**
 * In-page autofill dropdown script shared by the Sidebar guest proxy, native sidebar
 * guests, and the built-in Electron browser. Embedded source, not executed in Node.
 *
 * Security invariant: the dropdown only ever receives non-secret metadata
 * (`id`, `username`, `origin`, `matchKind`). Plaintext passwords are sent into the
 * page exactly once, after the user explicitly picks an account, inside the one-shot
 * fill reply. TOTP codes are display-only one-time codes the user reads anyway.
 * @module dsh-browser/browser/autofill-inpage-script
 */
import { embeddedSource } from '../../desktop-bridge/autofill-inpage-source.mjs'

export interface AutofillInpageOptions {
  /** How the page talks to its host: embedder postMessage (proxied sidebar) or a CDP binding. */
  readonly transport: 'postmessage' | 'binding'
  /** Protocol token the host echoes; messages without it are ignored both ways. */
  readonly token: string
  /** Capture pipeline: 'none' (no capture), 'partial' (two-step pairing halves only), 'full' (Electron). */
  readonly capture?: 'none' | 'partial' | 'full'
  /**
   * JS expression evaluated in-page producing an object merged into every outgoing
   * message (e.g. document identity for the proxied guest). Inside the guest runtime
   * closure `{ loadId, documentId }` resolves lexically.
   */
  readonly extras?: string
  /** Guest proxy route; when the page is proxied, the real origin hides in its `u` parameter. */
  readonly proxyRoute?: string
}

/** In-page autofill dropdown + capture source for one injection surface. */
export function autofillInpageScript(options: AutofillInpageOptions): string {
  return embeddedSource(options)
}
