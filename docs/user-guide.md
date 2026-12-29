# User guide

## Installation

Desktop and Web are independent profiles; install separately when using both. The commands below install the version currently published on npm; this document describes 2.0 functionality.

```sh
dsh plugin --profile desktop add dsh-builtin-browser
dsh plugin --profile web add dsh-builtin-browser
```

<a id="先移除再安装"></a>

### Remove before installing

DSH refuses duplicate installation (`already-installed`) and does not update automatically. When a version already exists, save work in progress, run `remove` in the profile that needs the update, then add the target version. The example below uses Desktop; replace `VERSION` with the published target version, and replace `desktop` with `web` when updating Web.

```sh
dsh plugin --profile desktop remove dsh-builtin-browser
dsh plugin --profile desktop add dsh-builtin-browser@VERSION
```

Restart the corresponding DSH instance. Do not delete all of `DSH_HOME` merely to update; it contains that instance's configuration and site session data. The Desktop host patch and the plugin in the profile are separate concerns; after updating Desktop, also check bridge and patch status under **Settings → Browser**.

<a id="升级到-0416"></a>
<a id="upgrade-to-0416"></a>

Looking for upgrade notes for old 0.4.16? See [the changelog from that time](../CHANGELOG.md).

## Desktop sidebar (Windows / macOS)

1. Select **DSH sidebar** under **Settings → Browser**, then open the conversation's browser sidebar.
2. Ask the Agent to open an address. When the host provides a drivable sidebar, the Agent and you operate the same page; opening links does not create a standalone Electron window.
3. If the bridge is too old or not ready, save your work and use **Uninstall and reinstall** in Settings. On macOS, maintenance uses the system quit request; Windows also uses normal exit. If DSH warns about active tasks, you can cancel exit; maintenance never force-ends the session.
4. After startup, inspect bridge and host-patch results. When failures repeat, preserve diagnostics and first verify the DSH version and build; do not manually overwrite `app.asar` or copy backups from old versions.

### What the host patch does

