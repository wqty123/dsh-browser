# Browser extension and personal-profile mode

The plugin needs no token pairing or manual native-host configuration. On startup it registers the Edge and Chrome native hosts asynchronously for the current OS user. Registration results appear in `nativeHostRegistration` in runtime status, even in sidebar/plugin modes; failures are also shown in Settings and never prevent plugin loading.

## Modes

With no settings file, Desktop checks for Edge first, then Chrome. If it finds either browser, it saves that choice in personal mode. If neither is installed, the sidebar remains available. Existing settings files are preserved.

- **Use a separate DSH browser profile** (`systemProfile: plugin`, opt-in) launches a managed profile on demand. The cookie persistence setting determines whether that profile survives a restart.
- **Use my own browser** (`systemProfile: user`, the default) requires the DSH Browser Bridge extension. DSH leaves any existing managed profile untouched. It also skips managed browser discovery and profile creation.

The first operation waits up to 2.5 seconds for the extension. If the connection fails, the operation returns `BROWSER_PROVIDER_CONFIGURED_UNAVAILABLE`. Connect the extension and retry in the same session. A disconnect after a tab was attached invalidates its handle. Explicitly reopen or reacquire that tab after reconnecting.

In personal mode, runtime status reports `resolvedCarrier: extension` and `controlledProfile: user`. Readiness stays `blocked` until the extension connects. The old managed fallback and its `fallbackReason` field have been removed.

## Set up the extension

In Desktop, select **Use my own browser**, expand the status details in Settings and click **Install extension**. The button registers both native hosts. If the extension is connected, the button reports **Connected** and leaves the browser unchanged.

Otherwise, DSH opens the selected browser's extensions page and the bundled extension folder. Enable Developer mode if required, click **Load unpacked** and select that folder. The bundled extension needs no pairing token or terminal command. If browser policy prevents installation, choose **Use a separate DSH browser profile** to continue in an isolated profile.

The fixed manifest public key gives ID **`ljobhenplklfnkbmhamljjnpgalgcjgc`** independent of folder location. Only a public key is shipped. `assets/browser-extension-identity.mjs` exports the shared ID and the currently empty `EXTENSION_STORE_URL`; setting the latter makes the button open the store instead of the extensions page/folder.

The worker connects at installation, startup and boot, with reconnect alarms. Options is status + Disconnect only. Options Disconnect pauses reconnection without closing tabs; remove and add the extension again to clear that pause. Canceling the debugging infobar invalidates the affected tab lease and reports detachment, without automatically reattaching it. A new explicit acquisition is required. Native-host `--revoke` persists a disabled flag; automatic registration never clears it.

## Debugger ownership and lifecycle

One controller serializes requests and holds at most one physical debugger attachment. Switching between tasks detaches the previous tab before attaching the requested tab; logical leases remain valid and resume on their next request. Screenshots and takeover use this same owner, not additional debugger clients. Suspended tabs do not receive debugger dialog/file-chooser interception until resumed.

After 30 seconds without a completed request, a browser alarm detaches the debugger while retaining logical leases. The named policy is `DEBUGGER_IDLE_TIMEOUT_MS` in `browser-extension/constants.mjs`. Session/task cleanup awaits scoped detach through both the direct and preferred carriers. Native/plugin transport disconnect releases every lease and detaches the physical debugger; cleanup never closes personal or agent tabs.

Leases, agent-tab ownership and the active tab are stored in `chrome.storage.session`. On worker restart, `chrome.debugger.getTargets()` reconciles surviving attachments: a still-live recorded attachment is reused, expired/unrecorded owned attachments are detached, and foreign debuggers are left alone. Ownership of an attached target is checked with a debugger command, because `getTargets().attached` alone does not identify the attaching extension. No tab is attached automatically during reconciliation.

This bounds this extension's attachments, not Edge's warning UI. Chromium groups warnings by extension ID rather than simply showing one per attached tab; Edge-specific behavior and duplicate installations require separate diagnosis. Do not treat these lifecycle guarantees as proof that the reported two-warning issue is resolved.

## Native host and security

State lives at `DSH_HOME/dsh-builtin-browser-host/extension/<browser>` (default `~/.dsh`). Windows uses HKCU; macOS/Linux use per-user NativeMessagingHosts locations. Windows hardening writes and verifies only the DACL, not owner or SACL. Registration remains fail-closed on ACL errors.

Identical launchers are not rebuilt or overwritten while running. Windows launchers are source-versioned; changed versions are compiled to a temporary file and published atomically, then the manifest is swapped. A running older executable is never unlinked or killed. Old versions may remain in the private host directory.

For the bundled ID, the browser-enforced native-host `allowed_origins` plus the exact native caller origin replace pairing. Any profile where the bundled extension is enabled may connect; it is no longer pinned to a manually paired profile. Untrusted origins and disabled configurations are rejected. The plugin-to-host channel retains mutual challenge authentication, fresh epochs, authentication/request timeouts, bounded framing/chunks and no command replay. This does not protect against malware already executing as the same OS user. Legacy explicitly configured custom IDs retain their old token flow; automatic setup always migrates to the bundled ID.

## Quiet mode and acceptance

DSH agent operations do not activate tabs/windows or move the OS mouse. Tabs are inactive; screenshots and input use `chrome.debugger` CDP. Opener-scoped popups, JS dialogs and permissions are contained where browser APIs permit. Debugging infobars, downloads and browser/site-owned UI remain exceptions. The explicit install button deliberately opens only the requested browser page and folder, outside an agent quiet-mode run.

On Windows, use a standard account and run these checks with Edge open.

1. Start DSH and verify both HKCU manifests use the fixed ID. Load the bundled extension and verify it connects automatically. Clicking **Install extension** again should report **Connected** without opening a page or folder.
2. Restart DSH while the native launcher is running and verify registration succeeds. Check snapshots, input, background screenshots, references and takeover.
3. Disconnect and start a new personal-mode session. Expect `extension`, `user` and `blocked`. A browser command should fail with setup guidance. Verify that DSH neither creates nor launches a managed profile.
4. Reconnect and retry in the same session. Expect `ready` and a working extension tab. Switch to the separate profile and verify that only this mode launches managed Edge.
5. Revoke access and restart. Verify that access remains disabled. Cleanup must preserve personal browser processes, windows and tabs. Check that agent work leaves the foreground window and pointer unchanged.
