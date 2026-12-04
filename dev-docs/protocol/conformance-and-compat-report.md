# Conformance, Evidence Expectations, and `CompatReport`

This document describes the read-only compatibility contracts (`src/compat/`), evidence expectations, and how community desktop shells can validate their protocol implementation against the compatibility report and conformance fixtures.

Primary references:
- `src/compat/contracts.ts`, `src/compat/error-codes.ts`, `src/compat/feature-catalog.ts`
- `src/compat/host-profile.ts`, `src/compat/protocol-probes.ts`, `src/compat/carrier-facts.ts`, `src/compat/settings-facts.ts`, `src/compat/collect-facts.ts`
- `src/compat/capability-inventory.ts`, `src/compat/policy-snapshot.ts`, `src/compat/decision-compiler.ts`, `src/compat/report.ts`
- `dev-docs/architecture/compat-contract.md`

## 1. Compatibility Pipeline and Current Status

The compatibility architecture follows one strict dependency direction (`dev-docs/architecture/compat-contract.md`):

```text
contracts -> facts (L1) -> decisions (L2) -> report/projection -> SessionAuthority/CarrierPort -> tools/UI
```

Current status in this repository:
- **L1 (`collectCompatibilityFacts`)** is read-only: it collects `HostProfile`, `ProtocolFacts`, `SettingsFacts`, and `CarrierCapabilityFact`s without launching a browser, writing host patches, creating/repairing settings, or triggering provisioning.
- **L2 (`compileCapabilityInventory`, `compilePolicySnapshot`, `compileCompatibilityDecisions`, `compileCompatReport`)** is currently in **shadow mode**: it compiles immutable facts and policy gates into per-feature `CompatibilityDecision`s and a JSON-safe `CompatReport` without yet altering runtime tool registration or provider selection.

Community shells should target these contracts directly because they define the canonical schema (`dsh.browser.compat/v1`, `dsh.browser.policy/v1`) for capability reporting and future conformance gating.

## 2. Evidence Expectations (`EvidenceRef`)

Every host classification, protocol probe, carrier capability fact, and feature decision carries structured evidence (`src/compat/contracts.ts`):

```ts
export type SupportStatus = 'available' | 'degraded' | 'unavailable' | 'unknown'
export type EvidenceConfidence = 'verified' | 'probed' | 'inferred' | 'absent'

export interface EvidenceRef {
  readonly source: string
  readonly confidence: EvidenceConfidence
  readonly detail: string
  readonly at?: string
}
```

### Confidence Levels

| Confidence | Meaning in Current Implementation |
| --- | --- |
| `'verified'` | Directly verified fact (e.g., detected desktop shell identity, parsed settings file, policy gate state, or known structural invariant such as Web iframe lacking CDP). |
| `'probed'` | Observed via runtime probe (e.g., `desktop-bridge-probe`, `native-views-probe`, `child-tabs-probe`, `tauri-runtime`, binary/CDP probe, explicit `webPanel.present`). |
| `'inferred'` | Derived from other facts rather than directly probed (e.g., sidebar automation inferred from `nativeViews` command surface, `web-client` flag, malformed settings fallback, or `decision-compiler` limitation summary). |
| `'absent'` | Target surface or file was checked and not present (e.g., missing `dshDesktop`, missing `nativeViews`, missing `childTabs`, missing settings file, or unprobed binary carrier). |

### Fail-Closed Rules

1. **`unknown` is never `available`.** An unprobed carrier or an executable found on disk without verified automation evidence (`detected: true, cdp: undefined`) MUST remain `status: 'unknown'`. External Chrome/Edge require a verified live CDP endpoint. The plugin-managed Electron carrier is different: the plugin itself creates the embedded debugger surface, so a bounded executable spawn probe is valid automation evidence without opening a browser window.
2. **Policy gates win before capabilities.** If a feature's required gate (`execute`, `download`, `credentialRead`, `credentialWrite`, `remoteView`, `history`) is `false` in `PolicySnapshot`, `compileCompatibilityDecision` returns `status: 'unavailable'` with the gate's `reasonCode` even if a carrier has `cdp: 'available'`. Unreadable or malformed settings JSON fails capability gates closed (`readable: false`).
3. **No silent fallbacks.** When a feature has a catalog `fallback` (currently `browser.navigate -> { feature: 'panel.navigate', carrier: 'webPanel', automatic: false }`), `automatic` is always `false`.
4. **No third-party patching.** For `host.kind === 'third-party-shell'`, `host.patch` is always `{ allowed: false, surface: 'none', reasonCode: 'host-third-party-readonly' }`, and `maintenance.patch` compiles to `status: 'unavailable'`.

