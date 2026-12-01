/**
 * Client plugin entry: what the DSH client bundle actually loads.
 *
 * The bundle contract is `export const inject` + `export function apply(ctx,
 * config)`; everything else here exists to supply the two things a YAML row
 * cannot carry:
 *   - `createElement` / `useSyncExternalStore` ← React, a shared platform module.
 *   - `hostInputFor` and the active Session id ← the Session-scope props the
 *     `conversation.input.dock` registration receives on every render
 *     (`session`, `input`, `inputActions`).
 *
 * Both come from inside this package, so no separate `browserReferenceDeps`
 * service has to be published by another package.
 *
 * @module dsh-browser-reference/plugin
 */
import { createElement } from 'react'
import { referenceOwnerKey } from '../../../reference-owner.ts'
import type { BrowserInitializationReader } from '../../browser/initialization.ts'
import { openReferenceSource, type SourceSidebar } from './production/source-opener.ts'
import {
  apply as applyProduction,
  type AssemblyConfig,
  type HostContext,
  type HostElementFactory,
} from './production/assembly.ts'
import type { HostInputFace } from './production/draft-adapter.ts'
import type { ComposerImage } from './production/production-submission.ts'
import { attachImages } from './production/composer-attachments.ts'
import type { ProductionRuntime } from './production/runtime.ts'
import type { ReferenceChipInsert } from './types.ts'

/** Slots render the dock, uiConversation parses source links, and locale supplies labels. */
export const inject = ['slots', 'uiConversation', 'uiSession', 'locale']

/** The caret span the host editor hands out (`captureInsertion`). */
interface CaretSpan {
  readonly start: number
  readonly end: number
  readonly draftRev: number
}

/** `SessionInput.actions`, as handed to a Session-scope slot registration. */
interface SlotInputActions {
  captureInsertion(): CaretSpan
  insertText(text: string, span: CaretSpan): boolean
  persistDraft(): void
  /**
   * Insert a real reference chip into the editor — the same entry point the host's own built-in
   * references use. Going through this instead of a decorator portal is what makes a web reference
   * behave like a native one: the editor owns its content, its draft persistence, its caret guard and
   * its send gating.
   */
  insertReference?(ref: ReferenceChipInsert, span: CaretSpan): boolean
  insertQuote?(text: string, summary?: string): boolean
  addAttachments?(ids: readonly string[]): boolean
}

/** Session-scope props the `conversation.input.dock` registration receives. */
interface DockProps {
  readonly sessionId?: string
  readonly session?: { readonly sessionId?: string }
  readonly input?: { readonly draft?: string }
  readonly inputActions?: SlotInputActions
}

/** Per-Session input face, so an async delivery never lands in another draft. */
interface InputBinding {
  readonly sessionId: string
  readonly face: HostInputFace
}

/** The slice of the shell's sidebar service this plugin drives. */
interface SidebarRightService {
  /** Open — or re-aim — one session's `browser` tab at `url`. */
  openTabIn(sessionId: string, kind: string, options?: { readonly params?: { readonly url?: string } }): void
}

interface SidebarScope {
  readonly sidebarRight: SidebarRightService
}

const inertFace: HostInputFace = {
  captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }),
  insertText: () => false,
  persistDraft: () => { throw new Error('browser reference input is not bound to its conversation') },
  readText: () => '',
}

