# Child Tabs Protocol v1/v2 and Child-Tab Lifecycle

This document specifies how child-tab requests (`window.open`, `target="_blank"`, named targets, form submissions) are handled across Desktop `childTabs` protocol v1, Desktop `childTabs` protocol v2, legacy `onOpenRequested`, and Web isolated iframes.

Primary references:
- `src/types.ts` (`BrowserChildTabRequest`, `BrowserChildTabResult`, `DesktopBrowserChildTabs`, `DesktopNativeChild`, `DesktopNativeChildTabs`)
- `src/compat/host-features.ts` (`urlChildTabs`, `nativeChildTabs`)
- `src/client/browser/child-tabs.ts` (`dispatchChildTab`)
- `src/client/electron/NativeChildPresentation.ts`, `src/client/electron/NativeViewPage.ts`, `src/client/electron/ElectronWebViewImpl.ts`, `src/client/index.ts`
- `src/client/view/IframePresentation.ts`
- `docs/child-tabs.md`, `dev-docs/pr64-native-children.md`

## 1. Protocol Modes Overview

Child tabs always belong to the originating conversation/Session. A host must never open a separate system `BrowserWindow` for a child tab and must never replace the opener page to simulate a child tab.

| Surface | Detection | Supported Semantics | `carrier-facts` `childTabs` Status |
| --- | --- | --- | --- |
| `childTabs` protocol 2 (`DesktopNativeChildTabs`) | `bridge.childTabs?.protocolVersion === 2` (plus `sidebarRight.openReservedTab`) | True native child adoption (`mode: 'native-opener'`): Chromium-created `webContents` adopted into a reserved tab in the same Sidebar, preserving `window.opener`, named-target reuse, form POSTs, and `window.close()`. | `available` |
| `childTabs` protocol 1 (`DesktopBrowserChildTabs`) | `bridge.childTabs?.protocolVersion === 1` | Structured URL-only dispatch (`mode: 'url-only'`). Explicitly rejects `mode: 'native-opener'` with `BROWSER_NATIVE_CHILD_UNAVAILABLE`. | `degraded` (`limitations: ['url-only', 'no-native-opener']`) |
| Legacy `onOpenRequested` | `bridge.childTabs` absent (or unrecognized version) | Unstructured URL-only callback `(url: string) => void`. No opener/WindowProxy guarantee. | `unavailable` (when bridge present without `childTabs`) |
| Web isolated iframe | No `window.dshDesktop` | Authenticated `postMessage` (`type: 'dsh.browser.guest.child.request'`, `origin === 'null'`, matching `source` and `loadId`, monotonic `requestId`). URL-only for HTTP(S) links/GET forms; `native-opener` reports `BROWSER_NATIVE_CHILD_UNAVAILABLE`. | N/A (`webPanel` is `unavailable` for `childTabs`) |

## 2. Protocol v1: Structured URL-Only (`DesktopBrowserChildTabs`)

```ts
export interface BrowserChildTabRequest {
  readonly mode: 'url-only' | 'native-opener'
  readonly url: string
}

export type BrowserChildTabResult =
  | { readonly status: 'url-only-dispatched' }
  | {
      readonly status: 'unsupported'
      readonly code:
        | 'BROWSER_NATIVE_CHILD_UNAVAILABLE'
        | 'invalid-child-url'
        | 'guest-disposed'
        | 'sidebar-tab-dispatch-failed'
    }

export interface DesktopBrowserChildTabs {
  readonly protocolVersion: 1
  onRequested(
    lease: DesktopBrowserLeaseId,
    listener: (request: BrowserChildTabRequest) => BrowserChildTabResult,
  ): () => void
}
```

### Required Semantics (v1)

- `protocolVersion` MUST be strictly `1`.
- `onRequested(lease, listener)` subscribes for the lifetime of `lease` and returns an unsubscribe function `() => void`.
- **Synchronous decision contract**: For `mode: 'native-opener'`, the host MUST wait for the listener's return value; denial MUST NEVER create a window or navigate the opener.
- **No silent downgrade**: `dispatchChildTab()` (`src/client/browser/child-tabs.ts`) evaluates requests strictly in this order:
  1. If guest is disposed (`!alive`): returns `{ status: 'unsupported', code: 'guest-disposed' }`.
  2. If `request.mode !== 'url-only'`: returns `{ status: 'unsupported', code: 'BROWSER_NATIVE_CHILD_UNAVAILABLE' }`. (Also sets frame error `{ code: 'browser-capability-unavailable', description: 'BROWSER_NATIVE_CHILD_UNAVAILABLE' }` in `ElectronWebViewImpl` without navigating the opener.)
  3. If `request.url` is not a valid HTTP(S) URL accepted by `parseBrowserAddress(url, applicationOrigin)` (for example `""`, `about:blank`, `javascript:...`, `file:...`, `applicationOrigin`, or URLs with embedded credentials like `https://user:pass@host/`): returns `{ status: 'unsupported', code: 'invalid-child-url' }`.
  4. Calls `openRequested(parsed.target.url)`. If that throws, returns `{ status: 'unsupported', code: 'sidebar-tab-dispatch-failed' }`.
  5. Otherwise returns `{ status: 'url-only-dispatched' }`.