### Standard Probe Sources

| `source` | Emitted By | What It Records |
| --- | --- | --- |
| `desktop-shell` | `hostProfile` | Shell classification (`official-supported`, `tauri`, `official-unsupported`, `third-party-shell`, `none`) or absence. |
| `tauri-runtime` | `hostProfile` | `running=true\|false` when supplied on a Tauri shell report. |
| `web-client` | `hostProfile` | Present when `web: true` is supplied (explicit web-client signal overrides any desktop install found on disk). |
| `desktop-bridge-probe` | `probeHostProtocols` | Presence of `window.dshDesktop` (`protocolVersion === 1`) and sorted callable method names on `browser`. |
| `native-views-probe` | `probeHostProtocols` | Presence of `nativeViews` (`protocolVersion === 1`) and optional `persistentSession: true`. |
| `child-tabs-probe` | `probeHostProtocols` | Detected `childTabs` modes (`'url-only'` for v1, `'native-opener'` for v2). |
| `sidebar-facts` | `collectCarrierFacts` | Derived `sidebar`, `nativeViews`, `childTabs`, manual panel, and automation statuses. |
| `web-panel-facts` | `collectCarrierFacts` | Web iframe panel presence (`manual-only`, `no-cdp`, `no-automation`). |
| `chrome-facts` / `edge-facts` / `electron-facts` | `collectCarrierFacts` | Binary discovery vs live CDP verification status. |
| `settings-file` / `settings` / `settings-parse-warning` | `readSettingsFacts` / `settingsFactsFromRaw` | Settings read status, parse warnings, and fail-closed notes. |
| `policy-snapshot` | `compileCompatibilityDecision` | Verified closed policy gate that blocked a feature. |
| `decision-compiler` | `compileCompatibilityDecision` | Aggregated carrier limitations attached to a decision. |

## 3. Protocol Implementation Tiers -> Carrier & Feature Decisions

When a community shell (`host.kind === 'third-party-shell'`) exposes renderer protocols on `window.dshDesktop`, `collectCarrierFacts` (`src/compat/carrier-facts.ts`) and `compileCompatibilityDecisions` (`src/compat/decision-compiler.ts`) evaluate sidebar capabilities as follows:

| Shell Implements | `sidebar.sidebar` | `sidebar.nativeViews` | `sidebar.childTabs` | `sidebar.cdp` / automation | `maintenance.patch` |
| --- | --- | --- | --- | --- | --- |
| Nothing (no `dshDesktop` v1) | `unavailable` | `unavailable` | `unavailable` | `unavailable` | `unavailable` (`host-third-party-readonly`) |
| `dshDesktop` v1 (`acquire`, `release`, `onOpenRequested`) | `available` | `unavailable` | `unavailable` | `unknown` (`['legacy-automation-endpoint-not-probed', 'nativeViews-unavailable']`) | `unavailable` |
| + `childTabs` v1 (`url-only`) | `available` | `unavailable` | `degraded` (`['url-only', 'no-native-opener']`) | `unknown` (`['legacy-automation-endpoint-not-probed', 'nativeViews-unavailable']`) | `unavailable` |
| + `nativeViews` v1 (no `childTabs`) | `available` | `available` | `unavailable` | `available` (inferred from `nativeViews` command surface) | `unavailable` |
| + `nativeViews` v1 + `childTabs` v2 (`native-opener`) | `available` | `available` | `available` | `available` (inferred from `nativeViews` command surface) | `unavailable` |

Note on `sidebar.childTabs` decision mapping:
- When `childTabs` is `degraded` (protocol 1 only), `compileCompatibilityDecision` emits `status: 'degraded'`, `reasonCode: 'native-child-unavailable'`, `messageKey: 'compat.error.nativeChildUnavailable'`, and omits `userAction`.
- When `childTabs` is `unavailable` or `unknown`, it emits `reasonCode: 'native-child-unavailable'` with `userAction: 'choose-chrome'`.