export function apply(ctx: HostContext, config: AssemblyConfig = {}): ProductionRuntime {
  const bindings = new Map<string, InputBinding>()
  const hostSessions = new Map<string, string>()

  const bindingFor = (sessionId: string): HostInputFace =>
    (sessionId === '' ? undefined : bindings.get(sessionId)?.face) ?? inertFace

  const runtime: ProductionRuntime = applyProduction(ctx, {
    ...config,
    createElement: (config.createElement ?? createElement) as unknown as HostElementFactory,
    hostInputFor: bindingFor,
    onDockProps: (props) => {
      config.onDockProps?.(props)
      const dock = props as DockProps | undefined
      const rawSession = dock?.sessionId ?? dock?.session?.sessionId
      const sessionId = typeof rawSession === 'string' ? referenceOwnerKey(rawSession) : undefined
      const actions = dock?.inputActions
      if (typeof rawSession !== 'string' || typeof sessionId !== 'string' || sessionId === '') return
      hostSessions.set(sessionId, rawSession.trim())
      // Every mounted conversation is bound for itself. A hidden kept-alive dock must not move a
      // global current session away from the visible one; host selection alone chooses the polled conversation.
      runtime.bindSession(sessionId)
      if (actions === undefined) return
      const readDraft = (): string => {
        const text = dock?.input?.draft
        return typeof text === 'string' ? text : ''
      }
      const face: HostInputFace = {
        captureInsertion: () => actions.captureInsertion(),
        insertText: (span, text) => actions.insertText(text, span),
        persistDraft: () => { actions.persistDraft() },
        // Only used to prove the typed question was not disturbed; the
        // authoritative guard remains the editor's `draftRev` compare-and-set.
        readText: readDraft,
        // Quote insertion needs a cursor in the editor. The confirm button is clicked inside the **sidebar iframe**,
        // so focus is not in the input at that moment and `insertQuote` silently fails (neither quote nor marker enters
        // the draft). Put the cursor back into the editor before inserting.
        focusEditor: () => {
          try {
            const editor = document.querySelector('[contenteditable="true"]')
            if (editor instanceof HTMLElement) editor.focus()
          } catch {
            // If the document has no editor there is nothing to do: the caller retries as a failure.
          }
        },
        // The rc.3 doorway: the editor's native atomic-reference insertion. After insertion `InputState.draft`
        // expands into quote text and `occurrences` increases, so the upstream send gate no longer treats the draft
        // as empty — “a message containing only references can be sent” holds without changing upstream.
        ...(typeof actions.insertQuote === 'function'
          ? { insertQuote: (text: string, summary?: string) => actions.insertQuote?.(text, summary) === true }
          : {}),
        ...(typeof actions.addAttachments === 'function'
          ? { attachImages: (images: readonly ComposerImage[]) => attachImages(ctx, rawSession.trim(), images, actions) }
          : {}),
        ...(typeof actions.removeAttachment === 'function'
          ? { removeAttachments: (ids: readonly string[]) => { for (const id of ids) actions.removeAttachment?.(id) } }
          : {}),
        ...(typeof actions.insertReference === 'function'
          ? { insertReference: (ref: ReferenceChipInsert, span: CaretSpan) => actions.insertReference?.(ref, span) === true }
          : {}),
      }
      const binding: InputBinding = { sessionId, face }
      bindings.set(sessionId, binding)
      // Every dock render hands the current draft to the runtime: a transition from non-empty to empty means
      // “message accepted”, so this session's references must be retired; otherwise the previous capsules remain
      // in the input after sending.
      try { runtime.noteDraft(sessionId, readDraft()) } catch { /* Cleanup is best effort. */ }
    },
  })

  // Host Session selection is the only visibility signal a hidden kept-alive dock cannot forge.
  // It, not a dock render, decides which conversation's deliveries may enter its composer.
  const selection = (ctx.get('uiSession') as {
    readonly adapter?: { readonly current?: {
      getSnapshot(): { readonly key?: string }
      subscribe(listener: () => void): () => void
    } | undefined }
  } | undefined)?.adapter?.current
  if (selection !== undefined) {
    const syncSelection = (): void => {
      const key = selection.getSnapshot().key
      runtime.setSession(typeof key === 'string' ? referenceOwnerKey(key) : '')
    }
    syncSelection()
    const unsubscribe = selection.subscribe(syncSelection)
    ctx.effect(() => unsubscribe, 'ui-browser-reference: session selection')
  }

  runtime.setSourceOpener(async (url, signal, ownerSession) => {
    const sessionId = referenceOwnerKey(ownerSession ?? '')
    if (sessionId === '') throw new Error('reference source requires a conversation')
    return openReferenceSource(ctx.get('sidebarRight') as SourceSidebar,
      ctx.get('sidebarBrowserInitialization') as BrowserInitializationReader, hostSessions.get(sessionId) ?? sessionId, url, signal)
  })
  return runtime
}
