<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme-hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme-hero-light.svg">
    <img alt="dsh-builtin-browser: Sidebar-first browser and agent automation for DeepSeek Harness" src="assets/readme-hero-light.svg" width="960">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/wqty123/dsh-browser/stargazers"><img src="https://img.shields.io/github/stars/wqty123/dsh-browser?style=flat-square&amp;label=Stars&amp;color=2563EB" alt="GitHub stars"></a>
  <a href="https://www.npmjs.com/package/dsh-builtin-browser"><img src="https://img.shields.io/npm/v/dsh-builtin-browser?style=flat-square&amp;label=npm&amp;color=CB3837" alt="npm version"></a>
  <a href="https://github.com/wqty123/dsh-browser/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/wqty123/dsh-browser/ci.yml?branch=master&amp;style=flat-square&amp;label=CI" alt="CI status"></a>
  <a href="docs/limitations.md"><img src="https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.3%20%3C0.4.0--rc.2-47848F?style=flat-square" alt="DSH compatibility"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2EA44F?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh.md">中文</a>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="#upstream-dsh-vs-dsh-builtin-browser-200">vs. Upstream DSH</a> ·
  <a href="#3-surface-capability-matrix">3-Surface Matrix</a> ·
  <a href="#tool-surface-20-dual-mode">Tools</a> ·
  <a href="#compatibility--host-patches">Compatibility</a> ·
  <a href="#privacy--limitations">Privacy &amp; Limitations</a>
</p>

---

**`dsh-builtin-browser@2.0.0`** puts a live, task-scoped browser directly inside the **DeepSeek Harness (DSH)** sidebar across **Chrome Web**, **Web Electron**, and **DSH Desktop** (`>=0.2.2-rc.3 <0.4.0-rc.2`, verified on `0.4.0-rc.1`). You and the agent share the same page with honest per-carrier capability reporting, a dual-mode tool surface led by the persistent `dsh_browser_code` JS REPL, rich web references, and a local OS-keychain credential vault.

## Quick Start

Desktop and Web keep separate DSH profiles. Install the latest `2.0.0` release from npm for the surface you use:

```sh
# DSH Desktop / DSH Tauri
dsh plugin --profile desktop add dsh-builtin-browser@2.0.0

# DSH Web
dsh plugin --profile web add dsh-builtin-browser@2.0.0
```