## 4. `CompatReport` Schema and Redaction

`compileCompatReport()` (`src/compat/report.ts`) produces a JSON-serializable report suitable for issue diagnostics and community shell conformance checks:

```ts
export interface CompatReport {
  readonly schema: 'dsh.browser.compat/v1'
  readonly generatedAt: string
  readonly pluginVersion?: string
  readonly host: HostProfile
  readonly inventory: CapabilityInventory
  readonly policy: PolicySnapshot
  readonly decisions: readonly CompatibilityDecision[]
  readonly summary: Readonly<Record<SupportStatus, number>>
}
```

### Default Redaction (`redact !== false`)

By default (`redact: true`), `compileCompatReport()`:
- Strips `host.root` (sets it to `undefined`, omitted by `JSON.stringify`).
- Replaces any occurrence of `host.root` inside `EvidenceRef.detail` with `<host-root>`.
- Replaces any bare absolute path (`/...` or `C:\...` / `C:/...` with no whitespace) in `EvidenceRef.detail` with `<path>`.

Pass `redact: false` only for local debugging when raw paths are intentionally needed.

### Cache Keys and Policy Revisions

- `CapabilityInventory.cacheKey` (`carrierFactsCacheKey`) hashes semantic inputs (`host` metadata/patch, `protocols`, `webPanel.present`, and binary `detected`/`cdp` booleans), excluding timestamps and prose details.
- `PolicySnapshot.revision` hashes `{ settingsHash, capabilityHash, gates, browser }`. Any change to a settings gate, browser preference, or capability inventory invalidates the revision.

### Fixture Evidence Shape

Compatibility fixture evidence is intentionally compressed. `official-supported.full.json` is the one complete report exemplar; `variants.json` records every other fixture's explicit input, normalized host/protocol/policy facts, summary, and only the decision/carrier statuses that differ from that baseline. This keeps one full schema witness without copying the same report into every matrix coordinate. Consumers that need the complete decision row expand the baseline row with a fixture's `decisionChanges`.

## 5. Error Taxonomy Reference

Stable error codes relevant to protocol implementers (`src/compat/error-codes.ts`, `src/bridge-compatibility.ts`):

| Code | `reasonCode` | Default `userAction` | Meaning |
| --- | --- | --- | --- |
| `BROWSER_BRIDGE_VERSION_MISMATCH` | `bridge-version-mismatch` | `install-bridge` | Loopback bridge version/package incompatible. |
| `BROWSER_BRIDGE_PROTOCOL_MISMATCH` | `bridge-protocol-mismatch` | `install-bridge` | Bridge wire protocol mismatch. |
| `BROWSER_BRIDGE_OUTDATED` | `bridge-outdated` | `install-bridge` | Installed bridge is older than required. |
| `BROWSER_NATIVE_SURFACE_UNAVAILABLE` | `native-surface-unavailable` | `install-bridge` | Native views API or `sidebarRight.nativeSlot` unavailable/failed. |
| `BROWSER_NATIVE_CHILD_UNAVAILABLE` | `native-child-unavailable` | `choose-chrome` | `native-opener` child tab requested without protocol 2 support. |
| `BROWSER_PANEL_UNAVAILABLE` | `panel-unavailable` | `choose-chrome` | No manual panel host present. |
| `BROWSER_CARRIER_CAPABILITY_UNAVAILABLE` | `carrier-capability-unavailable` | `report-compatibility` | Required carrier capability is unavailable. |
| `BROWSER_HANDLE_INVALID` | `handle-invalid` | `retry` | Malformed or noncanonical `dsh-session:v1` / `dsh-tab:v1` handle. |
| `BROWSER_HANDLE_STALE` | `handle-stale` | `retry` | Handle was released, rebound, or failed adoption verification. |

## 6. Conformance Direction for Community Shells

Community shell authors can verify their integration against the repository's existing read-only L1/L2 pipeline and unit test suites without modifying `dsh-browser`:

