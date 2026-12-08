# Desktop Bridge Protocol v1

This document specifies the renderer-facing desktop bridge (`window.dshDesktop` protocol version `1`) and its boundary with the Node-side loopback TCP bridge.

Primary references:
- `src/types.ts` (`DesktopBrowserBridge`, `DesktopBrowserReservation`, `DesktopBrowserLeaseId`, `DesktopBrowserOpenRequest`)
- `src/compat/host-features.ts` (`desktopBrowserBridge`)
- `src/compat/protocol-probes.ts` (`probeHostProtocols`)
- `src/client/electron/ElectronWebViewImpl.ts`, `src/client/electron/workspace.ts`, `src/client/index.ts`
- `src/bridge-compatibility.ts`, `src/browser-electron/bridge-connection.ts`, `src/browser-electron/desktop-bridge-host.ts`

## 1. Discovery and Detection

The plugin probes the renderer global scope (`globalThis` / `window`) using `desktopBrowserBridge(scope)` (`src/compat/host-features.ts`):

```ts
interface DesktopCarrier {
  readonly protocolVersion?: unknown
  readonly browser?: DesktopBrowserBridge
}
```

Detection rule:
- `scope.dshDesktop` MUST be a non-null object.
- `scope.dshDesktop.protocolVersion` MUST be strictly equal to `1`.
- When both hold, the plugin uses `scope.dshDesktop.browser` as `DesktopBrowserBridge`.
- Otherwise, `desktopBrowserBridge()` returns `undefined` and the client treats the environment as a non-desktop/Web host (mounting `createIframePage` with `keepMounted: false`).

No Electron objects (`ipcRenderer`, `webContents`, `BrowserWindow`) or arbitrary IPC channels may cross this interface.

## 2. `DesktopBrowserBridge` Surface (Required vs Optional)

```ts
export type DesktopBrowserLeaseId = Branded<'DesktopBrowserLeaseId'>

export interface DesktopBrowserReservation {
  readonly lease: DesktopBrowserLeaseId
  readonly partition: string
}

export interface DesktopBrowserBridge {
  readonly persistentSession?: true
  readonly nativeViews?: DesktopNativeViews
  readonly childTabs?: DesktopBrowserChildTabs | DesktopNativeChildTabs
  acquire(workspace: string, persistent?: boolean): Promise<DesktopBrowserReservation>
  release(lease: DesktopBrowserLeaseId): Promise<void>
  onOpenRequested(lease: DesktopBrowserLeaseId, listener: (url: string) => void): () => void
}
```

### Required Members

| Member | Kind | Contract |
| --- | --- | --- |
| `acquire(workspace, persistent?)` | Method | Reserves one guest session for the given `workspace` storage account and returns `{ lease, partition }`. `lease` is a main-issued opaque reservation id; `partition` is the approved process-local storage partition string. |
| `release(lease)` | Method | Detaches ownership and revokes `lease` immediately, then resolves once that logical release is complete. Physical renderer teardown continues in the background and must not gate recovery. Must be safe to call when a mount is aborted mid-bootstrap or during disposal. |
| `onOpenRequested(lease, listener)` | Method | Subscribes to legacy URL-only open requests emitted by the guest for `lease`. Returns an unsubscribe function `() => void`. Used only when `childTabs` protocol 1 is not present on the bridge. Does **not** promise a child `WindowProxy` or opener relationship. |

### Optional Members

| Member | Kind | Contract |
| --- | --- | --- |
| `persistentSession` | Property (`true`) | Opt-in advertisement that the host supports persistent sidebar sessions derived from `DSH_HOME` rather than workspace-scoped memory partitions. When `bridge.persistentSession === true`, `ElectronWebViewImpl` calls `bridge.acquire(workspace, true)`; otherwise it calls `bridge.acquire(workspace)` with one argument. |
| `nativeViews` | Object (`DesktopNativeViews`) | Optional protocol 1 native view API. Probed via `nativeViews(bridge)`. See [Native Views Protocol v1](native-views-v1.md). |
| `childTabs` | Object (`DesktopBrowserChildTabs \| DesktopNativeChildTabs`) | Optional protocol 1 (`url-only`) or protocol 2 (`native-opener`) child-tab API. See [Child Tabs Protocol v1/v2](child-tabs.md). |

## 3. Workspace Identity Convention

When acquiring a guest (for either `<webview>` via `DesktopBrowserBridge.acquire` or native views via `DesktopNativeViews.acquire`), the plugin resolves `workspace` through `browserWorkspace()` (`src/client/electron/workspace.ts`):
- Waits until `workspaces.list` reaches `phase === 'ready'` (abortable via `AbortSignal`).
- If the owning `sessionId` belongs to a workspace, passes `cwd:<workspace.path>`.
- If the session is ungrouped, passes `session:<sessionId>`.

When `persistentSession: true` is advertised, main derives one persistent partition from the resolved `DSH_HOME` (never from a renderer-supplied storage identity), so workspaces under the same `DSH_HOME` share storage while different `DSH_HOME` directories remain isolated (`dev-docs/pr64-native-children.md`).

## 4. Lifecycle and Carrier Selection in `src/client/index.ts`

1. If `desktopBrowserBridge()` returns `undefined`, the client mounts the Web iframe presentation (`createIframePage`) and sets `keepMounted: false`.
2. If `desktopBrowserBridge()` returns a bridge:
   - Tab registration sets `keepMounted: true`.
   - If `nativeViews(desktop)` returns a protocol 1 object, the client selects `createNativePage` (see [Native Views Protocol v1](native-views-v1.md)).
   - Otherwise, the client selects `createElectronPage` (`ElectronWebViewImpl`), which acquires a reservation via `bridge.acquire(...)`, creates the guest `<webview>` element using `reservation.partition`, subscribes to `childTabs.onRequested` (if protocol 1) or `bridge.onOpenRequested`, and releases the lease on detach/crash/dispose.
