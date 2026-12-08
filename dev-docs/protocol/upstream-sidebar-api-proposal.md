# Upstream Sidebar Browser API Proposal

This proposal is the exit path for the plugin's runtime host patches. It intentionally separates a small host-owned contract from optional enhancements so a host can ship useful capability incrementally instead of adopting one large patch.

## Goals

1. Hosts own browser-process lifecycle, storage isolation, rendering placement, and session persistence.
2. Plugins receive opaque leases and typed commands only; raw `WebContents`, numeric process ids, arbitrary IPC channels, cookie values, and storage paths never cross the renderer/plugin boundary.
3. Capability absence is explicit and versioned. A plugin must be able to fail closed or degrade without patching host files.
4. The contract is testable by a conformance suite outside any one plugin.

## Capability levels

| Level | Host capability | Plugin behavior without it |
| --- | --- | --- |
| L0 | No sidebar browser contract | Manual Web iframe or user-approved external CDP carrier only; no host patch. |
| L1 | Guest lease lifecycle, workspace/partition isolation, authenticated renderer IPC, and rendering hold | Sidebar automation unavailable; manual browsing may remain available. |
| L2 | Persistent per-home guest partition and host-managed session-cookie checkpoint/restore | Session persistence unavailable; storage remains ephemeral. |
| L3 | Native view placement, visibility/clip generation, and crash/dispose lifecycle | DOM `<webview>` fallback if explicitly supported; otherwise sidebar unavailable. |
| L4 | Native child-tab adoption preserving opener semantics | URL-only child tabs; no fabricated `WindowProxy`. |
| L5 | Credential-save observation and brokered fill hooks | Password save/fill remains browser-chrome-only or disabled. |

## Minimum L1 contract

```ts
interface SidebarBrowserHost {
  readonly protocolVersion: 1
  capabilities(): Promise<SidebarBrowserCapabilities>
  acquire(request: SidebarGuestAcquireRequest): Promise<SidebarGuestLease>
  release(lease: SidebarGuestLease): Promise<void>
  holdRendering(session: SidebarSessionRef, reason: string): Promise<() => Promise<void>>
  onOpenRequested(lease: SidebarGuestLease, listener: (url: string) => void): () => void
}
```

`SidebarGuestLease` is an opaque branded value. `acquire` must bind the lease to an authenticated primary application frame, a workspace identity chosen by the host, and a storage partition chosen by the host. Renderer input may identify the workspace, but must not choose raw partition strings or file paths.

`release` is logical ownership revocation, not a promise that a renderer process has already exited. It must revoke the lease and resolve once close has been initiated; physical teardown continues under host ownership. A host must never force-crash a renderer process shared with another live page merely to close one lease, because that would destroy the unrelated page with it.

Errors must be structured and stable (`BROWSER_GUEST_CLOSED`, `BROWSER_PERSISTENT_SESSION_UNAVAILABLE`, capability-specific unavailable codes). Exceptions alone are not a compatibility contract.

## Rendering holds

Hidden Sidebar sessions must be composited only while an explicit hold exists. A hold is tied to a Session and reason, reference counted or lease scoped by the host, and released exactly once. Automation must never rely on selecting a background conversation or keeping hidden DOM nodes alive by accident.

## Persistence boundary

The host, not the plugin, owns guest storage. For L2 the host must:

- derive one persistent partition from canonical `DSH_HOME`;
- complete restore before exposing the partition to a guest;
- never treat a transient restore failure as an empty cookie jar;
- serialize checkpoint writes and protect checkpoint files with owner-only permissions;
- flush Chromium storage during controlled shutdown;
- expose only capability/state metadata to plugins, never cookie names or values.

## Native views and child tabs

L3 and L4 remain optional. If absent, the host must report that fact through `capabilities()`; plugins must not infer availability from executable names, version strings, or a partially present object.

Native child adoption must preserve the Chromium-created child when opener semantics are requested. If a host cannot do that, it must synchronously reject `native-opener` before creating any window. URL-only dispatch is a separate explicitly degraded result.

## Credential hooks

Credential capture and fill are high-risk capabilities and must not be part of L1. If a host adopts them later, model-facing plugins should receive only opaque credential ids and exact-origin bindings. Password values must not enter renderer tool arguments, tool results, logs, audit events, or model context.

## Versioning and conformance

`protocolVersion` is additive-only within a major version. Removing a member, changing synchronous denial semantics, or weakening authentication requires a new major version. Hosts should publish machine-readable conformance results covering:

- lease isolation across workspaces and `DSH_HOME` values;
- logical release completion, crash cleanup, and shared-process ownership;
- rendering-hold release on errors;
- persistent storage restore before first use;
- child-tab denial without window creation;
- absence of raw process objects in renderer-facing values.

## Patch retirement criteria

The plugin can stop runtime-patching a host when all capabilities it uses are either present in that host's conformance report or explicitly absent with a supported degraded behavior. Until then, the patch surface is treated as debt and is ratcheted by `tools/host-patch-surface-budget.json`: it may shrink, but it must not grow without a deliberate budget update.

A submission-ready patch series can be prepared without mutating the byte-stable fixtures:

```sh
node tools/prepare-upstream-patch-series.mjs main /tmp/dsh-sidebar-upstream
```

The command validates every compressed patch against `sources/manifest.json`, corrects the format-patch numbering, and writes `upstream-series.json` mapping each patch to the L1-L5 retirement level above. Adding a patch without assigning its level fails preparation, so the upstream exit path cannot silently drift.
