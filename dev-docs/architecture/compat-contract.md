# Compatibility contract architecture boundary

## Dependency direction

The only allowed direction is:

`contracts -> facts -> decisions -> report/projection -> SessionAuthority/CarrierPort -> tools/UI`

Therefore:

- `src/compat/contracts.ts` imports no host, settings, provider, or tool module.
- The tool layer does not probe the host directly; it consumes only feature decisions.
- The provider does not read settings directly; it executes only actions authorized by `PolicySnapshot`.
- Version numbers may appear only as evidence and must not be capability branch conditions.
- Every fallback must be recorded explicitly as a `CompatibilityDecision`; carriers must never switch silently.
- `unknown` must never be treated as `available`.

## Execution-time policy boundary

Only the composition root, the host-layer `SettingsStore`, and the fact/runtime adaptation layer in `src/compat` may read the raw settings file. The tool layer does not read settings, probe the host, or compile facts directly; it consumes the projection, `ExecutionAuthority`, and registration adaptation result provided by `src/compat/tool-runtime.ts`.

The provider does not read raw settings either. Execution-time permissions and behavioral preferences are injected through `ExecutionAuthority` as an `ExecutionSnapshot`: a tool invocation captures one `current()` snapshot at the start so ordinary interaction preferences within that invocation do not mix two revisions; the provider's final defense line, operator UI switches, and persistent-data retention use `live()` to re-read the compiled policy/preferences, so an operator disabling a permission affects the next sensitive commit. The provider still cannot see the settings file, storage implementation, or raw JSON. `ExecutionSnapshot.revision` covers both the policy revision and runtime-preferences revision and enters receipt/audit metadata.

Tool registration refreshes when the settings file changes: projection changes unregister, restore, or re-annotate affected browser tools without restarting DSH. Live execution policy still constrains every invocation, and changes outside the settings file require redetection or a host/plugin reload.

## L1 read-only fact layer

L1 produces only facts. It makes no product decisions and does not change existing execution paths:

- `src/compat/host-profile.ts` projects the existing desktop/Tauri/web/none classification into `HostProfile`; versions remain evidence fields only.
- `src/compat/protocol-probes.ts` serializes protocol probe results from `host-features.ts` as methods/modes/evidence without judging feature usability.
- `src/compat/settings-facts.ts` projects settings gates, `settingsHash`, and malformed evidence. A missing file means first-run defaults; when the file exists but is unreadable or malformed JSON, capability gates remain fail-closed.
- `src/compat/carrier-facts.ts` records capability status, limitations, and evidence for sidebar/webPanel/chrome/edge/electron. Unprobed binary/CDP must be `unknown`; discovering an executable without verifying CDP must also be `unknown`, never `available`.
- `src/compat/collect-facts.ts` is the only aggregation entry. It reads host, protocol, settings, and binary discovery results through the `CompatibilityHostProbes` port, but never starts a browser, writes a patch, creates or repairs settings, or triggers provisioning. The Electron composition root registers the machine implementation of that port; compat never imports carrier implementation modules. Missing binary probes remain `unknown`, and missing composition probes close the tool projection rather than exposing tools optimistically.

## Test gates

- `tests/compat-contracts.test.mjs` freezes contract JSON round trips and schema.
- `tests/compat-catalog.test.mjs` freezes feature/tool/error registration relationships.
- `tests/compat-facts.test.mjs` freezes the L1 fixture matrix: host classification, protocol facts, settings fail-closed behavior, carrier unknown/degraded states, and stable `cacheKey`s.
- `tests/compat-matrix.test.mjs` freezes one complete baseline report plus compressed baseline-relative variant evidence, so matrix coverage does not duplicate the full report at every coordinate.
- `tests/no-hardcoding-guard.test.mjs` continues to forbid version branches, personal paths, and unstable DOM classes.

## L2 decision compilation layer

L2 remains in shadow mode: it compiles L1 facts and settings gates into decision objects over immutable inputs, but does not register tools, choose providers, or alter execution paths.