## 3. Protocol v2: Native Opener Child Tabs (`DesktopNativeChildTabs`)

```ts
export interface DesktopNativeChild {
  readonly request: string
  readonly opener: string
  readonly child: string
  readonly lease: DesktopNativeLease
  readonly target: string
  readonly url: string
  readonly disposition: string
}

export interface DesktopNativeChildTabs {
  readonly protocolVersion: 2
  registerOwner(parent: string, slot: SidebarNativeSlot): Promise<() => void>
  onCreated(parent: string, listener: (child: DesktopNativeChild) => void): () => void
  onClosed(parent: string, listener: (child: DesktopNativeChild) => void): () => void
  adopt(request: string, slot: SidebarNativeSlot): Promise<{ child: string; lease: DesktopNativeLease }>
}
```

### Required Members (v2)

| Member | Kind | Contract |
| --- | --- | --- |
| `protocolVersion` | Property (`2`) | Must be strictly `2`. |
| `registerOwner(parent, slot)` | Method | Registers an attached parent native view (`parent` is its canonical `dsh-tab:v1:...` scope) and its `SidebarNativeSlot` as an admitted opener. Returns a release function `() => void` called on parent detach/disposal. |
| `onCreated(parent, listener)` | Method | Emits the full `DesktopNativeChild` record when Chromium creates a child webContents for `parent`. Returns an unsubscribe function `() => void`. |
| `onClosed(parent, listener)` | Method | Emits the full `DesktopNativeChild` record when an owned child closes or is revoked. Returns an unsubscribe function `() => void`. |
| `adopt(request, slot)` | Method | Attaches the main-owned child webContents identified by `request` to the child's `SidebarNativeSlot`, returning `{ child, lease }`. Must not replay/navigate by URL. |

### Companion Sidebar Host Requirements (v2)

In `src/client/index.ts`, `NativeChildPresentation` is constructed **only** when both `nativeChildTabs(desktop)` (`protocolVersion: 2`) AND `sidebarRight.openReservedTab` are present:

```ts
openReservedTab?(session: SessionId, kind: string, tab: TabId): boolean
closeIn(session: SessionId, tab: TabId): void
```

If `openReservedTab` is absent on `sidebarRight`, the plugin does not activate protocol 2 child adoption even if `bridge.childTabs.protocolVersion === 2` is exposed.

The same rule applies to backend compatibility facts: `childTabs` protocol 2 is not `available` unless the host-published `sidebarCompanion.methods` declaration includes `openReservedTab`. No declaration means `unknown`; an explicit declaration without the method means `unavailable`.

## 4. End-to-End Child-Tab Lifecycle (Protocol v2)

```text
Parent NativeViewPage                Host Main (DesktopNativeChildTabs)          Child NativeViewPage
        │                                          │                                      │
        ├─ nativeViews.attach(parentLease, slot) ─►│                                      │
        ├─ onCreated(parentScope) / onClosed(...) ─►│                                      │
        ├─ registerOwner(parentScope, slot) ──────►│                                      │
        │                                          │                                      │
        │        [Guest calls window.open / form POST / target="_blank"]                  │
        │                                          ├─ setWindowOpenHandler -> allow       │
        │                                          ├─ new WebContentsView(options)        │
        │                                          │  (adopts options.webContents;        │
        │                                          │   no BrowserWindow, no URL replay)   │
        │◄──── onCreated(parentScope, child) ──────┤  (issues request, child, lease)      │
        │                                          │                                      │
        ├─ validate child.opener === parentScope   │                                      │
        ├─ validate readTabHandle(child.child)     │                                      │
        │  matches (owner, session), not duplicate │                                      │
        ├─ store child record in Map<tabId, child> │                                      │
        ├─ sidebarRight.openReservedTab(tabId) ────┼─────────────────────────────────────►│
        │                                          │                                      ├─ mount(viewport)
        │                                          │                                      ├─ sidebarRight.nativeSlot(...)
        │                                          │                                      ├─ reuse child.lease (no acquire!)
        │                                          │◄─ nativeViews.onState(child.lease) ──┤  (subscribed BEFORE adopt)
        │                                          │◄─ adopt(child.request, childSlot) ───┤
        │                                          ├── { child: scope, lease } ──────────►│
        │                                          │                                      ├─ verify scope & lease match
        │                                          │                                      │  (else BROWSER_HANDLE_STALE)
        │                                          │                                      ├─ skip Page.navigate
        │                                          │                                      ├─ registerOwner(childScope, slot)
        │                                          │◄── DesktopNativeState('document') ───┤  (about:blank allowed -> ready)
        │                                          │                                      │
        │        [Child closes / expires / revoked]│                                      │
        │◄──── onClosed(parentScope, child) ───────┤                                      │
        ├─ match (opener, child, request)          │                                      │
        ├─ remove from Map & sidebarRight.closeIn  ┼─────────────────────────────────────►│ (dispose without navigating opener)
```

