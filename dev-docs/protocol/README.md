# Community Desktop Shell Protocol Specification

This directory specifies the host-facing protocols implemented or probed by `dsh-builtin-browser` so community desktop shells and custom DeepSeek Harness (DSH) hosts can integrate cleanly without relying on host-specific patches or version-string branching.

Every requirement in these documents is grounded in the current repository types, probes, and adapters. Where a layer is still in shadow mode (such as the L1/L2 compatibility compiler), that boundary is stated explicitly.

## Design Rules

- **Probe capabilities, never version strings.** Host lines do not share version semantics (`src/compat/host-features.ts`). Version strings are recorded as diagnostic evidence only (`HostProfile.version`), never as capability branches.
- **No automatic patching of third-party shells.** Unrecognized or community desktop shells are classified as `third-party-shell` with `patch.allowed = false` and `patch.reasonCode = 'host-third-party-readonly'` (`src/browser-electron/desktop-shell.ts`, `src/compat/host-profile.ts`). A community shell opts into sidebar capabilities by implementing the protocols below directly.
- **Fail closed and keep fallbacks explicit.** `unknown` is never treated as `available`. Unsupported operations report stable machine error codes rather than silently spawning a replacement carrier or degrading a `native-opener` request into URL dispatch.
- **Addresses are not credentials.** Canonical handles (`dsh-tab:v1:...`, `dsh-session:v1:...`) identify ownership scope; the host still enforces primary-frame IPC authentication, Session admission, slot binding, and live leases.

## Protocol Surfaces in This Repo

Implementers should distinguish three layers that exist in `dsh-browser`:

1. **Renderer-facing Desktop Bridge (`window.dshDesktop`, `protocolVersion: 1`)** — Origin-scoped preload API consumed by the browser sidebar client (`src/types.ts`, `src/compat/host-features.ts`).
2. **Optional Renderer Sub-protocols on `window.dshDesktop.browser`** —
   - `nativeViews` (`protocolVersion: 1`): Main-owned sandboxed native views (`DesktopNativeViews`).
   - `childTabs` (`protocolVersion: 1` or `2`): Structured URL-only child requests (`DesktopBrowserChildTabs`) or native WindowProxy child adoption (`DesktopNativeChildTabs`).
3. **Node-side Loopback TCP Bridge (`protocol: 4`)** — Loopback socket published at `$DSH_HOME/dsh-builtin-browser-bridge.json` (`desktop-bridge/plugin-browser-bridge.js`, `src/browser-electron/bridge-connection.ts`) that connects the Node plugin process to the desktop main process for CDP and sidebar operations.

In addition, the renderer client feature-detects optional Cordis `sidebarRight` host methods (`nativeSlot`, `openReservedTab`, `navigateTabIn`, `closeIn`) and publishes `sidebarBrowserInitialization` (`protocolVersion: 1`, `src/client/browser/initialization.ts`).

## Specification Index

| Document | Scope | Primary Source References |
| --- | --- | --- |
| [Desktop Bridge Protocol v1](desktop-bridge-v1.md) | `window.dshDesktop` v1 detection, required/optional `DesktopBrowserBridge` methods, workspace identity, error semantics, and relationship to the Node loopback bridge (protocol 4). | `src/types.ts`, `src/compat/host-features.ts`, `src/client/electron/ElectronWebViewImpl.ts`, `src/client/electron/workspace.ts`, `src/bridge-compatibility.ts` |
| [Native Views Protocol v1](native-views-v1.md) | `DesktopNativeViews` v1 discovery, companion `sidebarRight.nativeSlot`, canonical `scope` handles, `DesktopNativeState` lifecycle, CDP commands, main-extension `browserGuests` capability, and retry/error rules. | `src/types.ts`, `src/client/electron/NativeViewPage.ts`, `desktop-bridge/native-guests.mjs`, `dev-docs/pr64-native-views.md` |
| [Child Tabs Protocol v1/v2 and Lifecycle](child-tabs.md) | `childTabs` v1 (`url-only`) vs v2 (`native-opener`), companion `sidebarRight.openReservedTab`, end-to-end child-tab lifecycle, adoption/expiry/revocation, and Web iframe guest comparison. | `src/types.ts`, `src/client/browser/child-tabs.ts`, `src/client/electron/NativeChildPresentation.ts`, `src/client/electron/NativeViewPage.ts`, `docs/child-tabs.md`, `dev-docs/pr64-native-children.md` |
| [Conformance, Evidence, and CompatReport](conformance-and-compat-report.md) | L1/L2 compatibility pipeline, `EvidenceRef` expectations, capability-to-decision matrix, `CompatReport` schema and redaction, error taxonomy, and how community shells can validate conformance. | `src/compat/contracts.ts`, `src/compat/protocol-probes.ts`, `src/compat/carrier-facts.ts`, `src/compat/decision-compiler.ts`, `src/compat/report.ts`, `src/compat/error-codes.ts`, `dev-docs/architecture/compat-contract.md` |

[Documentation Index](../../docs/README.md) · [Compat Contract Architecture](../architecture/compat-contract.md) · [Architecture](../architecture.md)
