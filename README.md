<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme-hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme-hero-light.svg">
    <img alt="dsh-builtin-browser: A live browser inside your DeepSeek Harness sidebar" src="assets/readme-hero-light.svg" width="960">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/wqty123/dsh-browser/stargazers"><img src="https://img.shields.io/github/stars/wqty123/dsh-browser?style=flat-square&amp;label=Stars&amp;color=2563EB" alt="GitHub stars"></a>
  <a href="https://www.npmjs.com/package/dsh-builtin-browser"><img src="https://img.shields.io/npm/v/dsh-builtin-browser?style=flat-square&amp;label=npm&amp;color=CB3837" alt="npm version"></a>
  <a href="https://github.com/wqty123/dsh-browser/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/wqty123/dsh-browser/ci.yml?branch=master&amp;style=flat-square&amp;label=CI" alt="CI status"></a>
  <a href="docs/compatibility-matrix.md"><img src="https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.3%20%3C0.4.0--rc.2-47848F?style=flat-square" alt="DSH compatibility"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2EA44F?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh.md">中文</a>
</p>

<p align="center">
  <a href="#what-it-does">What it does</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#supported-environments">Environments</a> ·
  <a href="#how-it-fits-with-dsh">How it works</a> ·
  <a href="#privacy--safety">Privacy &amp; safety</a> ·
  <a href="#documentation">Docs</a>
</p>

---

**`dsh-builtin-browser`** puts a live browser right inside the **DeepSeek Harness (DSH)** sidebar. You and your agent share the same page — watch it browse, step in whenever a login or CAPTCHA pops up, and keep your passwords safe on your own machine.

## What it does

- **Browse side by side with your agent.** Open real websites in the DSH sidebar and watch every navigation, click, and form fill as it happens.
- **Step in effortlessly.** When a site asks for a sign-in, 2FA code, or CAPTCHA, control hands over to you and picks right back up when you're done.
- **Keep passwords private.** Save logins and TOTP codes in a local encrypted vault. Autofill works only on exact matching sites after your confirmation — plaintext passwords never enter the chat or model context.
- **Run fast, stateful automation.** A persistent JavaScript REPL keeps variables and page context across steps, so multi-step workflows stay quick and predictable.
- **Quote the web into your chat.** Select paragraphs, tables, links, or math formulas right on the page and drop clean references into your conversation.
- **Fetch pages and downloads cleanly.** Read HTML or PDF pages directly and save authenticated downloads without overwriting existing files.

## Quick start

Desktop and Web use separate DSH profiles. Install **`dsh-builtin-browser@2.0.0`** for the one you use:

```sh
# DSH Desktop / DSH Tauri
dsh plugin --profile desktop add dsh-builtin-browser@2.0.0

# DSH Web
dsh plugin --profile web add dsh-builtin-browser@2.0.0
```

> **Requirements:** DeepSeek Harness **`>=0.2.2-rc.3 <0.4.0-rc.2`** and Node.js **`^24.22.3 || >=26.13.1`**.

**Already have an older version installed?** Remove it first, then install `2.0.0`:

```sh
dsh plugin --profile desktop remove dsh-builtin-browser   # or --profile web
dsh plugin --profile desktop add dsh-builtin-browser@2.0.0
```

**On DSH Desktop:** To turn on native sidebar views, multiple tabs, and screenshots, save your work and apply the bundled host patch from **Settings → Browser → Uninstall and reinstall** (see the [Host Patch Guide](dsh-host-patch/README.md) if you prefer the CLI). Prefer not to patch Desktop? You can point the plugin at your local Chrome or Edge instead.

## Supported environments

<p align="center">
  <img src="assets/browser-carriers.svg" alt="Browser environments: Desktop sidebar, Web Electron, Chrome Web, and local Chrome or Edge" width="960">
</p>

Works with DeepSeek Harness **`>=0.2.2-rc.3 <0.4.0-rc.2`** (tested on `0.4.0-rc.1`).

| Environment | Best for | What to expect |
| --- | --- | --- |
| **DSH Desktop** | Everyday browsing & complex tasks | Native sidebar browser with multiple tabs, screenshots, downloads, and cookies (with the optional Desktop host patch). |
| **Web Electron** | Full automation from Web mode | Isolated Electron browser with full multi-tab, screenshot, download, and cookie support. |
| **Chrome Web (`dsh web`)** | Quick lookups & reading | Lightweight single-tab sidebar view for navigating, reading, clicking, typing, and quoting pages. Switch to Desktop, Web Electron, or local Chrome/Edge when you need screenshots, downloads, or multiple tabs. |

If a task asks for something your current window can't do (like taking a screenshot in the single-tab web view), the plugin tells you clearly instead of silently falling back to another window.

## How it fits with DSH

DeepSeek Harness provides the chat workspace, sidebar, and plugin runtime. `dsh-builtin-browser` plugs a real browser into it and adapts automatically to whichever tool mode you use:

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