> **Upgrading an existing install?** DSH refuses to overwrite an already-installed bundle in place (`already-installed`). Run `dsh plugin --profile desktop remove dsh-builtin-browser` (or `--profile web`) first, then `add dsh-builtin-browser@2.0.0`. See [Update steps](docs/user-guide.md#remove-before-installing).

- **Requirements:** DSH **`>=0.2.2-rc.3 <0.4.0-rc.2`** and Node.js **`^24.22.3 || >=26.13.1`**.
- **DSH Desktop (Windows / macOS) & DSH Tauri:** Defaults to the **DSH sidebar**. To enable native sidebar views, native child tabs, and background rendering on supported builds, save active work and apply or repair the bundled thin host patch via **Settings → Browser → Uninstall and reinstall**. Using local Chrome or Edge requires no host patch.
- **DSH Web (`dsh web`):** Runs an isolated iframe sidebar proxy with synthetic DOM automation for navigation, observation, clicking, typing, scrolling, and reference capture. Switch to Desktop sidebar, Web Electron, or local Chrome/Edge when a task needs native CDP, screenshots, downloads, or multi-tab management.

## Upstream DSH vs `dsh-builtin-browser@2.0.0`

| Area | Upstream `@deepseek-ai/dsh` (`0.2.2-rc.3` – `0.4.0-rc.1`) | What `dsh-builtin-browser@2.0.0` adds / bridges |
| --- | --- | --- |
| **Sidebar browsing** | Right sidebar layout (`@deepseek-ai/dsh-client-ui-sidebar-right`) and host shell (`dsh-app://` / Web) | Task-scoped shared sidebar automation, background session rendering holds, native child-tab protocol v2 (`opener`), and honest `carrier-capability-unavailable` reporting when a surface lacks a capability |
| **Tool surface** | Generic tool registry and optional PTC `run_code` transport | 2.0 dual-mode projection centered on the persistent **`dsh_browser_code`** JS REPL (standard mode) or 7 flat primitives + `dsh_browser_code` escape hatch (PTC mode), plus on-demand groups via `dsh_browser_load_tools` |
| **Web references** | Text/attachment message composer | Floating selection bar for paragraphs, tables, links, and KaTeX math formulas; collapsed capsules, hover previews, and one-click jump-back |
| **CDP reliability** | Host-level `desktop-browser` / native view plumbing | Caller `deadline` propagation through `native-guests` → `DesktopNativeViews` (no fixed 15s timer), provider-owned quarantine recovery (`BROWSER_GUEST_QUARANTINED.userAction = 'retry'`), non-wedging `Page.getFrameTree` probes, queue reset after `Runtime.terminateExecution`, large-DOM scan-budget truncation, and per-tab stale-handle invalidation (`#537`) |
| **Web proxy stability** | `dsh-host-webserver` with `compression` middleware | Per-`ServerResponse` `WeakMap` sharing a single pending `drain` wait and removing forwarded listeners from the emitter returned by `response.on('drain', ...)`, eliminating `[Gzip] MaxListenersExceededWarning` (`#542`) |
| **Credentials & autofill** | Not included | AES-GCM encrypted local vault (OS keychain backed when available), TOTP codes, exact-origin confirmed autofill, and local CSV import (`tools/import-password-csv.mjs`); plaintext secrets never enter prompts or tool outputs |
| **Downloads & `web_fetch`** | Basic web/tool runtime | Session-authenticated downloads (256 MB cap, atomic non-overwriting writes, optional MCP upload handoff) and proxy-aware `dsh_browser_web_fetch` with HTML/PDF extraction |

## 3-Surface Capability Matrix

<p align="center">
  <img src="assets/browser-carriers.svg" alt="Browser carriers: Desktop and Tauri sidebar, isolated Web sidebar, Chrome or Edge, and standalone Electron" width="960">
</p>

The compatibility layer in `src/compat/` reports live capability facts rather than silently falling back to another window. Missing capabilities on a carrier fail explicitly with `carrier-capability-unavailable`.

| Capability | Chrome Web (`dsh web` WebPanel) | Web Electron (`electron` carrier) | Desktop (`0.4.0-rc.1` patched sidebar) |
| --- | --- | --- | --- |
| **Transport** | Authenticated iframe guest proxy (not CDP) | Full CDP (isolated Electron runtime) | Full CDP (native `WebContentsView` bridge) |
| **Input model** | Synthetic DOM input | Trusted CDP input | Trusted CDP input |
| **Navigation, snapshot, click, type, scroll** | Available (visibility/focus wakeup in `waitForPage`) | Available | Available |
| **Multi-tab management (`tabs`)** | Unavailable (`carrier-capability-unavailable` / single-tab WebPanel) | Available | Available (incl. native child tabs) |
| **Screenshots (`screenshot`)** | Unavailable (`carrier-capability-unavailable`) | Available | Available (PNG/format per carrier) |
| **Downloads (`download`)** | Unavailable (`carrier-capability-unavailable`) | Available | Available |
| **Cookie export/import (`auth`)** | Unavailable (`carrier-capability-unavailable`) | Available | Available |
| **Rich web references** | Available (text/tables/formulas) | Available | Available |
| **Explicit Chrome / Edge opt-in** | Available on same host via Settings | Available | Available |

> **Turn 30 isolated `0.4.0-rc.1` verification:** **132** top-level `dsh_browser_code` calls, **0** top-level errors across **Chrome Web**, **Web Electron `44.10.0`**, and **Desktop `0.4.0-rc.1`**.

## Tool Surface (2.0 Dual-Mode)

One compatibility-checked runtime projects into two minimal surfaces based on whether DSH PTC (`tool-executor-ptc`) is active (`src/tool-browser/surface-projection.ts`):

- **Standard mode** *(default)*:
  - **`dsh_browser_code`** — task-scoped persistent JavaScript REPL (retains variables across cells, preserves printed output and call `trace` on timeout/abort).
  - 4 lightweight shells: `dsh_browser_open`, `dsh_browser_screenshot`, `dsh_browser_web_fetch`, `dsh_browser_request_takeover`.
- **PTC mode** *(`tool-executor-ptc`)*:
  - 7 flat primitives: `dsh_browser_open`, `dsh_browser_tabs`, `dsh_browser_snapshot`, `dsh_browser_do`, `dsh_browser_web_fetch`, `dsh_browser_screenshot`, `dsh_browser_request_takeover`.
  - **`dsh_browser_code`** remains available as the raw-CDP escape hatch.
- **On-demand tool groups:** load specialized tools (forms, navigation, debug, auth, reference, tasks, fetch) via `dsh_browser_load_tools`.

See [docs/tool-reference.md](docs/tool-reference.md) and [skills/dsh-builtin-browser/SKILL.md](skills/dsh-builtin-browser/SKILL.md) for parameters and playbooks.

## Compatibility & Host Patches

- **`engines.dsh` / `HOST_PEER_RANGE`:** **`>=0.2.2-rc.3 <0.4.0-rc.2`** (strict prerelease-bounded range; `@deepseek-ai/cordis` is `>=4.1.0 <5.0.0` and `@deepseek-ai/schemastery` is `>=3.19.0 <4.0.0`).
- **CI matrix (14 lanes):** `0.2.2-rc.3`, `0.2.2-rc.5`, `0.2.3-alpha.3`, `0.2.3-alpha.4`, `0.3.0-alpha.1`, `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3`, `0.3.0-rc.4`, `0.3.0-rc.5`, `0.4.0-alpha.1`, `0.4.0-alpha.2`, `0.4.0-alpha.3`, and `0.4.0-rc.1`.
- **Desktop host-patch specs (`dsh-host-patch/`):**
  - **`v040-rc1.json` (3-target, revision 10):** patches `sidebar-right` (`lib/client.js`), `main` (`lib/main.js`), and `preload` (`lib/preload-app.cjs`), derived from the official signed Windows installer `deepseek-harness-0.4.0-rc.1-win-x64.exe` (313,304,568 bytes, SHA-256 `7c958eaca7f116af43b3a22cfefa0f432dbddcbb7db39c7ac277cfe906792a24`).
  - Prior exact specs remain intact for `0.2.2-rc.3` / `rc.5`, `0.2.3-alpha.3` / `alpha.4`, `0.3.0-alpha.1` / `rc.1` / `rc.2` / `rc.3` / `rc.4` / `rc.5`, `0.4.0-alpha.1`, and DSH Tauri (`tauri.json`).
  - **`0.4.0-alpha.2` & `0.4.0-alpha.3`:** covered by npm/runtime CI lanes only — **no Desktop host-patch spec** is shipped because their official installers were unavailable for anchor verification.
- Unrecognized builds, missing backups, or modified host files are refused safely without touching `app.asar`. See [dsh-host-patch/README.md](dsh-host-patch/README.md) for standalone CLI commands (`dry-run`, `apply`, `status`, `restore`).

## Privacy & Limitations

### Security & privacy

- **Local-only telemetry & diagnostics:** Diagnostics and telemetry records are stored locally only — nothing is uploaded automatically. Optional reporting is strictly opt-in, and sensitive fields, tokens, and bodies are redacted fail-closed.
- **Zero plaintext secret exposure:** Saved passwords and TOTP secrets live in an AES-GCM encrypted local vault (AAD-bound to origin and username, OS keychain protected when available). One-click autofill requires an exact origin match and fresh confirmation; secrets fill directly into the page and never enter model context or tool output.
- **Safe defaults:** Arbitrary page-script execution (`execute`) is **off by default**. Action audit receipts (`audit-receipts.jsonl`, off by default) store metadata only — never page content, cookies, passwords, typed text, or screenshots.
- **Human-in-the-loop:** Sign-ins, 2FA, and CAPTCHAs escalate to human takeover instead of automated solving.

### Known limitations

- **WebPanel single-tab & non-CDP limit:** On `dsh web`, the sidebar iframe is a single-tab isolated proxy with synthetic DOM input; `screenshot`, `download`, `cookies`, `tabs`, and opener-dependent popups return `carrier-capability-unavailable` (`web-panel-carrier-limit`).
- **Host core `dsh-host-webserver` 401 `Content-Type`:** Legacy/host-owned 401 responses emitted by DSH's own `dsh-host-webserver` are outside plugin control (the plugin-owned 401 JSON path explicitly sets `application/json; charset=utf-8`).
- **No Desktop host-patch for `0.4.0-alpha.2` / `0.4.0-alpha.3`:** Only runtime/npm CI compatibility is claimed for those two prereleases.
- **Policy guardrail boundary:** `dsh_browser_restrict` is a soft guardrail the model can lift itself; use the Settings action switches or deployment-level `allowedActions` for operator-enforced limits. The local HTTP settings endpoint is same-origin gated, not a credential system.
- **Long-running renderer memory (`#148` / `#216`):** Related lifecycle mitigations are present, but those historical issues are not claimed as resolved.

## Advanced Notes

<details>
<summary><strong>Download Delivery (MCP Upload Integration)</strong></summary>

In **Settings → Advanced → Delivery**, configure any upload tool registered in DSH. Downloads reuse the owning tab's live login session, write atomically without overwriting existing files, and hand the local path to DSH's native tool executor. Example for [Baidu Netdisk stdio MCP](https://github.com/baidu-netdisk/mcp) (`mcp__<serverName>__upload_file`):

```json
{
  "local_file_path": "{path}",
  "remote_path": "/apps/mcp_server/dsh-downloads"
}
```

</details>

<details>
<summary><strong>Standalone CLI Host Patch & Local CSV Import</strong></summary>

```sh
# Inspect or apply the sidebar host patch on Web/npm installs
node /path/to/dsh-builtin-browser/dsh-host-patch/apply.mjs status /path/to/node_modules/@deepseek-ai/dsh-client-ui-sidebar-right
node /path/to/dsh-builtin-browser/dsh-host-patch/apply.mjs dry-run /path/to/node_modules/@deepseek-ai/dsh-client-ui-sidebar-right

# Import Chromium/Firefox password exports locally (delete plaintext CSV afterward)
node tools/import-password-csv.mjs <passwords.csv> --dry-run
```

</details>

<details>
<summary><strong>Remote Viewing & Release Verification</strong></summary>

- **Remote viewing:** Enable **Allow remote viewing** in Settings to watch a read-only JPEG stream (up to 2 fps) on localhost or an isolated test environment.
- **Release evidence:** Release packing emits a sibling `<tarball>.evidence.json` with package version, tarball size, SHA-256, npm integrity metadata, toolchain, and dependency ranges.

</details>

## Documentation

| Guide | What you'll find |
| --- | --- |
| [User Guide](docs/user-guide.md) | Installation, two-step upgrades, settings walkthrough, and troubleshooting |
| [Tool Reference](docs/tool-reference.md) | Complete `dsh_browser_*` and `web_fetch` parameters and examples |
| [Agent Skill](skills/dsh-builtin-browser/SKILL.md) | Tool selection, ref-first targeting, and step-by-step agent playbook |
| [Compatibility & Limitations](docs/limitations.md) | Exact version range (`>=0.2.2-rc.3 <0.4.0-rc.2`), carrier boundaries, and known caveats |
| [Compatibility Matrix](docs/compatibility-matrix.md) | Fixture-backed support contract for host/carrier combinations |
| [Host Patch Guide](dsh-host-patch/README.md) | Desktop & Tauri 3-target patch specs, CLI install/verify/restore commands |
| [Changelog](CHANGELOG.md) | Release history and migration notes |
| [Architecture](dev-docs/architecture.md) · [Development](dev-docs/development.md) | Internal design, build pipeline, and test suite |

---

<p align="center">
  Community plugin built on <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> and <a href="https://github.com/cordiverse/cordis">Cordis</a>.<br>
  Author WeChat: <strong>hui13866591135</strong> · <a href="LICENSE">MIT License</a>
</p>