- `src/compat/capability-inventory.ts` freezes `CompatibilityFacts` into `CapabilityInventory`. Refresh rules stay on the collection side: collect again when host, protocol scope, settings, or binary inputs can change. `cacheKey` is stable only for semantically identical inputs; probe failures must preserve `unknown/unavailable` and must never optimistically upgrade to `available`.
- `src/compat/policy-snapshot.ts` compiles settings gates and browser selection into `PolicySnapshot`. `revision` covers both the settings hash and capability hash; any gate or capability input change must change the revision.
- `src/compat/decision-compiler.ts` generates a `CompatibilityDecision` for every feature in the feature catalog. Policy gates take precedence over capabilities; missing capabilities are fail-closed. Fallback may appear only as an explicit decision output, `automatic` always remains `false` in the catalog, and carriers must never switch silently.
- `src/compat/report.ts` emits a JSON-safe `CompatReport` containing host/inventory/policy/decisions/settingsHash/pluginVersion and state summaries. It removes the host root by default and redacts bare absolute paths so community users can submit diagnostic reports.
- Tool registration watches the settings file: after settings gates or carrier selection change, hidden tools are unregistered and restored tools are registered without restarting DSH. Probe results that change outside settings still require redetection or a host/plugin reload; the report's `toolRegistration` field states this in machine-readable form.

## Maintenance orchestration layer

`src/browser-electron/maintenance-orchestrator.ts` unifies Desktop bridge, DSH Tauri host patch, and Web client patch into one plan/result flow without duplicating any write logic:

- `planMaintenance(HostProfile, intent)` is a pure function: it reads no files, probes no host, and writes no state. Only `official-supported` (desktop-bridge), `tauri` (tauri-host), and `web` (web-client) receive `planned` decisions; `third-party-shell`, `official-unsupported`, `none`, and hosts whose profile refuses patches are always `refused`, with no steps or entry points.
- Every planned decision is ordered `precheck → backup → apply → verify → restore(on-failure)` and points in `owners` to the existing implementation (`host-patch-maintenance.ts`, `bridge-maintenance.ts`, `maintenance-broker.ts`, `bridge-install.ts`, `dsh-host-patch/apply.mjs`). Backup and host-patch restore are marked `delegated`: they happen inside the patcher/installer's own transaction.
- `runMaintenancePlan(decision, adapters)` calls only adapters supplied by existing explicit entry points: refused decisions call no adapter; precheck failure writes nothing and performs no restore; when backup/apply/verify fails, the owner's restore is called exactly once, and host-patch restore only reports the patcher transaction rollback result without writing a second time.
- Writes still occur only in the original explicit entry points (`HOST_PATCH_ROUTE`, `BRIDGE_ACTION_ROUTE`, `AUTOMATIC_MAINTENANCE_ROUTE`). `tests/maintenance-orchestrator.test.mjs` freezes zero third-party writes, phase order, and failure rollback behavior.

## Web iframe manual-navigation degradation

The Web sidebar iframe is a manual-navigation carrier, not an automation carrier. When no controllable sidebar/CDP bridge exists on a Web host, `dsh_browser_open` may place an HTTP(S) page in the iframe and report `carrier: "web-panel-manual"`; it must not fabricate a session, snapshot, or automation success. Tools that need CDP then fail closed with an explicit decision pointing to `surface: "builtin"` or a CDP-backed Chrome/Edge/Desktop sidebar.

This degradation does not relax the guest proxy boundary: loopback, private/link-local addresses, credentials in URLs, non-HTTP(S) schemes, DNS-rebinding resolution changes, and DSH-host targets remain refused by the proxy. Manual means human-visible navigation only, never a network or automation bypass.

Surface facts that must survive independent module instances (`declared surface`, manual-panel capability, last open, connected panel hosts) live only behind the host-layer coordination modules `surface-state.ts` and `open-slot.ts`; tool, provider, and route code must not touch their process-wide keys directly. Manual-panel capability is composition-lifetime scoped: registration is withdrawn by the owning effect.
