# Native Views Protocol v1

This document specifies `DesktopNativeViews` (`protocolVersion: 1`), the optional host protocol for main-owned sandboxed native sidebar views (`WebContentsView` or equivalent) that replace DOM `<webview>` tags.

Primary references:
- `src/types.ts` (`DesktopNativeViews`, `DesktopNativeLease`, `SidebarNativeSlot`, `DesktopNativeState`)
- `src/compat/host-features.ts` (`nativeViews`)
- `src/compat/protocol-probes.ts` (`probeHostProtocols`)
- `src/client/electron/NativeViewPage.ts`, `src/client/index.ts`
- `desktop-bridge/native-guests.mjs`
- `dev-docs/pr64-native-views.md`

## 1. Discovery and Companion Host Requirements

### Protocol Discovery

`nativeViews(scope)` (`src/compat/host-features.ts`) checks three locations in order and accepts the object only when `protocolVersion === 1`:
1. `scope.browser?.nativeViews`
2. `scope.dshDesktop?.browser?.nativeViews`
3. `scope.nativeViews`

In the client entry (`src/client/index.ts`), `nativeViews(desktop)` is evaluated after `desktopBrowserBridge()` succeeds. When present, the client **always** selects `createNativePage` (`NativeViewPage`) and never falls back to DOM `<webview>` or an external browser.

### Required Companion Sidebar Host Method

Advertising `nativeViews` protocol 1 requires the Sidebar host (`ctx.sidebarRight`) to provide:

```ts
nativeSlot?(
  session: SessionId,
  tab: TabId,
  address: string,
  viewport: string,
  signal: AbortSignal,
): Promise<SidebarNativeSlot>
```

If `nativeViews` is advertised but `sidebarRight.nativeSlot` is `undefined`, `NativeViewPage` throws an error with `code: 'BROWSER_NATIVE_SURFACE_UNAVAILABLE'` (`src/client/index.ts`).

Runtime compatibility facts MUST NOT infer that companion from the renderer implementation. The client publishes the live method names as `__dshBuiltinBrowser.companionMethods`; the desktop bridge observes that names-only list and republishes it in its endpoint as `sidebarCompanion: { protocolVersion: 1, methods }`. Backend fact collection treats a missing declaration as unknown, a declared list without `nativeSlot` as unavailable, and never carries callable objects across the endpoint.

## 2. `DesktopNativeViews` Surface (Required vs Optional)

```ts
export type DesktopNativeLease = Branded<'DesktopNativeLease'>
export type SidebarNativeSlot = Branded<'SidebarNativeSlot'>

export interface DesktopNativeState {
  readonly stage: 'attached' | 'document' | 'closed' | 'failed'
  readonly generation: string
  readonly frameId?: string
  readonly loaderId?: string
  readonly code?: string
}

export interface DesktopNativeViews {
  readonly protocolVersion: 1
  readonly persistentSession?: true
  acquire(scope: string, workspace: string, persistent?: boolean): Promise<{ readonly lease: DesktopNativeLease }>
  attach(lease: DesktopNativeLease, slot: SidebarNativeSlot): Promise<void>
  command(lease: DesktopNativeLease, method: string, params?: object): Promise<object>
  onState(lease: DesktopNativeLease, listener: (state: DesktopNativeState) => void): () => void
  release(lease: DesktopNativeLease): Promise<void>
}
```

### Required Members