3. Abort safety: if the attachment `AbortSignal` aborts while `bridge.acquire()` is in flight, the plugin immediately calls `bridge.release(reservation.lease)` and does not present the guest.

## 5. Error Semantics

### Renderer-Side Bootstrap Failures (`ElectronWebViewImpl`)

Failures during bootstrap transition `BrowserCarrierState` (`src/client/browser/BrowserFrame.ts`) to `{ stage: 'failed', reason, detail }` (with `detail` truncated to 2000 chars) and map into the initialization journal (`src/client/browser/initialization.ts`):

| Failure Point | `BrowserCarrierState.reason` | Notes |
| --- | --- | --- |
| `browserWorkspace()` rejects | `'workspace-unavailable'` | Superseded attachments do not publish `failed`. |
| `bridge.acquire()` rejects | `'acquire-failed'` | Guest is not created; UI shows load error. |
| Presentation element creation or `present()` throws | `'guest-bootstrap-failed'` | Guest is dropped and lease released. |
| Guest `render-process-gone` / `destroyed` | Frame error (`loading: false`) | Drops guest and releases lease. |

### Protocol Probe Serialization

`probeHostProtocols(scope)` (`src/compat/protocol-probes.ts`) records:
- When `desktopBrowserBridge(scope)` is present:
  - `protocols.browserBridge = { version: 1, methods: <sorted function names checked from ['acquire', 'release', 'onOpenRequested'] + enumerable keys>, errorCodes: [] }`
  - `EvidenceRef`: `{ source: 'desktop-bridge-probe', confidence: 'probed', detail: 'protocol 1 methods: ...' }`
- When absent:
  - `protocols.browserBridge` is omitted.
  - `EvidenceRef`: `{ source: 'desktop-bridge-probe', confidence: 'absent', detail: 'protocol 1 browser bridge not present' }`

## 6. Relationship to the Node-Side Loopback TCP Bridge (Protocol 4)

The renderer bridge (`window.dshDesktop`, `protocolVersion: 1`) is **distinct** from the Node-side loopback TCP bridge (`desktop-bridge/plugin-browser-bridge.js`, `PROTOCOL = 4`) used by the plugin's Node host process (`DesktopBridgeViewHost` in `src/browser-electron/desktop-bridge-host.ts` and `BridgeConnection` in `src/browser-electron/bridge-connection.ts`).

Key facts for implementers building full automation support (not just manual sidebar rendering):
- **Endpoint file**: `$DSH_HOME/dsh-builtin-browser-bridge.json` containing `{ port, token, pid, updatedAt? }`. A live host refreshes the file every 15 seconds; entries older than `ENDPOINT_STALE_AFTER_MS` (60,000 ms) are treated as stale tombstones.
- **Framing**: First line sent by client is the token; subsequent messages are newline-delimited JSON. Client attaches additive `bridgeRequestId` for concurrent response correlation; servers that ignore it fall back to arrival order.
- **Canonical handles**: Operations take `BrowserSessionWireId` (`dsh-session:v1:<encodeURIComponent(JSON.stringify([owner, session]))>`) or `BrowserTabWireId` (`dsh-tab:v1:<encodeURIComponent(JSON.stringify([owner, session, tab]))>`) (`src/browser/handles.ts`).
- **Operations (`BridgeRequest`)**: `version`, `list`, `collapseSidebar`, `releaseSession`, `ensureSidebar`, `cancelSidebar`, `adoptPage`, `closePage`, `showTab`, `releaseTab`, `download`, `cdp`.
- **Operation deadlines**: `cdp` may carry additive `deadline` (absolute milliseconds since the Unix epoch). The caller owns the operation budget; the bridge uses that deadline plus only a small reply grace for its own command timeout and returns `code: 'BROWSER_CDP_TIMEOUT'`. Clients must wait slightly beyond that reply grace so a structured bridge timeout is not preempted by a raw transport timeout. Older bridges may ignore `deadline`; clients still classify the legacy timeout text as `TimeoutError` so provider quarantine/recovery remains reachable.
- **Recovery control plane**: ordinary page commands are serialized per guest until their underlying effects settle, even after the caller-visible command times out, so a late effect cannot overtake a later operation. `Runtime.terminateExecution` is not serialized behind those commands; it is the interrupt that lets the uncertain command settle, after which the queued recovery probe may run.

- **Shared renderer ownership**: closing one lease never force-crashes its renderer process, because that process can be shared with unrelated pages. Logical lease recovery still completes; a physical close that remains wedged is a host diagnostic rather than a caller-blocking lifecycle state.
- **Version / compatibility errors** (`src/bridge-compatibility.ts`):
  - Responses with `protocol < 4`, missing integer `protocol`, `code: 'BROWSER_BRIDGE_OUTDATED'`, or protocol-mismatch error patterns produce `BridgeVersionError` (`code: 'BROWSER_BRIDGE_VERSION_MISMATCH'`).
  - `DSH_BRIDGE_PACKAGE_UNAVAILABLE` maps to `BridgeVersionError`.
  - `BROWSER_NATIVE_SURFACE_UNAVAILABLE` maps to `NativeSurfaceUnavailableError`.
  - `frame === 'iframe'` in a `list` probe causes `DesktopBridgeViewHost.discover()` to refuse the iframe panel as a CDP carrier.

[Back to Protocol Index](README.md) · [Next: Native Views Protocol v1](native-views-v1.md)
