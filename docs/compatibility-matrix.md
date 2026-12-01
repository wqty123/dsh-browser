# Browser Compatibility Matrix

This matrix is a support contract, not a host-by-host adaptation list. A combination may be called **supported** only when the deterministic fixture of the same name exists in `tests/fixtures/compat/matrix.json`; `tests/compat-support-matrix.test.mjs` keeps this document and those snapshots consistent.

Statuses use the compatibility decision vocabulary: `available`, `degraded`, `unavailable`, and `unknown`. `unknown` is not support.

## Supported combinations

| Fixture | Support commitment |
| --- | --- |
| `official-supported.full` | Fully supported official desktop sidebar automation, including native views, native child tabs, reference capture, takeover, downloads, credentials, and maintenance patching. |
| `tauri.full` | Fully supported Tauri shell integration when it implements the same desktop bridge/native-view/child-tab protocols. |
| `official-supported.url-only-child-tabs` | Supported with an explicit degradation: child tabs open by URL only and native opener semantics are unavailable. |
| `official-supported.unpatchable` | Supported for browsing automation, but maintenance patching is unavailable because the official host installation is not patchable. |
| `third-party-shell.bridge-present` | Supported community-shell integration when the shell implements the documented protocol surface. Host byte patching is never supported. |

## Supported with explicit degradation or manual-only boundaries

| Fixture | Boundary |
| --- | --- |
| `official-supported.no-child-tabs` | Sidebar automation is supported except native child-tab creation; callers must use same-tab navigation or an external CDP browser. |
| `official-supported.legacy-bridge` | Legacy sidebar acquisition is probeable, but native views and child tabs are unavailable; automation must use Chrome/Edge or another CDP carrier. |
| `web.panel` | Web iframe panel itself is supported only for manual browsing/navigation and never supplies CDP. Automation may exist only through a separately probed Chrome/Edge/CDP carrier. |
| `no-host.standard` | No sidebar host is present. Manual panel features are unavailable; external Chrome/Edge/CDP carriers may still be used when probed. |

## Unsupported as supported commitments

These fixtures are tested failure/degradation modes and must never be relabeled as supported without new implementation evidence:

- `official-supported.bridge-absent`, `tauri.bridge-absent`: the sidebar contract is unprobed; unknown automation is not availability.
- `third-party-shell.bridge-absent`: a community shell without the protocol surface cannot provide sidebar automation and must not be patched.
- `web.no-system-browser`: no usable automation carrier exists; manual Web browsing is the only possible surface.
- `no-host.unprobed`: executable discovery alone does not prove CDP availability.
- `gates.*`: policy gates intentionally close individual capabilities even on otherwise full hosts.

## Protocol support promise

Official desktop, Tauri, and conforming community shells are supported through the versioned protocols in `dev-docs/protocol/`:

- Desktop bridge v1 for sidebar acquisition/release/open requests.
- Native views v1 for CDP-capable native browser surfaces.
- Child tabs v1 (`url-only`) as a degraded mode and v2 (`native-opener`) as the full mode.

A shell that implements those contracts does not need a plugin-side host-specific branch. Missing methods, events, or error codes must compile to `degraded`, `unavailable`, or `unknown` with evidence; they must not be hidden or optimistically reported as supported.