| Member | Kind | Contract |
| --- | --- | --- |
| `protocolVersion` | Property (`1`) | Must be strictly `1`. |
| `acquire(scope, workspace, persistent?)` | Method | Allocates a main-owned sandboxed native view for canonical `scope` and `workspace` (`cwd:<path>` or `session:<id>`), returning `{ lease }`. |
| `attach(lease, slot)` | Method | Binds the acquired `lease` to the admitted `SidebarNativeSlot`. Host validates renderer identity, Session admission, matching slot, and live lease. |
| `command(lease, method, params?)` | Method | Executes an allowlisted CDP command against the leased native view. Host rejects disallowed commands and stale document generations before CDP dispatch. |
| `onState(lease, listener)` | Method | Subscribes to `DesktopNativeState` transitions for `lease`. Returns an unsubscribe function `() => void`. |
| `release(lease)` | Method | Detaches ownership and revokes `lease` immediately, publishes `closed`, and resolves once that logical release is complete. Physical renderer teardown continues in the background and must not gate logical recovery; its failures are host diagnostics. Must be idempotent. |

### Optional Members

| Member | Kind | Contract |
| --- | --- | --- |
| `persistentSession` | Property (`true`) | When strictly `true`, `NativeViewPage` calls `native.acquire(scope, workspace, true)`; otherwise it calls `native.acquire(scope, workspace)`. |

## 3. Canonical `scope` Address Format

`NativeViewPage` constructs `scope` using `tabWireId({ owner, session: 'sidebar', tab })` (`src/browser/handles.ts`):

```text
dsh-tab:v1:<encodeURIComponent(JSON.stringify([owner, "sidebar", tab]))>
```

Security boundary (`dev-docs/pr64-native-views.md`):
- Canonical addresses identify views but **never** grant access by themselves.
- The host must independently enforce primary-frame IPC authentication, Session admission, a matching admitted Sidebar slot, and a live lease.
- Sandboxed native views must run with context isolation, no Node integration, web security enabled, and `webviewTag: false`.

## 4. State Machine and Event Semantics (`DesktopNativeState`)

`NativeViewPage` subscribes to `native.onState(lease, listener)` **before** calling `native.attach(lease, slot)` (or `childTabs.adopt(...)` for adopted children) so no early state transition is missed.

| `event.stage` | Required Fields | Plugin Behavior (`NativeViewPage.observe`) |
| --- | --- | --- |
| `'attached'` | `generation` | Aborts any prior document overlay lifetime, sets carrier state to `{ stage: 'guest', guestId: lease, generation }`, sets frame `{ loading: true, documentReady: false }`. |
| `'document'` | `generation`, `frameId`, `loaderId` | If `frameId` or `loaderId` is missing/empty, stays in `guest` stage (`loading: true`). When both are present, plugin verifies the document by calling `Runtime.evaluate` (`({url:location.href,title:document.title})`) and `Page.getNavigationHistory`. If `lease`, `revision`, and `generation` still match: transitions carrier to `{ stage: 'ready', guestId: lease, generation, frameId, loaderId }`, updates frame state (`address: 'observed'`, `loading: false`, `documentReady: true`, `canGoBack`, `canGoForward`), persists address checkpoint, and installs the reference overlay via `Runtime.evaluate`. |
| `'closed'` | `generation`, optional `code` | Tears down attachment/lease and fails the frame with `event.code ?? 'BROWSER_GUEST_CLOSED'`. |
| `'failed'` | `generation`, optional `code` | Tears down attachment/lease and fails the frame with `event.code ?? 'BROWSER_GUEST_CLOSED'`. |

Same-document navigations (fragment / History API) may emit a `'document'` event preserving the committed `generation`/`frameId`/`loaderId`; `NativeViewPage` refreshes address/history and restarts reference overlay polling (`dev-docs/pr64-native-views.md`).

For adopted native child tabs (`childTabs` protocol 2), an observed URL of `'about:blank'` is accepted as a ready document (`target.kind = 'blank'`, `documentReady: true`) without requiring an HTTP(S) URL (`src/client/electron/NativeViewPage.ts`).

## 5. CDP Commands Issued Through `command(lease, method, params)`

`NativeViewPage` calls the following CDP methods directly from the renderer adapter:

| Method | Parameters | Purpose |
| --- | --- | --- |
| `Page.navigate` | `{ url: string }` | Navigate top-level page (skipped for adopted native children). |
| `Page.reload` | none | Reload current document when a lease is active. |
| `Page.getNavigationHistory` | none | Read `{ currentIndex, entries: { id: number }[] }` for back/forward state and history navigation. |
| `Page.navigateToHistoryEntry` | `{ entryId: number }` | Implement `goBack()` and `goForward()`. |
| `Runtime.evaluate` | `{ expression: string, returnByValue: true, awaitPromise?: true }` | Observe `{ url, title }` on `'document'` events and drive the reference overlay. |
| `Runtime.terminateExecution` | none | Recovery control plane. It is admitted before document acknowledgement, is not generation-bound, and is not serialized behind the page execution it interrupts. |

Ordinary native commands remain serialized per lease until their underlying debugger effect settles, even when the caller-visible command has already timed out; a late page effect must not overtake recovery or a later operation. On the main-process side, the host's CDP allowlist additionally supports `Storage.setCookies` translated to `Network.setCookies` on the native guest's debugger session for scoped auth restoration (denying cross-workspace browser-context selectors and malformed envelopes; `dev-docs/pr64-native-views.md`).

## 6. Main-Extension Scoped Guest Capability (`browserGuests`)

When a desktop host integrates with `desktop-bridge/plugin-browser-bridge.js`, main extensions do not receive raw `WebContents` objects or numeric `webContentsId`s. Instead, `desktop-bridge/native-guests.mjs` consumes a scoped capability object with four methods:

- `snapshot()`: returns active native guest records `{ lease, scope, url, title, state }`.
- `command(scope, lease, method, params)`: sends a scoped CDP command.
- `fetch(scope, lease, url, signal)`: performs a scoped fetch within the guest's session.
- `release(scope, lease)`: logically revokes the guest lease; physical teardown is asynchronous.

## 7. Lease Revocation, Retries, and Error Semantics

### Host Revocation Triggers

Per `dev-docs/pr64-native-views.md`, slots revoke on root disposal, and native leases revoke on:
- renderer reload or crash
- guest crash or close
- Session close
- explicit `release(lease)`

### Plugin Error Codes and Retry Rules (`NativeViewPage`)

| Error Code | Trigger | Plugin Behavior |
| --- | --- | --- |
| `BROWSER_HANDLE_STALE` | Scope still held by a superseded release/attempt, or `adopt()` returned a mismatched `(child, lease)`. | During `initialize()`, retried **once** after waiting for superseded attempts (bounded by `STALE_ATTEMPT_GRACE_MS = 5000` ms) and draining pending `release()` promises. Fails if still stale. |
| `BROWSER_NATIVE_SURFACE_UNAVAILABLE` | `sidebarRight.nativeSlot` is absent, or an uncoded error occurs during native operations. | Published as frame error; never falls back to DOM `<webview>` or external browser. |
| `BROWSER_OWNER_UNKNOWN` | `options.tabId` is `undefined` when initializing. | Fails initialization immediately. |
| `BROWSER_DOCUMENT_UNACKNOWLEDGED` | Observed URL fails `parseBrowserAddress` (and is not an adopted child's `about:blank`), or `Runtime.evaluate` returns `exceptionDetails`. | Fails the active document observation. |
| `BROWSER_GUEST_CLOSED` | `command()` called without an active lease, or `'closed'`/`'failed'` event arrived without `event.code`. | Releases attachment and transitions carrier to `'failed'`. |
| `BROWSER_NATIVE_CHILD_UNAVAILABLE` | Child adoption attempted without `NativeChildPresentation` wired. | Fails initialization immediately. |

Failed native tabs keep their mounted presentation identity so `reload()` or a subsequent `loadUrl()` can reacquire a fresh lease without remounting the DOM container.

[Back to Protocol Index](README.md) · [Previous: Desktop Bridge Protocol v1](desktop-bridge-v1.md) · [Next: Child Tabs Protocol v1/v2](child-tabs.md)
