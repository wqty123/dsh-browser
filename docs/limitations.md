# Compatibility and boundaries

<a id="host-and-installation"></a>
<a id="宿主与安装"></a>

## Host and installation

- **DSH version requirement:** current `2.0` releases require DSH **`>=0.2.2-rc.3 <0.4.1-alpha.2`** (CI continuously validates `0.2.2-rc.3`, `0.2.2-rc.5`, `0.2.3-alpha.3`, `0.2.3-alpha.4`, `0.3.0-alpha.1`, `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3`, `0.3.0-rc.4`, `0.3.0-rc.5`, `0.4.0-alpha.1`, `0.4.0-alpha.2`, `0.4.0-alpha.3`, `0.4.0-rc.1`, `0.4.0-rc.2`, and `0.4.1-alpha.1`; DSH evaluates prereleases inside this range). Desktop shells still embedding `0.2.2-rc.1` (such as `dataelement/dsh-desktop` 0.14.0) should wait for the shell to upgrade its base, or remain on `0.5.8` for now.
- **Desktop:** Windows and macOS provide in-settings bridge maintenance. Available functionality depends on host-exposed interfaces and bridge state. Host patches are verified against supported DSH **0.2.2-rc.3 / rc.5, 0.2.3-alpha.3 / alpha.4, and 0.3.0-alpha.1 / rc.1 / rc.2 / rc.3 / rc.4 / rc.5 and 0.4.0-alpha.1, 0.4.0-rc.1, 0.4.0-rc.2 and 0.4.1-alpha.1** builds; arbitrary artifacts with the same version string are not promised to apply. The rc.5, 0.4.0-alpha.1, 0.4.0-rc.1, 0.4.0-rc.2 and 0.4.1-alpha.1 Desktop patch baselines come from their installed Windows Desktop `resources/app.asar`; arbitrary repackaged artifacts with the same version string are not promised to apply. Unrecognized files, backups, or conflicting modifications are refused rather than force-installed. The 0.4.0-alpha.2 and alpha.3 lanes are covered by the npm/runtime CI checks; their official Desktop installers were unavailable, so their host-patch fixtures remain pending.
- **Web:** the proxied sidebar can be navigated, observed, clicked, and typed into by the agent through the authenticated guest command channel. This is not CDP: input is synthetic DOM input, and screenshots, downloads, cookie export/import, native tabs, native views, and opener semantics are unavailable. The Web host patch does not upgrade an iframe into a native browser.
- **Desktop defaults.** With no saved settings, Desktop prefers installed Edge, then Chrome, through the extension. If neither is installed, Desktop uses the sidebar. Legacy `bundled` and `auto` settings retain the interactive sidebar. Standalone Electron requires explicit selection and downloads its runtime once.
- **Native child tabs:** Desktop hosts with protocol support place real browser child pages in the same sidebar. Web and older hosts with only URL notification support only child tabs that do not depend on opener; they do not fabricate window handles or cover the original tab to impersonate a new one. See the [child-tab contract](child-tabs.md).
- **Quiet mode:** plugin operations do not steal system focus or move the system mouse. Browser debugging infobars, permission prompts, download prompts, and similar UI remain outside plugin control.

## Web isolation and site compatibility

Pages and nested iframes are proxied. Site cookies are held by the plugin, which does not read the DSH application's own credentials. DSH 0.2.3's Host fence rejects `Origin: null` / cross-site requests from isolated origins; the plugin therefore uses the host-supported `webserver/request` hook to take over early only on exact guest-proxy routes whose requests carry the random capability injected into the owning application document. Only the authenticated owning document can renew that capability; guest requests themselves cannot. The client revokes it immediately when the page closes, and abnormal disconnects still expire after at most five idle minutes. Other routes and requests with missing/wrong capabilities continue through the original fence. The sandbox does not enable `allow-same-origin`; pages remain in an opaque origin and cannot reach DSH same-origin storage or APIs.

Pages depending on cross-window sign-in, workers, trusted browser input, or other restricted capabilities may still need the Desktop native sidebar or a local browser. Synthetic Web-sidebar clicks and keys are real page events but are not Chromium trusted input.

Nested documents remain constrained by response sandboxing. Because same-origin ancestors cannot be distinguished semantically through `frame-ancestors`, the guest route does not use `frame-ancestors` to forbid all external embedding; the isolation boundary is not a clickjacking guarantee.

## Login state and takeover