1. **Generate a `CompatReport` against your shell's preload object** using the compiled `lib/compat/*` modules (passing your mock or live `window` object as `scope` and a `third-party-shell` `DesktopShellReport`):
   ```js
   import { collectCompatibilityFacts } from './lib/compat/collect-facts.js'
   import { compileCapabilityInventory } from './lib/compat/capability-inventory.js'
   import { compilePolicySnapshot } from './lib/compat/policy-snapshot.js'
   import { compileCompatibilityDecisions } from './lib/compat/decision-compiler.js'
   import { compileCompatReport } from './lib/compat/report.js'
   import { settingsFactsFromRaw } from './lib/compat/settings-facts.js'

   const facts = collectCompatibilityFacts({
     shell: {
       kind: 'third-party-shell',
       patchable: false,
       reason: 'community shell fixture',
       version: '0.1.0',
     },
     scope: myShellWindowFixture,
     settings: settingsFactsFromRaw({}),
     webPanelPresent: false,
   })
   const inventory = compileCapabilityInventory(facts)
   const policy = compilePolicySnapshot(facts.settings, inventory.cacheKey)
   const decisions = compileCompatibilityDecisions(inventory, policy)
   const report = compileCompatReport({ inventory, policy, decisions })
   ```
   Verify that:
   - `report.inventory.protocols` detects your exact `browserBridge`, `nativeViews`, and `childTabs` versions and modes.
   - `report.host.patch.allowed` is `false` (`host-third-party-readonly`).
   - `report.decisions` reports `'available'` for the sidebar/nativeViews/childTabs features you implemented and `'degraded'` or `'unavailable'` (never optimistic `'available'`) for anything omitted.
   - `JSON.stringify(report)` contains no private host paths.

2. **Verify behavioral invariants against existing repo test suites**:
   - Contract & catalog stability: `tests/compat-contracts.test.mjs`, `tests/compat-catalog.test.mjs`
   - L1 fact collection & L2 decision compilation: `tests/compat-facts.test.mjs`, `tests/compat-decisions.test.mjs`
   - Native view lifecycle & stale-handle retry: `tests/native-view-page.test.mjs`
   - Child-tab v1/v2 & Web iframe rules: `src/client/browser/__tests__/child-tabs.spec.ts`
   - Loopback TCP bridge ownership & protocol 4 transport (if implementing Node-side automation): `tests/bridge-canonical-transport.test.mjs`, `tests/bridge-native-transport.test.mjs`, `tests/bridge-ownership.test.mjs`

3. **Attach redacted `CompatReport` JSON to compatibility issues** when reporting host-specific gaps so maintainers can reproduce the exact `HostProfile`, `CapabilityInventory`, `PolicySnapshot`, and `CompatibilityDecision` output without guessing host versions or private paths.

[Back to Protocol Index](README.md) · [Previous: Child Tabs Protocol v1/v2](child-tabs.md)

## 7. Machine-Readable Conformance Command

Community shells can validate a protocol implementation without writing host-specific plugin code:

```sh
node scripts/compat-conformance.mjs shell-protocol.json
```

The input is a JSON description of the renderer-facing protocol surface:

```json
{
  "browserBridge": { "methods": ["acquire", "release", "onOpenRequested"], "persistentSession": true },
  "nativeViews": { "present": true, "methods": ["acquire", "attach", "command", "onState", "release"], "persistentSession": true },
  "childTabs": { "version": 2, "methods": ["registerOwner", "onCreated", "onClosed", "adopt"] },
  "sidebarRight": { "methods": ["nativeSlot", "openReservedTab"] },
  "errorCodes": ["BROWSER_BRIDGE_VERSION_MISMATCH", "BROWSER_BRIDGE_PROTOCOL_MISMATCH", "BROWSER_BRIDGE_OUTDATED", "BROWSER_NATIVE_SURFACE_UNAVAILABLE", "BROWSER_NATIVE_CHILD_UNAVAILABLE"],
  "settings": {},
  "webPanelPresent": false
}
```

The command prints `dsh.browser.conformance/v1` JSON containing `ok`, a support `level`, missing required bridge/native/child/companion methods, missing protocol objects, the required error codes missing from the declaration, the relevant compatibility decisions, and the complete redacted `CompatReport`. Exit code `1` means the minimum bridge surface is absent or incomplete; a degraded but conforming automation surface exits successfully with `level: "degraded-sidebar-automation"`.

At runtime the same companion surface is published through the live desktop bridge endpoint as `sidebarCompanion`; this is how the Node backend distinguishes an unprobed companion (`unknown`) from a probed missing method (`unavailable`) without guessing from a DSH version string.
