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
  <a href="docs/limitations.md"><img src="https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.3%20%3C0.4.0--alpha.2-47848F?style=flat-square" alt="DSH compatibility"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2EA44F?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh.md">中文</a>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="#why-dsh-builtin-browser">Highlights</a> ·
  <a href="#browser-carriers">Carriers</a> ·
  <a href="#agent-tools-at-a-glance">Tools</a> ·
  <a href="#security--privacy">Security</a> ·
  <a href="#documentation">Docs</a>
</p>

---

Most browser agents fight you for focus, pop up stray windows, or run blind in the background. **dsh-builtin-browser** puts the browser right inside the **DeepSeek Harness (DSH)** sidebar so you and the agent watch the same live page — with task-scoped tabs, formatted web references, and a local OS-keychain vault that never exposes passwords or cookies to the model.

## Quick Start

Desktop and Web keep separate DSH profiles. Install the latest npm release for whichever surface you use:

```sh
# DSH Desktop / DSH Tauri
dsh plugin --profile desktop add dsh-builtin-browser

# DSH Web
dsh plugin --profile web add dsh-builtin-browser
```

> **Upgrading an existing install?** DSH refuses to overwrite an already-installed bundle in place. Run `dsh plugin --profile desktop remove dsh-builtin-browser` (or `--profile web`) first, then add the target version. See [Update steps](docs/user-guide.md#remove-before-installing).

- **Desktop (Windows / macOS) & DSH Tauri:** Uses the **DSH sidebar** by default. If the sidebar bridge needs repair after a host upgrade, save active work and click **Uninstall and reinstall** in **Settings → Browser**. Using your own Chrome or Edge does not require any host patch.
- **Web (`dsh web`):** Opens an isolated sidebar browser for browsing, highlighting, and sending web references. It does not expose native CDP; switch to a supported Desktop sidebar or a local Chrome/Edge carrier when a task requires full CDP automation.

## Why dsh-builtin-browser

| Capability | What it gives you |
| --- | --- |
| **Shared Sidebar Browsing** | Watch the agent click, scroll, and navigate the exact page in front of you — across DSH Desktop (`0.2.2-rc.3` through `0.4.0-rc.1`), DSH Tauri `0.37.2`, and DSH Web. Tabs and action history stay scoped to each task. |
| **Rich Web References** | Highlight paragraphs, links, tables, or math formulas in the sidebar and drop them into chat via the floating bar. Sent quotes collapse into clean reference capsules with hover previews and one-click jump-back. |
| **Zero-Config Autofill & Vault** | Encrypted local credential vault backed by your OS keychain, with built-in TOTP 2FA codes, weak/reused password audits, trash recovery, and non-sensitive form profiles. Plaintext secrets never enter prompts or tool outputs. |
| **Clean 4-Tab Settings** | Unified health banner that stays quiet when everything is healthy, segmented permission presets, searchable password vault, and validated delivery rules. |
| **Deep DOM & `web_fetch`** | Handles cross-origin iframes (OOPIF), closed Shadow DOM, ARIA comboboxes, and trusted CDP rich-text editing. Includes proxy-aware `web_fetch` with clean HTML and readable PDF extraction. |
| **Human Takeover & Delivery** | Hands control back to you for logins and CAPTCHAs instead of guessing. Downloads use the page's live session and can auto-deliver to connected MCP upload tools (Baidu Netdisk, Feishu, etc.). |

## Browser Carriers

<p align="center">
  <img src="assets/browser-carriers.svg" alt="Browser carriers: Desktop and Tauri sidebar, isolated Web sidebar, Chrome or Edge, and standalone Electron" width="960">
</p>

| Carrier | Best for | CDP & Automation | Notes |
| --- | --- | --- | --- |
| **DSH Sidebar** *(default)* | Everyday browsing alongside chat | Full CDP on patched Desktop / Tauri | Never opens extra windows; reports missing capabilities explicitly. |
| **Local Chrome / Edge** | Reusing existing browser logins or heavy sites | Full CDP | Uses a DSH-managed profile by default, or your own browser via the optional extension. Quiet mode keeps the first window off-screen until takeover. |
| **Standalone Electron** | Dedicated window without touching system Chrome | Full CDP | Prepares its Electron runtime once on first selection; progress and retry appear in Settings. |
| **DSH Web (`dsh web`)** | Lightweight reference collection in browser | Isolated page (no native CDP) | Supports navigation, text/formula selection, and web reference capsules. |

## Agent Tools at a Glance

Common `dsh_browser_*` tools load by default so the prompt stays lean; specialized groups load on demand via `dsh_browser_load_tools`.

- **Single actions & observation:** consolidated navigation/tabs, viewport-prioritized snapshots, OOPIF & closed-shadow targeting, trusted CDP input, and structured receipts.
- **Multi-step workflows:** run deterministic sequences with `dsh_browser_do`, or loops, branches, and concurrent reads with `dsh_browser_code` (or host `run_code` in DSH PTC mode).
- **Lightweight reads:** `web_fetch` inherits your system proxy, extracts clean HTML and readable PDF text, and keeps large responses out of context via artifacts.

See the full parameter guide in [docs/tool-reference.md](docs/tool-reference.md) and agent playbook in [skills/dsh-builtin-browser/SKILL.md](skills/dsh-builtin-browser/SKILL.md).

## Security & Privacy

- **Zero secret exposure:** Saved passwords and TOTP codes live in an AES-GCM encrypted vault (bound to origin and username via AAD, backed by the OS keychain when available). One-click autofill requires an exact origin match and fresh user confirmation — secrets fill directly into the page and never return to the model.
- **Safe defaults:** Arbitrary page-script execution (`evaluate`) is **off by default** and explicitly opt-in. Cookie export uses short-lived opaque handles rather than raw cookie strings.
- **Human-in-the-loop:** Sign-ins, 2FA prompts, and CAPTCHAs trigger an explicit takeover request instead of brittle auto-solving.
- **Local CSV import:** Migrate Chromium/Firefox password exports locally with `node tools/import-password-csv.mjs <passwords.csv> --dry-run` (then without `--dry-run`); delete the plaintext CSV afterward.
- **Opt-in diagnostics:** Local anonymous error diagnostics with manual or explicitly opt-in upload; sensitive fields, tokens, and bodies are redacted fail-closed.

## Advanced & Operator Notes

<details>
<summary><strong>Download Delivery (MCP Upload Integration)</strong></summary>

In **Settings → Advanced → Delivery**, configure any upload tool registered in DSH. Downloads use the owning tab's live login session, write atomically without overwriting existing files, and hand off the local path to DSH's native tool executor under the current task's permissions.

Example template for the official [Baidu Netdisk stdio MCP](https://github.com/baidu-netdisk/mcp) (`mcp__<serverName>__upload_file`):

```json
{
  "local_file_path": "{path}",
  "remote_path": "/apps/mcp_server/dsh-downloads"
}
```

`{path}` expands to the downloaded file's absolute path. Feishu and other MCP upload tools work the same way using their declared parameter names.

</details>

<details>
<summary><strong>DSH Host Patch & Automatic Maintenance (Desktop / Tauri)</strong></summary>

Supported Desktop builds (`0.2.2-rc.3` / `rc.5`, `0.2.3-alpha.3` / `alpha.4`, `0.3.0-alpha.1` / `rc.1` / `rc.2` / `rc.3` / `rc.4` / `rc.5`, `0.4.0-alpha.1` / `0.4.0-rc.1`) and **DSH Tauri `0.37.2`** can apply or repair the bundled thin host patch from **Settings → Browser → Uninstall and reinstall**:

- Preflight verifies Desktop identity, exact host file hashes, and restore backups; unrecognized builds or backup conflicts refuse safely without modifying files.
- Maintenance runs from an independent worker outside the plugin directory, waits for a normal user-confirmed exit, restores original host files, applies the matching patch, and verifies live bridge health after restart.
- Web/npm installs can also run the standalone CLI directly. Full patch specs, verification, and restore commands live in [dsh-host-patch/README.md](dsh-host-patch/README.md).

0.4.0-alpha.2 and alpha.3 are covered by npm/runtime CI lanes but have no Desktop host-patch specs yet: their official installers were unavailable for anchor verification. 0.4.0-rc.1 has an exact host-patch spec derived from its verified official Windows installer.

</details>

<details>
<summary><strong>Remote Viewing & Release Verification</strong></summary>

- **Remote viewing:** Enable **Allow remote viewing** in Settings to watch a read-only JPEG stream of the session (up to 2 fps) on localhost or an isolated test environment.
- **Release evidence:** Release packing writes a sibling `<tarball>.evidence.json` containing the package version, tarball size/SHA-256, npm integrity metadata, toolchain, and dependency ranges so installers can verify released artifacts.

</details>

## Documentation

| Guide | What you'll find |
| --- | --- |
| [User Guide](docs/user-guide.md) | Installation, two-step upgrades, settings walkthrough, and troubleshooting |
| [Tool Reference](docs/tool-reference.md) | Complete `dsh_browser_*` and `web_fetch` parameters and examples |
| [Agent Skill](skills/dsh-builtin-browser/SKILL.md) | Tool selection, ref-first targeting, and step-by-step agent playbook |
| [Compatibility & Limitations](docs/limitations.md) | Supported DSH versions (`>=0.2.2-rc.3 <0.4.0-rc.2`), carrier boundaries, and known caveats |
| [Host Patch Guide](dsh-host-patch/README.md) | Desktop & Tauri patch specs, CLI install/verify/restore commands |
| [Changelog](CHANGELOG.md) | Release history and migration notes |
| [Architecture](dev-docs/architecture.md) · [Development](dev-docs/development.md) | Internal design, build pipeline, and test suite |

---

<p align="center">
  Community plugin built on <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> and <a href="https://github.com/cordiverse/cordis">Cordis</a>.<br>
  Author WeChat: <strong>hui13866591135</strong> · <a href="LICENSE">MIT License</a>
</p>
