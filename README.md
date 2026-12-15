<p align="center">
  <img src="https://img.shields.io/github/stars/wqty123/dsh-browser?style=flat&amp;label=%E2%98%85&amp;color=08C" alt="GitHub stars">
  <img src="https://img.shields.io/npm/v/dsh-builtin-browser?style=flat&amp;label=npm&amp;color=CB3837" alt="npm version">
  <img src="https://img.shields.io/badge/license-MIT-2EA44F?style=flat" alt="MIT License">
  <img src="https://img.shields.io/badge/DSH-Plugin-47848F?style=flat" alt="DeepSeek Harness plugin">
</p>

<p align="center"><sub><a href="README.zh.md">中文</a> · English</sub></p>

# Browser plugin for DeepSeek Harness

Browse in the DSH sidebar and add formatted page selections to the conversation. On supported Desktop hosts, the Agent operates the same page you are watching; tabs and action history belong to their own tasks. [1.2.0 release changes](CHANGELOG.md)

Release packing writes a sibling `<tarball>.evidence.json` with the package version, tarball byte count/SHA-256, npm integrity metadata, toolchain, and dependency ranges; publish that evidence beside the tarball so installers can verify what was released.

![Browser carriers: Desktop sidebar, isolated Web sidebar, and explicitly selected Chrome or Edge](assets/browser-carriers.svg)

## Quick start

Desktop and Web use separate DSH profiles. These commands install the version currently published on npm:

```sh
dsh plugin --profile desktop add dsh-builtin-browser
dsh plugin --profile web add dsh-builtin-browser
```

