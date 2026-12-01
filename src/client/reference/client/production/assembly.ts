/**
 * Cordis assembly entry (the `apply(ctx)` the standalone deploy patch loads).
 *
 * The host context is typed STRUCTURALLY: no `@deepseek-ai/cordis` runtime (or
 * type) import, so this package stays self-contained and compilable with
 * `types: []`. The real cordis Context satisfies this shape. `apply` wires:
 *   - an HTTP client over the plugin's loopback surface (host cookie),
 *   - the fully-injected production runtime,
 *   - the dock card into `conversation.input.overlay` (scope: session), i.e. the
 *     pill rail INSIDE the composer card, above the text surface,
 *   - the reply-side link into `conversation.user.text.node`,
 *   - cancellable polling started once and disposed through `ctx.effect`.
 *
 * React renders the dock and feedback through the host's shared platform
 * modules. A reference reaches the model through the composer: its quote and its image attachments.
 *
 * @module dsh-browser-reference/production/assembly
 */
import { createMemoryStorage, type KeyValueStorage } from '../types.ts'
import {
  createFetchRequest,
  createReferenceHttpClient,
  type ReferenceHttpClient,
  type RequestLike,
} from './http-transport.ts'
import {
  createCancellationSource,
  type CancellationSource,
  type PollerScheduler,
} from './delivery-client.ts'
import {
  createProductionRuntime,
  type AdmitAssetResult,
  type DockSnapshot,
  type ProductionRuntime,
} from './runtime.ts'
import type { HostInputFace } from './draft-adapter.ts'
import type { AssetResponse } from './protocol.ts'
import type { TextPosition } from '../ordered-submission.ts'
import { ensureDockStyles } from './styles.ts'
import { buildBrowserRefLinkProps } from '../BrowserRefLink.tsx'
import { installReplyLinkBridge } from './reply-link-bridge.ts'
import { createBrowserSourceRule } from './user-text-rule.ts'
import { decodeBrowserRefUri } from '../scheme.ts'
import { createElement as element, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { ReferenceDock } from './ReferenceDock.tsx'
import { ReferenceCapsules } from './ReferenceCapsules.tsx'
import { ReferenceFeedback } from './ReferenceFeedback.tsx'
import { referenceCopy, referenceLabels, REFERENCE_LOCALE, type ReferenceLabels, type ReferenceLabelKey } from './reference-labels.ts'
import { referenceOwnerKey } from '../../../../reference-owner.ts'

/** Services this plugin needs from the host context (cordis `inject`). */
export const inject = [
  'slots', 'sessions', 'uiConversation', 'conversation', 'uiSession', 'locale',
] as const

/** Opaque element factory: the host passes its React.createElement. */
export type HostElementFactory = (
  tag: string,
  props: Readonly<Record<string, unknown>>,
  ...children: readonly unknown[]
) => unknown

export interface AssemblyConfig {
  /** Plugin loopback origin, e.g. `http://127.0.0.1:<port>`; '' = same origin. */
  readonly baseUrl?: string
  readonly storage?: KeyValueStorage
  readonly request?: RequestLike
  readonly fetchImpl?: Parameters<typeof createFetchRequest>[0]
  readonly initialSessionId?: string
  readonly hostInputFor?: (sessionId: string) => HostInputFace
  readonly admitAsset?: (asset: AssetResponse, sessionId: string) => Promise<AdmitAssetResult | undefined>
  readonly pollIntervalMs?: number
  readonly scheduler?: PollerScheduler
  readonly textPosition?: TextPosition
  /** Host React.createElement, used for the dock card and reply link. */
  readonly createElement?: HostElementFactory
  /**
   * Host `useSyncExternalStore`. When present the dock subscribes to the
   * runtime and repaints on its own; without it (SSR / unit calls) the dock
   * renders one static snapshot.
   */
  readonly useSnapshot?: SnapshotHook
  /**
   * Receives the dock's session-scope props on every render. The real
   * `conversation.input.chips` registration is handed `inputActions` for its
   * Session; this callback lets the plugin drive the host draft adapter from
   * those actions instead of requiring a separate `browserReferenceDeps`
   * service published by another package.
   */
  readonly onDockProps?: (props: unknown) => void
}

/**
 * Host-specific adapters that CANNOT live in a YAML `config` block (functions).
 * L01 publishes this bundle as a scope service before this plugin is applied,
 * e.g. `ctx.set('browserReferenceDeps', deps)` from ui-conversation's assembly,
 * or passes the same fields through `AssemblyConfig` in tests. Declaration of
 * this service on the host is an L01 wiring action, NOT done in this repo.
 */
export interface BrowserReferenceDeps {
  readonly hostInputFor: (sessionId: string) => HostInputFace
  readonly admitAsset?: (asset: AssetResponse, sessionId: string) => Promise<AdmitAssetResult | undefined>
  readonly createElement?: HostElementFactory
  readonly baseUrl?: string
}

/** Minimal structural face of the cordis Context this plugin touches. */
export interface HostContext {
  get(name: string): unknown
  /**
   * Declare AND publish a service in one call. Cordis rejects a bare `set()`
   * for a name that was never `provide()`d, so this is the primary path; the
   * value stays optional because declaring a name without a value is legal.
   */
  provide?(name: string, value?: unknown): unknown
  /** Fallback for a host that already provided the name. */
  set?(name: string, value: unknown): void
  effect(effect: () => void | (() => void), label: string): void
  readonly slots: {
    inject(name: string, producer: () => Iterable<unknown>): void
    register(registration: unknown, component: unknown): unknown
  }
}

function storageOrDefault(config: AssemblyConfig): KeyValueStorage {
  if (config.storage !== undefined) return config.storage
  if (typeof localStorage !== 'undefined') {
    return {
      getItem: (key) => { try { return localStorage.getItem(key) } catch { return null } },
      // A failed write (quota / disabled storage) MUST surface: the asset store
      // rolls its in-memory binding back and the draft's saveSucceeded becomes
      // false, so the delivery is retried instead of ACKed over a gap.
      setItem: (key, value) => { localStorage.setItem(key, value) },
      removeItem: (key) => { try { localStorage.removeItem(key) } catch { /* storage unavailable */ } },
    }
  }
  return createMemoryStorage()
}

function requestOrDefault(config: AssemblyConfig, cancellationSignal: () => AbortSignal | undefined): RequestLike {
  if (config.request !== undefined) return config.request
  if (config.fetchImpl !== undefined) return createFetchRequest(config.fetchImpl, cancellationSignal)
  if (typeof fetch !== 'undefined') {
    return createFetchRequest(
      (input, init) => fetch(input, init as unknown as RequestInit),
      cancellationSignal,
    )
  }
  throw new Error('ui-browser-reference: no HTTP request implementation provided')
}

/**
 * The registered dock component: it subscribes to the runtime through the
 * host's `useSyncExternalStore`, so a delivery that lands while the user is
 * idle repaints the rail by itself. `snapshot()` is a stable object identity, so
 * an unchanged poll does not re-render — which keeps the note editor's focus and
 * caret intact.
 */
export function createLiveCardDockComponent(
  runtime: ProductionRuntime,
  _createElement: HostElementFactory,
): (props?: unknown) => unknown {
  return (props?: unknown) => {
    // The repaint channel is the HOST's, not ours: the registration publishes
    // `hooks.dockCards` and the slot runtime binds it into a `useDockCards`
    // selector hook rendered by its own React. Calling React's hook here instead
    // failed on the real desktop — the client bundle's `react` is a second module
    // instance, so every hook threw "invalid hook call" and the dock never mounted.
    const face = props as {
      readonly useDockCards?: (selector: (value: DockSnapshot) => DockSnapshot) => DockSnapshot
      readonly session?: { readonly sessionId?: unknown }
      readonly noteDockProps?: (props: unknown) => void
      readonly t?: (key: ReferenceLabelKey, args?: { count: number }) => string
    } | undefined
    face?.noteDockProps?.(props)
    const sessionId = referenceOwnerKey(typeof face?.session?.sessionId === 'string' ? face.session.sessionId : '')
    const view = face?.useDockCards === undefined ? runtime.snapshot(sessionId) : face.useDockCards(value => value)
    // This used to write `document.documentElement.dataset.dshChips` during render so the upstream send gate
    // could read the capsule count (that required upstream changes and was abandoned). The write now has no reader,
    // yet still mutates an `<html>` attribute on **every render**: every write invalidates the whole document's
    // styles → layout recomputation → every ResizeObserver (upstream input autosizing, main visual canvas) is
    // notified. If their callbacks resize once more, the browser reports
    // `ResizeObserver loop completed with undelivered notifications.` and dev shows a red screen.
    // Counts now travel through the dock's own snapshot rather than document attributes.
    return element(ReferenceDock, {
      key: view.sessionId,
      sessionId: view.sessionId,
      cards: view.cards,
      labels: referenceLabels(face?.t, view.cards.length),
      actions: {
        onEditComment: (referenceId, comment) => { runtime.setComment(referenceId, comment) },
        onReveal: (referenceId) => { void runtime.revealReference(referenceId) },
      // The dock chip keeps its remove affordance. Dropping this in the submission-seam rework left
      // the chip unremovable even though the capsules still render the button when it exists.
      onRemove: (referenceId) => { void runtime.removeCard(referenceId, view.sessionId) },
      },
      ...(view.issue === undefined ? {} : { notice: view.issue }),
    })
  }
}

/** The subset of React's `useSyncExternalStore` this package needs. */
export type SnapshotHook = <T>(subscribe: (listener: () => void) => () => void, getSnapshot: () => T) => T

/**
 * Build the reply-side link component over the injected element factory.
 *
 * `conversation.user.text.node` is a KEYED slot: the host hands a component
 * `{ node, raw, interactive }`, never a bare `uri`. The installed desktop has
 * no `browser-ref` node rule, so this registration is defensive — it must never
 * render a disabled button over `undefined`. A props shape without a canonical
 * browser-ref URI yields `null`, which keeps the host's raw-text fallback.
 * Live reply-side links are handled by {@link installReplyLinkBridge}.
 */
export function createReplyLinkComponent(
  runtime: ProductionRuntime,
  createElement: HostElementFactory,
): (props: unknown) => unknown {
  return (props: unknown) => {
    const typed = props as {
      readonly uri?: unknown
      readonly children?: string
      readonly raw?: unknown
      readonly node?: { readonly data?: { readonly uri?: unknown; readonly href?: unknown; readonly label?: string } }
      readonly useSourceReferences?: (selector: (value: DockSnapshot) => DockSnapshot) => DockSnapshot
    } | undefined
    typed?.useSourceReferences?.(value => value)
    // A bare `uri` is the documented programmatic shape (and what the existing
    // contract asserts). A keyed-slot owner has neither `uri` nor node data, so
    // it must fall back to the host's raw-text renderer instead of a disabled
    // button over `undefined`.
    const candidate = typed?.uri ?? typed?.node?.data?.uri ?? typed?.node?.data?.href
    if (typeof candidate !== 'string') return null
    // A plain https (or any non-canonical) URL must keep the host's raw-text
    // fallback; without this gate it was rendered as a disabled "source unavailable"
    // dead button. createBrowserRefRenderer applies the same scheme check.
    if (!candidate.startsWith(BROWSER_REF_SCHEME)) return null
    return renderSentCapsule(runtime, createElement, candidate, typed?.children ?? typed?.node?.data?.label)
  }
}

/**
 * Global key shared with `ui-primitives/src/markdown/render.tsx`'s
 * `registerBrowserRefRenderer`. The client plugin and the low-level markdown
 * library never import each other; they meet only through this optional hook.
 * When the renderer is absent the markdown renderer keeps its original
 * `sanitizeUrl`/anchor behavior (backwards compatible).
 */
export const BROWSER_REF_RENDERER_GLOBAL = '__DSH_BROWSER_REF_RENDERER__'
/** Live-DOM diagnostic handle for the deployment-compatible link bridge. */
export const REPLY_LINK_BRIDGE_GLOBAL = '__DSH_BROWSER_REF_LINK_BRIDGE__'
export const BROWSER_REF_SCHEME = 'dsh-browser-ref:'

function SentReferenceCapsules(props: { readonly runtime: ProductionRuntime; readonly capsule: Parameters<typeof ReferenceCapsules>[0] }): ReturnType<typeof ReferenceCapsules> {
  const view = useSyncExternalStore(props.runtime.subscribe, props.runtime.snapshot, props.runtime.snapshot)
  const notice = view.reveal?.referenceId === props.capsule.cards[0]?.referenceId ? view.reveal?.message : undefined
  return element(ReferenceCapsules, { ...props.capsule, ...(notice === undefined ? {} : { notice }) })
}

function renderSentCapsule(runtime: ProductionRuntime, createElement: HostElementFactory, uri: string, label?: string, key?: unknown, anchor?: HTMLElement): unknown {
  let referenceId: string | undefined
  try { referenceId = decodeBrowserRefUri(uri).referenceId } catch { /* invalid URI */ }
  const detail = referenceId === undefined ? undefined : runtime.referenceDetail(referenceId)
  const owner = referenceId === undefined ? undefined : runtime.ownerFor(referenceId)
  if (detail !== undefined && owner?.sessionId === runtime.currentSessionId()) {
    const index = Number(/引用来源\s*(\d+)/u.exec(label ?? '')?.[1]) || detail.card.index
    return element(SentReferenceCapsules, {
      key: String(key ?? uri),
      runtime,
      capsule: {
        sessionId: runtime.currentSessionId(),
        cards: [{ ...detail.card, index }],
        labels: referenceLabels(),
        actions: { onReveal: () => { void runtime.activateUri(uri) } },
        ...(anchor === undefined ? {} : { anchor }),
      },
    })
  }
  if (anchor !== undefined) return null
  const dom = buildBrowserRefLinkProps(runtime.revealer.linkSpec(uri, label))
  return createElement('button', { ...dom, key }, dom.children)
}

/**
 * Build the reply-side `dsh-browser-ref:` link renderer. It is installed on
 * `globalThis` by `apply` so the host markdown renderer can divert only that
 * scheme to a dedicated button (never a system `href`), reusing the additive
 * `BrowserRefLink` contract through `buildBrowserRefLinkProps`.
 */
export function createBrowserRefRenderer(
  runtime: ProductionRuntime,
  createElement: HostElementFactory,
): (url: string, children: readonly unknown[], key: unknown) => unknown {
  return (url, children, key) => {
    if (!url.startsWith(BROWSER_REF_SCHEME)) return undefined
    const first = children[0]
    return renderSentCapsule(runtime, createElement, url, typeof first === 'string' ? first : undefined, key)
  }
}

/**
 * Load the production feature into the host. Returns the runtime so the caller
 * (and unit tests) can drive/inspect it; also exposes the submission seam.
 */
export function apply(ctx: HostContext, config: AssemblyConfig = {}): ProductionRuntime {
  ensureDockStyles()
  const locale = ctx.get('locale') as { register(namespace: string, copy: Readonly<Record<string, ReferenceLabels>>): void | (() => void) } | undefined
  if (typeof locale?.register === 'function') ctx.effect(() => locale.register(REFERENCE_LOCALE, referenceCopy), 'ui-browser-reference: copy')
  // Functions cannot come from the YAML config block, so L01 publishes them as
  // a scope service; explicit config (tests / programmatic wiring) wins.
  const deps = ctx.get('browserReferenceDeps') as BrowserReferenceDeps | undefined
  const hostInputFor = config.hostInputFor ?? deps?.hostInputFor
  const admitAsset = config.admitAsset ?? deps?.admitAsset
  const elementFactory: HostElementFactory = config.createElement ?? deps?.createElement
    ?? ((tag, props, ...children) => ({ tag, props, children }))
  const baseUrl = config.baseUrl ?? deps?.baseUrl
  // Only the delivery READ is session-cancellable. Resetting that signal on a
  // conversation switch must not abort a user action already accepted by the
  // server (remove/reveal/export): the action can succeed remotely while its
  // aborted response looks like a local failure.
  const pollingCancellation = createCancellationSource()
  const operationCancellation = createCancellationSource()
  const cancellation: CancellationSource = {
    signal: () => pollingCancellation.signal(),
    reset: () => { pollingCancellation.reset() },
    abort: () => { pollingCancellation.abort(); operationCancellation.abort() },
  }
  const clientOptions = { ...(baseUrl === undefined ? {} : { baseUrl }) }
  const pollingHttp = createReferenceHttpClient({
    ...clientOptions,
    request: requestOrDefault(config, () => pollingCancellation.signal()),
  })
  const operationHttp = createReferenceHttpClient({
    ...clientOptions,
    request: requestOrDefault(config, () => operationCancellation.signal()),
  })
  const http: ReferenceHttpClient = { ...operationHttp, deliveries: pollingHttp.deliveries }
  const runtime = createProductionRuntime({
    http,
    storage: storageOrDefault(config),
    initialSessionId: config.initialSessionId ?? '',
    cancellation,
    hostInputFor: hostInputFor ?? (() => ({
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }),
      insertText: () => true,
      persistDraft: () => {},
      readText: () => '',
    })),
    ...(admitAsset === undefined ? {} : { admitAsset }),
    ...(config.pollIntervalMs === undefined ? {} : { pollIntervalMs: config.pollIntervalMs }),
    ...(config.scheduler === undefined ? {} : { scheduler: config.scheduler }),
    ...(config.textPosition === undefined ? {} : { textPosition: config.textPosition }),
  })

  const cardComponent = createLiveCardDockComponent(runtime, elementFactory)
  const replyComponent = createReplyLinkComponent(runtime, elementFactory)

  // Divert only `dsh-browser-ref:` markdown destinations to the dedicated
  // button; the global hook is optional so old messages / builds without this
  // plugin keep their exact previous rendering.
  const globalHost = globalThis as unknown as Record<string, unknown>
  const browserRefRenderer = createBrowserRefRenderer(runtime, elementFactory)
  globalHost[BROWSER_REF_RENDERER_GLOBAL] = browserRefRenderer
  ctx.effect(() => () => {
    if (globalHost[BROWSER_REF_RENDERER_GLOBAL] === browserRefRenderer) {
      delete globalHost.__DSH_BROWSER_REF_RENDERER__
    }
  }, 'ui-browser-reference: markdown link renderer')

  // The deployed markdown renderer predates the optional hook above. A
  // document-level bridge is what makes `dsh-browser-ref:` links clickable in
  // the installed desktop without downgrading its frontend bundle.
  const replyLinkBridge = installReplyLinkBridge({
    isAvailable: uri => runtime.revealer.linkSpec(uri).available,
    activate: (uri) => { void runtime.activateUri(uri) },
    mountCard: (uri, anchor) => {
      const card = renderSentCapsule(runtime, elementFactory, uri, anchor.textContent ?? undefined, undefined, anchor)
      if (card === null) return undefined
      const container = anchor.ownerDocument.createElement('span')
      anchor.ownerDocument.body.append(container)
      const root = createRoot(container)
      root.render(card as Parameters<typeof root.render>[0])
      return () => { root.unmount(); container.remove() }
    },
  })
  globalHost[REPLY_LINK_BRIDGE_GLOBAL] = replyLinkBridge
  ctx.effect(() => () => {
    if (globalHost[REPLY_LINK_BRIDGE_GLOBAL] === replyLinkBridge) {
      delete globalHost.__DSH_BROWSER_REF_LINK_BRIDGE__
    }
    replyLinkBridge.dispose()
  }, 'ui-browser-reference: reply link bridge')

  /**
   * Prefer the Session standard kit over stale owner snapshots.
   */
  const dockComponent = (props: unknown): unknown => {
    const face = props as {
      readonly sessionId?: string
      readonly session?: { readonly sessionId?: string }
      readonly input?: { readonly draft?: string }
      readonly useInput?: (
        selector: (state: { readonly draft?: string }) => { readonly draft?: string },
      ) => { readonly draft?: string }
    } | undefined
    const input = face?.useInput === undefined ? undefined : face.useInput(value => value)
    // Delegated by call rather than through an element so the seat renders the
    // dock itself: one React boundary, same hook order on every render.
    const dockProps = {
      ...(props as Readonly<Record<string, unknown>>),
      session: { sessionId: face?.sessionId ?? face?.session?.sessionId ?? '' },
      input: { draft: input?.draft ?? face?.input?.draft ?? '' },
    }
    config.onDockProps?.(dockProps)
    return cardComponent(dockProps)
  }
  ctx.slots.inject('conversation.input.dock', function* () {
    yield ctx.slots.register({
      name: 'conversation.input.dock', id: 'dsh-browser-reference', priority: 50,
      // The dictionary rides the same namespace `apply` registers with the host
      // locale service, so the rail's copy follows the active language.
      locale: REFERENCE_LOCALE,
      // `hooks.dockCards` becomes the host-bound selector hook.
      inject: (sessionId?: string) => {
        const owner = referenceOwnerKey(sessionId ?? '')
        return {
          hooks: { dockCards: { getSnapshot: () => runtime.snapshot(owner), subscribe: (listener: () => void) => runtime.subscribe(listener) } },
        }
      },
    }, dockComponent)
  })
  ctx.slots.inject('conversation.user.text.node', function* () {
    yield ctx.slots.register({
      name: 'conversation.user.text.node', key: 'browser-ref', priority: 100,
      inject: () => ({ hooks: { sourceReferences: {
        getSnapshot: () => runtime.snapshot(), subscribe: (listener: () => void) => runtime.subscribe(listener),
      } } }),
    }, replyComponent)
  })
  ctx.slots.inject('shell.overlay', function* () {
    yield ctx.slots.register({
      name: 'shell.overlay', id: 'dsh-browser-reference-feedback',
      inject: () => ({ hooks: { referenceFeedback: {
        getSnapshot: () => runtime.snapshot(), subscribe: (listener: () => void) => runtime.subscribe(listener),
      } } }),
    }, (props: { readonly useReferenceFeedback?: (selector: (value: DockSnapshot) => DockSnapshot) => DockSnapshot }) => {
      const view = props.useReferenceFeedback?.(value => value) ?? runtime.snapshot()
      return element(ReferenceFeedback, view.reveal === undefined ? {} : { notice: view.reveal })
    })
  })

  // The delivery pump must start **before every optional integration**. The old order put it last, so if any later
  // step (optional `uiConversation.userText` registration, etc.) threw, the dock was already rendered and the
  // session bound, but polling never started: the symptom was “reference cards never appear and sending stays
  // disabled”, while the outer try/catch swallowed it into a silent failure.
  runtime.start()
  ctx.effect(() => () => { runtime.dispose() }, 'ui-browser-reference: production runtime')

  const sourceRule = createBrowserSourceRule(referenceId => runtime.referenceDetail(referenceId) !== undefined)
  const textOwner = ctx.get('uiConversation') as {
    readonly userText?: { register(rule: typeof sourceRule): () => void }
  } | undefined
  if (textOwner?.userText !== undefined) {
    try {
      ctx.effect(() => textOwner.userText?.register(sourceRule), 'ui-browser-reference: source text rule')
    } catch {
      // Text-source highlighting is an optional display enhancement: registration failure must not break reference delivery.
    }
  }
  return runtime
}