Supported Desktop builds can use the plugin-bundled patch to enable native sidebar views, real child tabs with opener, background session rendering, and the Desktop main extension. The patch changes only local DSH files and does not require modifying the upstream repository. Targets and backups are verified before application; mismatches are refused. A public version string is not a compatibility guarantee; see [Compatibility and boundaries](limitations.md#host-and-installation).

If your deployment does not permit host modification, do not run the patch flow. Use sidebar capabilities the host already supports; when a capability is missing, tools explain why. Manual browsing still works, or explicitly choose Chrome / Edge in an environment where that is allowed.

## Web sidebar

Open the sidebar browser in a `dsh web` conversation. You can manually visit supported pages, click links, fill supported forms, and send selection references. Site pages run inside an isolated iframe and cannot read DSH session credentials or application storage.

The Web sidebar is not a remote Desktop: it provides only child tabs that do not depend on opener, and provides no native CDP. If page functionality depends on popup handles, cross-window messages, or APIs unavailable to the sandbox, DSH will not open it externally for you. When a task needs native control, use a supported Desktop sidebar or explicitly choose Chrome / Edge on the machine running DSH.

## Sidebar browser controls

The shared sidebar chrome is used by the Web sidebar and Electron-backed sidebar views, including the Desktop native sidebar. Controls that a carrier does not implement are hidden instead of shown as no-ops.

- **Navigation** — Back and Forward follow the page history; Reload reloads the current address and turns into Stop while a page is loading. The address bar accepts an address or a search phrase and previews the resolved target or search before submission; a loading bar appears while the page loads.
- **Find in page** — `Ctrl+F` (`Cmd+F` on macOS) opens the find bar. It shows the active match and total as `active/matches` (for example `2/5`). Enter and Shift+Enter move forward and backward through matches, wrapping around; Escape closes the bar and clears the highlight. The Previous, Next and Close buttons do the same with the mouse.
- **Zoom** — `Ctrl+=` / `Ctrl+-` / `Ctrl+0` (also with `+`, `-`, and Cmd on macOS) zoom the page in, out, or back to 100%. The **More actions** menu has the equivalent Zoom row: Zoom out, the current percentage, Zoom in and Reset. Zoom applies to page content, not DSH's own UI, and is remembered per exact `http(s)` origin (scheme, host and port) in local storage. The supported range is **50%–200%** in 10-point steps; Reset returns to 100%. The 300% value in the older shared-browser feature table is not a 2.0 promise. Display controls require an `http(s)` page origin and are hidden on other addresses.
- **Mobile layout** — Where the carrier reports mobile layout support, More actions can reload the site with a mobile user agent. This is a layout toggle, not the device-emulation preset picker deferred to 2.1.

## Standalone Electron window

Select **Standalone Electron window** in Settings. After the first selection, the plugin automatically downloads the Electron runtime into `DSH_HOME/dsh-builtin-browser-host/electron-runtime`; this happens only after explicit selection. Installing the plugin itself neither accesses the network nor runs install-time scripts. Environment check shows “downloading / preparation failed / ready”; failures can be retried there, and `ELECTRON_PATH` can point to an existing bare Electron. The window uses a plugin-managed profile and does not read everyday Chrome / Edge login state.

This window has its own toolbar: Back, Forward, Reload (Stop while a page is loading), the address bar with suggestions, the tab strip, and the in-page find bar. `Ctrl+F`, `Ctrl+=`, `Ctrl+-`, `Ctrl+0`, and `Ctrl+Shift+T` (reopen the most recently closed tab) work while the page has focus. Zoom shortcuts use the same 50%–200% range; the percentage row and per-origin memory belong to the sidebar chrome above. Right-clicking a page opens the basic menu (open link in new tab, copy link address, copy image, back, forward, reload) together with the reference actions.

## Chrome / Edge: separate profile or your own browser

Explicitly choose Chrome or Edge in Settings. By default it uses a DSH-managed separate profile, independent of your everyday browser login state.

To use an already signed-in browser, choose the personal-profile preference and click **Install extension** when needed. If the extension is not loaded yet, follow the browser prompt to enable Developer mode, choose **Load unpacked**, and select the folder opened by Settings; when already connected, no repeated action is needed. No pairing token copying or terminal command is required. When organizational policy blocks extension loading, you can continue using the separate profile.

Each new session chooses its carrier only at the start: when the extension is unavailable it uses CDP on the separate profile rather than directly debugging the personal profile; if the extension connects later, the already running CDP session is not switched away. Session cleanup never closes your personal browser windows or pre-existing tabs.

## Selecting and referencing web content

1. Select text, tables, or formula-containing content in the sidebar, then choose to add it to the conversation in the floating bar.
2. Before sending, check reference capsules and comments. A reference preserves the content at send time rather than fetching the page body again later.
3. After sending, hover for a preview or click **Return to original page**. If the original tab no longer exists, the plugin tries to open the source in the current session; when the page changed or the selection cannot be relocated, the saved content remains visible.

## Saved sign-ins

Advanced settings can also enable **action audit evidence**. This is off by default; when enabled, the plugin appends metadata-only action receipts to `audit-receipts.jsonl` across restarts. Receipts correlate tool, session, carrier, policy revision, page-document epoch, outcome, and error code, but never store page content, cookies, passwords, typed text, screenshots, or tool arguments. The local audit export/clear route is restricted to direct loopback callers.

The settings page can save sign-ins into an encrypted vault. Manual entries stay inside the collapsed advanced form; the sidebar can also ask whether to save a login after a native form submit, or after a login button/Enter activation followed by a POST, PUT, or PATCH request. That prompt means a sign-in-shaped submission was observed, not that the server accepted the password, so check the result before saving. Entries never store plaintext passwords. On supported hosts the vault master key is protected by the operating-system keychain; unsupported hosts can use the explicit file-key fallback. Choose **Require OS key protection** when that fallback must be refused.

One-click filling matches the complete current origin exactly and does not submit the form. Agent filling is off by default. When **Confirm each time** is enabled and arbitrary JavaScript execution is off, the Agent may request a fill; the user must approve the visible confirmation, and the password is never returned to the model, logs, receipts, or tool output. Filling still places the password in the page input, so a malicious page script or browser extension remains outside the plugin's trust boundary.

## Common settings

| Setting | Purpose |
| --- | --- |
| Quiet mode | Agent operations do not move the system mouse or raise foreground windows. Browser-owned prompts remain outside plugin control. |
| Allow remote viewing | Provides a read-only view without handing Agent control to the viewer. |
| Agent permissions | Decide whether scripts, downloads, and login-state reads/writes are allowed according to deployment needs. |
| Local-browser window mode | Controls only Chrome / Edge launched with the DSH separate profile; it is not a headless switch for the sidebar. |
| Download delivery | Hands saved files to upload tools configured in DSH, following the original task permissions. |

`browser.channel` defaults to `sidebar`; legacy `bundled` and `auto` also mean sidebar only. External browsers are explicitly selected with `chrome` or `edge`, and the standalone window with `electron`. Tabs in different sessions are independent; sidebar site login state can be shared inside the same `DSH_HOME`, while Desktop and Web persist separately and never copy each other.

## Examples for the Agent

> Open https://example.com, summarize the page's main content, and preserve the source.

Common browser tools are available by default. Load more actions by group when needed; use `dsh_browser_do` for fixed steps and `dsh_browser_code` (standard mode) or DSH's `run_code` (PTC mode) for programs with loops or conditions. After submit-like actions, inspect page feedback or server responses; “clicked” must not be treated as “submitted”. Sign-in, CAPTCHA, and sensitive confirmation are handled by the user.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| Bridge too old or disconnected after Desktop upgrade | Check bridge and patch status in Settings; save tasks and reinstall on a compatible host. |
| Page opens manually, but the Agent reports native carrier unavailable | The manual Web sidebar is not a CDP tool carrier. Use Desktop with native-control support, or explicitly choose Chrome / Edge. |
| After switching conversations, a prompt says the panel is not displayed | On hosts without background rendering support, first display the conversation that initiated the operation. |
| Local browser opens without the previous login state | Check whether the current mode is extension/personal profile or CDP/separate profile; an extension connecting later affects only the next new session. |
| A site cannot sign in or open a kind of child tab | Web sandbox capabilities are limited; use supported Desktop or a local browser, and leave CAPTCHA to the user. |

More: [Tool reference](tool-reference.md) · [Compatibility and boundaries](limitations.md) · [Build and test](https://github.com/wqty123/dsh-browser/blob/master/dev-docs/development.md)