### Lifecycle Invariants (`src/client/electron/NativeChildPresentation.ts`, `NativeViewPage.ts`, `dev-docs/pr64-native-children.md`)

1. **Opener admission**: Main admits an opener only after its canonical tab and native slot are attached.
2. **Record before open**: `NativeChildPresentation` records `DesktopNativeChild` in its map **before** calling `sidebarRight.openReservedTab(...)`, so `createNativePage` sees `children.child(tabId)` immediately and attaches `adoption: { url: child.url, acknowledge }`. If `openReservedTab` returns `false`, the plugin removes the pending entry.
3. **Subscribe before adopt**: The child `NativeViewPage` subscribes to `nativeViews.onState(child.lease, ...)` before calling `childTabs.adopt(child.request, slot)` and does not call `nativeViews.acquire()` or `Page.navigate`.
4. **Adoption verification**: `adopt(request, slot)` must require the original renderer, the parent's live admission, and the child-specific slot. Same-slot retries are idempotent; a foreign slot, foreign renderer, or ended request must be rejected. If `adopted.child !== scope || adopted.lease !== lease`, `NativeViewPage` throws `BROWSER_HANDLE_STALE`.
5. **Unadopted expiry**: Main closes unadopted children after **10 seconds** (`dev-docs/pr64-native-children.md`).
6. **Nested children**: Once adopted and attached, the child tab itself calls `listen(childScope)` and `registerOwner(childScope, slot)`, allowing grandchildren under the same Session.
7. **Blank initial documents**: An adopted child whose initial observed URL is `'about:blank'` is allowed to reach `stage: 'ready'` (`documentReady: true`) without converting `about:blank` to an HTTP URL.
8. **Closure and parent teardown**:
   - Closing a child emits `onClosed(parent, child)` with the full `DesktopNativeChild` record. `NativeChildPresentation` verifies `child.opener === parent`, `owned.has(child.child)`, and matching `child.request`, then calls `sidebarRight.closeIn(session, tabId)` without navigating the opener.
   - When the parent detaches or disposes, `NativeChildPresentation`'s unsubscribe callback stops `onCreated` immediately and releases `registerOwner`, while keeping `onClosed` active until all currently owned children close.
   - Parent disposal, owner reload, guest destruction, and slot revocation revoke child leases in main. Named-target reuse remains Chromium-owned.

## 5. Web Iframe Guest Child-Tab Contract (Reference Comparison)

Outside a desktop shell (`window.dshDesktop` absent), the Web isolated iframe (`src/client/view/IframePresentation.ts`) uses `window.postMessage` with strict authentication:
- Message shape: `{ type: 'dsh.browser.guest.child.request', loadId: number, requestId: number, mode: 'url-only' | 'native-opener', url: string }`.
- Parent accepts messages only when `event.source === iframe.contentWindow`, `event.origin === 'null'` (opaque sandbox), `data.loadId` matches the current load identity, and `data.requestId` is strictly greater than the last processed `requestId`.
- Before the parent channel is established, script-initiated opens report `sidebar-tab-owner-not-ready` (`docs/child-tabs.md`).
- Dispatches through the exact same `dispatchChildTab()` rules as Desktop v1: HTTP(S) `url-only` opens a new sidebar tab; `native-opener` reports `BROWSER_NATIVE_CHILD_UNAVAILABLE` without navigating the current iframe.

[Back to Protocol Index](README.md) · [Previous: Native Views Protocol v1](native-views-v1.md) · [Next: Conformance and CompatReport](conformance-and-compat-report.md)