- Desktop native sidebar and Web proxy each persist site login state under `DSH_HOME`. Sidebars belonging to the same DSH instance share site sign-in, not separated by task; Desktop and Web do not import from each other. Saved session cookies are not given artificial expiry times; explicit sign-out and real expiry still apply. Do not share or upload the state directory.
- A separate profile for local Chrome / Edge is not the user's personal profile. Only a working personal-browser extension can reuse the latter; managed-CDP sessions (the separate-profile mode) do not have the personal browser's login state. The personal-profile mode no longer falls back to a separate profile when the extension is unavailable.
- Persistent sessions are not `dsh_browser_auth` import/export; that tool remains subject to independent read/write permissions and current-site scope. Export is refused when the URL is unclear rather than broadening scope.
- CAPTCHA, sliders, sign-in, and other sensitive confirmations are handled by human takeover. The plugin does not bypass site verification or resubmit sensitive actions.
- Interception recognition is best-effort page-feature detection: non-recognition does not prove there is no interception. `dsh_browser_open` retries once in a new session after a pause only for access-denied classes (403/429/“Access denied”); human verification is left to human takeover; IP/network blocks (such as a datacenter IP being refused) are environment limits and are neither retried nor bypassed — use the alternative public sources listed in the result (site APIs, search results, archives). The new session does not clear cookies in the browser profile.

## Screenshots

Screenshots and sizing depend on the selected carrier. The Desktop sidebar may return PNG when JPEG is requested; read the returned media type. Full-page screenshots can fail in some software-compositing environments; use viewport screenshots when necessary. The Web guest has no screenshot API; read-only remote preview is not a substitute for carrier screenshots.

## Permissions and gates

- `dsh_browser_restrict` is a **soft guardrail** against mistakes, not a security boundary: the model can remove the allowlist itself. For a restriction the model cannot change with tools, use the three action switches under “What the Agent can do” in Settings (they are written to the settings document, and no `dsh_browser_*` tool writes it), or deployment-level `tool-browser` configuration `allowedActions` (see the comments in `cordis.patch.yml`).
- **This boundary must be stated precisely:** settings use a local HTTP endpoint. Writes require a same-origin `Origin` (so a bare HTTP client cannot write), but **same-origin pages still can write** — this is inherent to exposing an HTTP endpoint, **not a credential system**, and the panel says so.
- When the settings document **exists but cannot be understood** (corrupt JSON, partially written, unreadable permissions), all four **gate** switches (`credentials.allowRead` and the three action switches) are treated as **off**, while other settings use defaults — “the operator's intent cannot be read” does not mean “the operator allowed everything”. A **missing** file (first run) still uses defaults. A gate field with the wrong type (`"false"` string, `null`, number) is likewise **off**; if the entire containing **section** is written as a non-object (such as `actions: false`), it is also **off**, rather than treating every switch inside as absent and taking permissive defaults.

## Downloads and save paths

- `dsh_browser_download` permits only HTTP(S) targets and carries the browser session's login state. Embedded and system-browser carriers use `fetch` in a fresh isolated JavaScript world, so the page cannot monkey-patch the download path while Chromium still applies the document's cookies, CORS and referrer policy; the desktop bridge uses Chromium's session network stack directly. Redirect evidence is carried explicitly by the direct-network carrier, and non-HTTP(S) redirects are refused. Isolated-world carriers omit network provenance because service workers and cache can make response bytes browser-mediated rather than server evidence.
- `savePath` must be an **absolute path** inside `downloadDir` (default: the system Downloads directory, recognizing `Downloads`/`下载`/`下載` and `XDG_DOWNLOAD_DIR`; override with `downloadDir`) and **never overwrites an existing file**; `dsh_browser_screenshot`'s `savePath` uses the same admission gate.
- The single-file limit is **256MB** (with early refusal by Content-Length). Desktop-bridge downloads stream through an exclusive random temporary file; isolated-world carriers bound each renderer chunk and commit only after the transfer. Downloads and screenshots never overwrite existing `.part` or final files.
- Admission also resolves a path's **real ownership**: symlinks inside `downloadDir` cannot redirect writes outside the directory, and dangling links are refused (interpreted as “name already occupied”, not “path free”). Final filenames that Windows would silently reinterpret are refused on every platform: trailing dots/spaces, alternate data streams or other Windows-invalid characters, reserved device names, and names whose meaning changes between slash and backslash separator parsing.

## Local-browser window mode

`browser.headless` applies only to standalone Chrome / Edge profiles launched by DSH. Default `auto` chooses windowed or headless from the display environment; `headless` forces headless, and `windowed` requires a display. It does not change Desktop or Web sidebars and does not control personal browsers connected through the extension.

## Browser chrome and display

- **Page zoom is capped at 300%.** Zoom applies to page content in 10-point steps from 50% to 300%, remembered per exact `http(s)` origin in local storage; Reset returns to 100%. If local storage is unavailable or refuses writes, the preference is not persisted.
- **Carrier capability gates the chrome.** Stop, in-page find, zoom and the mobile-layout toggle appear only when the carrier reports them. The Web sidebar, Electron-backed sidebar view and Desktop native sidebar support navigation plus stop, find and zoom. The Desktop native sidebar still does not expose the mobile-layout toggle.
- **Deferred to 2.1:** device-emulation presets beyond the mobile-layout toggle, a full history/bookmark management page, and a site-permission settings UI. The 2.0 sidebar has only the mobile-layout toggle, basic history and visited lists, and the existing cookie/permission operations.
- **Not planned for 2.x:** a React-drawn simplified DevTools panel (Desktop uses native CDP directly) and a flat 31-tool `bb_*` surface. The 2.0 tool surface is dual-mode instead.