If the plugin is already installed, run `dsh plugin --profile desktop remove dsh-builtin-browser` before adding the target version; replace `desktop` with `web` for Web. See the [update steps](docs/user-guide.md#remove-before-installing).

**Desktop (Windows / macOS).** Use **DSH sidebar** by default. When the bridge needs repair, save active work and use the available **Uninstall and reinstall** action in **Settings → Browser**. Supported builds can use this to apply the host patch bundled with the plugin; it modifies local DSH files and is not required for Chrome or Edge. When tasks are running, DSH prompts and the user confirms whether to quit. Recheck bridge status after a host update.

**Web (`dsh web`).** Open the browser from the DSH sidebar to navigate, select content, and send references inside an isolated page. That page provides neither native CDP nor opener-dependent child tabs. When a task truly needs CDP, use a supported Desktop sidebar or explicitly select a local browser.

## Choose a browser

| Option | How it is used |
| --- | --- |
| DSH sidebar (default) | Uses the current host's sidebar. Missing capabilities are reported with reasons; no separate browser window is opened. |
| Local Chrome / Edge | Uses a DSH-managed separate browser profile by default. To prefer your own browser, the optional extension can reuse login state; when the extension is unavailable, new sessions use the separate profile. |
| Standalone Electron window | Uses a plugin-managed separate window. After first selection, the Electron runtime is prepared once automatically; Environment check shows download state and retry. |
| Bundled browser / Auto (legacy settings) | Both are compatibility aliases for sidebar-only behavior; neither downloads Electron nor automatically selects an external browser. |

## Reference web content in a conversation

Select page content in the sidebar, then use the floating bar to add the selection to the conversation. Supported selections preserve paragraphs, links, tables, formulas, and other formatting. After sending, only reference capsules are shown rather than repeated quote text; hover for a preview, or click **Return to original page** to open the source and locate the selection. When the source changes, the saved preview remains available.

## Browser settings

- **Environment check** shows the selected carrier, sidebar bridge state, and detected Chrome / Edge installations.
- **Quiet mode** avoids raising the host window. With DSH sidebar selected, opening a URL reveals the target conversation's sidebar page, and explicit tab switching selects the corresponding sidebar tab. External-browser window behavior applies only to explicitly selected Chrome / Edge: in quiet mode its first window opens off-screen, neither stealing focus nor covering the display while pages render normally; Agent navigation or tab switching does not move it. When you select a tab in the panel or the Agent requests human takeover, it moves onto the primary display.
- **Presentation** provides sidebar auto-expansion, closing the browser with the session, Agent cursor, and remote viewing switches.
- **Agent permissions** controls page scripts, file downloads, and login-state reads/writes. Arbitrary JavaScript execution is a high-risk permission and is off by default; Agent use of saved passwords is disabled unless **Confirm each time** is explicitly selected.
- **Credentials** manages saved sign-ins in an encrypted vault. The vault key is protected by the operating-system keychain when available, with a file-key fallback on unsupported hosts; **Require OS key protection** refuses that fallback. One-click filling requires the exact site origin, does not submit forms, and never exposes passwords to the Agent or tool results. Chromium/Firefox-shaped password CSV exports can be imported locally with `node tools/import-password-csv.mjs <passwords.csv> --dry-run` and then without `--dry-run`; the importer reports counts only and the plaintext CSV should be deleted after verification. Vaults protected by Desktop-only Electron safeStorage must be migrated inside the running host first; the importer refuses them rather than weakening protection. Vault, history, and reference mutations are serialized across local DSH instances so concurrent writes are not silently lost.
- **Advanced settings** provides browsing history, coordinate-click and drag permission, sign-in persistence and window mode for explicitly selected Chrome / Edge. The delivery form validates and saves tool name, argument template, failure handling, and site rules together.

On the local machine or in an isolated test environment, enable **Allow remote viewing** and use DSH's viewing entry to watch a read-only view of the session. The image refreshes as JPEG at up to two frames per second.

## Download delivery

In **Advanced settings → Delivery**, enter the name of an upload tool connected to DSH and configure the destination directory according to that tool's parameters. Automatic delivery uses DSH's native tool executor and preserves the current task's tool permissions. Files are first saved locally, then handed to the selected tool; results include the local path and the upload tool's complete return value.

DSH sidebar downloads use the login state of the browser session owning the target page, save files in parts, commit them to the target location after completion, and preserve existing files with the same name.

For example, the official Baidu Netdisk stdio MCP upload tool uses this argument template:

```json
{
  "local_file_path": "{path}",
  "remote_path": "/来自：mcp_server/DSH下载"
}
```

`{path}` is replaced with the downloaded file's absolute path. `remote_path` is the destination folder. Use the tool name actually registered in DSH, in the form `mcp__<serverName>__upload_file`. [Baidu Netdisk MCP parameters](https://github.com/baidu-netdisk/mcp)

Feishu destinations can use an MCP tool with file-upload capability; fill the argument template according to the fields declared by that tool.

## Browser tools

Common `dsh_browser_*` tools are available by default. Load the rest by group with `dsh_browser_load_tools`, or execute fixed steps with `dsh_browser_do`. For loops, conditions, or concurrent reads, use `dsh_browser_code` in standard mode or the host's `run_code` in DSH PTC mode.

When sign-in, CAPTCHA, or another human-only operation is required, ask the Agent to request takeover; the plugin does not solve verification automatically. Cookie login-state export uses a short-lived opaque handle rather than exposing cookie values. Saved-password filling is available only for the exact current origin after fresh user confirmation; the password is filled into the page but is never returned to the model.

## DSH host patch

Windows / macOS Desktop Settings → Browser provides one fixed **Uninstall and reinstall** button:

- Preflight verifies Desktop identity, host files, and restore backups, then captures the exact plugin dependency source from the current Desktop profile. Missing dependencies are explicit refusals: no maintenance files are written and no substitute source is selected. Packed installation uses `resources/app.asar` as authoritative and does not trust stale extracted directories.
- The standalone maintenance process, installer, and host patch are staged outside the plugin directory. After one normal exit, it removes the profile plugin, restores original host files, applies the bundled version-matched patch for **DSH 0.2.2-rc.3 / 0.2.2-rc.5 and versioned alpha/RC builds through 0.3.0-rc.2**, then adds the plugin back from the captured dependency source; the original precise restore baseline is retained, and backup conflicts refuse maintenance.
- Settings continues to show `not-installed` / `pending-restart` / `loaded` / `failed` main-extension state. Web host-patch controls and manual terminal install/restore entries are unchanged.
- Maintenance retains normal exit and task confirmation: cancelling exit or leaving processes running means no installation. After restart, it validates the endpoint for the current DSH home, new process PID, host `loaded` state, package version, and live bridge-code digest.

Patches are selected by exact host package version and original-file verification; anchor mismatches fail safely. The rc.5 Desktop original-file hashes come from a source build and have not been checked against every published desktop installer. See the [host-patch notes](dsh-host-patch/README.md) and [#36 integration and acceptance record](https://github.com/wqty123/dsh-browser/blob/master/dev-docs/pr64-extension-status.md).

Revision 9 includes `childTabs` v2 and sidebar sessions persisted by `DSH_HOME`: child pages preserve opener, messaging, named targets, POST, and close semantics without replaying URLs or creating extra windows; workspaces in the same home share sign-in, and session cookies without expiry are saved and restored across restarts. Each partition is restored only once, and page loading is blocked until completion; later checkpoints save only live cookies and do not replay signed-out login state. Invalid entries are skipped individually; read failures retain `.bak` after bounded retries and continue running. The plugin detects persistence capability and keeps the original in-memory session when unsupported. Safe upgrades and exact restore are supported for revisions 2 / 3 / 4 / 5 / 6 / 7 / 8. Unsupported native opener requests explicitly return `BROWSER_NATIVE_CHILD_UNAVAILABLE`; explicit URL-only behavior is unchanged. See [integration and acceptance](https://github.com/wqty123/dsh-browser/blob/master/dev-docs/pr64-native-children.md).

Background browser operations use `ctx.sidebarRight.holdRendering(sessionId)` when capability detection supports it and do not switch the user's current conversation; unpatched hosts retain existing behavior.

Web/npm installations can run the standalone CLI from the package directory; patch notes, verification/restore commands, and upstream source patches are in [dsh-host-patch/README.md](dsh-host-patch/README.md).

## Documentation

- [User guide](docs/user-guide.md)
- [Tool parameters and examples](docs/tool-reference.md)
- [Tool selection, page targeting, and action steps](skills/dsh-builtin-browser/SKILL.md)
- [Architecture](https://github.com/wqty123/dsh-browser/blob/master/dev-docs/architecture.md)
- [Compatibility and operating conditions](docs/limitations.md)
- [Build and test](https://github.com/wqty123/dsh-browser/blob/master/dev-docs/development.md)

This project is a community plugin built on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) and [Cordis](https://github.com/cordiverse/cordis). Thanks to contributors who submit issues, reproduction steps, and patches.

Author WeChat **hui13866591135** · [MIT License](LICENSE)
