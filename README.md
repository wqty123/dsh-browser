<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme-hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme-hero-light.svg">
    <img alt="dsh-builtin-browser: Turn the DSH sidebar browser into a shared browser for you and your agent" src="assets/readme-hero-light.svg" width="960">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/wqty123/dsh-browser/stargazers"><img src="https://img.shields.io/github/stars/wqty123/dsh-browser?style=flat-square&amp;label=Stars&amp;color=2563EB" alt="GitHub stars"></a>
  <a href="https://www.npmjs.com/package/dsh-builtin-browser"><img src="https://img.shields.io/npm/v/dsh-builtin-browser?style=flat-square&amp;label=npm&amp;color=CB3837" alt="npm version"></a>
  <a href="https://github.com/wqty123/dsh-browser/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/wqty123/dsh-browser/ci.yml?branch=master&amp;style=flat-square&amp;label=CI" alt="CI status"></a>
  <a href="docs/compatibility-matrix.md"><img src="https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.3%20%3C0.4.1--alpha.2-47848F?style=flat-square" alt="DSH compatibility"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2EA44F?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh.md">中文</a>
</p>

<p align="center">
  <a href="#why-this-instead-of-the-built-in-sidebar-browser">Why this?</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#supported-environments">Environments</a> ·
  <a href="#how-it-fits-with-dsh">How it works</a> ·
  <a href="#privacy--safety">Privacy &amp; safety</a> ·
  <a href="#documentation">Docs</a>
</p>

---

DSH's built-in sidebar browser lets **you** view a webpage next to chat. **`dsh-builtin-browser`** turns it into a **shared browser your agent can actually see, drive, remember, and hand back to you** — without leaving DSH or exposing your passwords.

## Why this instead of the built-in sidebar browser?

| | Built-in sidebar browser | `dsh-builtin-browser` |
| --- | --- | --- |
| **Who can use the page** | You only — view and browse manually | **You and your agent share the same page**, isolated per conversation |
| **Multi-step automation** | None | **Persistent JS REPL (`dsh_browser_code`)** that keeps state across steps, plus atomic tools in PTC mode |
| **Logins & CAPTCHAs** | Manual from start to finish | **One-tap human takeover** on that exact page — agent pauses, you sign in, it picks right back up |
| **Passwords & 2FA** | No agent-safe vault | **Local encrypted vault & TOTP** with exact-origin confirmed autofill (plaintext never enters chat) |
| **Quoting web content** | Copy-paste text or bare URLs | **Rich web references** for paragraphs, tables, links, and math formulas with jump-back links |
| **Tabs, screenshots & downloads** | Basic page display | **Multi-tab control, screenshots, cookies, and authenticated downloads** on Desktop & Web Electron |
| **When a surface is limited** | — | **Honest feedback** on single-tab Chrome Web instead of silently opening another window |

## Quick start

Desktop and Web use separate DSH profiles. Install **`dsh-builtin-browser@2.0.1`** for the one you use:

```sh
# DSH Desktop / DSH Tauri
dsh plugin --profile desktop add dsh-builtin-browser@2.0.1

# DSH Web
dsh plugin --profile web add dsh-builtin-browser@2.0.1
```

> **Requirements:** DeepSeek Harness **`>=0.2.2-rc.3 <0.4.1-alpha.2`** and Node.js **`^24.22.3 || >=26.13.1`**.

**Already have an older version installed?** Remove it first, then install `2.0.1`:

```sh
dsh plugin --profile desktop remove dsh-builtin-browser   # or --profile web
dsh plugin --profile desktop add dsh-builtin-browser@2.0.1
```

**On DSH Desktop:** To turn on native sidebar views, multiple tabs, and screenshots, save your work and apply the bundled host patch from **Settings → Browser → Uninstall and reinstall** (see the [Host Patch Guide](dsh-host-patch/README.md) if you prefer the CLI). Prefer not to patch Desktop? You can point the plugin at your local Chrome or Edge instead.

On a fresh Desktop install, DSH selects Edge first, then Chrome. Enable the [browser extension](docs/extension-browser.md) to use your everyday sign-ins. If neither browser is installed, DSH keeps the sidebar. A disconnected extension stops browser commands until you reconnect or choose a separate profile.

## Supported environments

<p align="center">
  <img src="assets/browser-carriers.svg" alt="Browser environments: Desktop sidebar, Web Electron, Chrome Web, and local Chrome or Edge" width="960">
</p>

Works with DeepSeek Harness **`>=0.2.2-rc.3 <0.4.1-alpha.2`** (tested on `0.4.0-rc.2` and `0.4.1-alpha.1`).

| Environment | Best for | What to expect |
| --- | --- | --- |
| **DSH Desktop** | Everyday browsing & complex tasks | Native sidebar browser with multiple tabs, screenshots, downloads, and cookies (with the optional Desktop host patch). |
| **Web Electron** | Full automation from Web mode | Isolated Electron browser with full multi-tab, screenshot, download, and cookie support. |
| **Chrome Web (`dsh web`)** | Quick lookups & reading | Lightweight single-tab sidebar view for navigating, reading, clicking, typing, and quoting pages. Switch to Desktop, Web Electron, or local Chrome/Edge when you need screenshots, downloads, or multiple tabs. |

## How it fits with DSH

DeepSeek Harness provides the chat workspace, sidebar, and plugin runtime. `dsh-builtin-browser` plugs directly into it and adapts automatically to whichever tool mode you use:

- **Default (Code REPL mode):** Gives your agent a persistent JavaScript REPL (`dsh_browser_code`) plus four everyday shortcuts — open a page, take a screenshot, fetch content, and ask you to take over. It keeps variables between steps and uses far less context than dozens of separate tools.
- **PTC mode:** When DSH runs with its programmatic tool executor, the plugin exposes seven focused tools (`open`, `tabs`, `snapshot`, `do`, `web_fetch`, `screenshot`, `request_takeover`) while keeping `dsh_browser_code` available when you need lower-level control.

Specialized tool groups (forms, cookies, references, and more) load only when needed via `dsh_browser_load_tools`.

## Privacy & safety

- **Local-only telemetry:** Diagnostics and usage records stay on your machine. Nothing is uploaded automatically.
- **Encrypted local vault:** Saved passwords and 2FA codes are encrypted locally (using your OS keychain when available) and only filled on exact-origin matches after confirmation.
- **You stay in charge:** Logins, 2FA, and CAPTCHAs are handed over to you rather than bypassed automatically. Arbitrary page-script execution and metadata-only audit receipts are both **off by default**.

You can also import passwords locally from a Chromium or Firefox CSV export:

```sh
node tools/import-password-csv.mjs <passwords.csv> --dry-run
```

## Documentation

| Link | Description |
| --- | --- |
| [User Guide](docs/user-guide.md) | Setup, upgrades, settings, and troubleshooting |
| [Tool Reference](docs/tool-reference.md) | Parameters and examples for all browser tools |
| [Compatibility Matrix](docs/compatibility-matrix.md) | Detailed version and environment support |
| [Known Limitations](docs/limitations.md) | Current boundaries, caveats, and workarounds |
| [Host Patch Guide](dsh-host-patch/README.md) | Applying, checking, and restoring the Desktop patch |
| [Changelog](CHANGELOG.md) | Release history and technical details |
| [Issues](https://github.com/wqty123/dsh-browser/issues) | Bug reports and feature requests |

---

<p align="center">
  Built for <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> and <a href="https://github.com/cordiverse/cordis">Cordis</a>.<br>
  WeChat: <strong>hui13866591135</strong> · <a href="LICENSE">MIT License</a>
</p>
