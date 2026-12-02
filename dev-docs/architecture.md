# Browser architecture

![Desktop native sidebar, Web isolated page, and explicitly selected external browsers](../assets/browser-carriers.svg)

## Sessions, carriers, and tools

- **Session ownership:** each task has its own tabs and operation records. Handles carry session and tab identity, but are not authorization credentials. The host still verifies the caller, sidebar placement, and valid lease; session end, renderer reload, or page destruction invalidates old handles.
- **Session authority:** task-session ownership and lifecycle are centralized in `src/browser/session-authority.ts`: one session can belong to only one task (`BROWSER_SESSION_OWNER_MISMATCH`), concurrent first opens share one pending session, and dead sessions are never reused. Reset, agent release, replacement, and process exit all use the same path — unmap first, then close, exactly once per session.
- **Carrier selection:** default, `auto`, and `bundled` use only the DSH sidebar. The plugin uses the capabilities the host provides; it does not substitute a new window or another session. Only explicit Chrome / Edge selection uses the system browser, and only explicit standalone Electron selection uses `RemoteElectronViewHost`; it is not an automatic fallback when the sidebar is missing.
- **Tool dispatch:** native calls, `dsh_browser_do`, and code batching share tool permissions and task sessions. Only common tools are registered by default; the rest load by group and are not unloaded. In standard mode the JavaScript REPL is isolated per task; units in one task execute serially, independent reads within a unit may run in parallel, and actions retain order. PTC mode uses the host `run_code` by default.
- **Carrier execution port:** every provider declares its mechanism capabilities and implements fixed `pageOperation`s. Probe/projection work must use that fixed operation channel; it must never fall back to synthesizing trusted arbitrary `execute` scripts for a provider missing the port. Static structured scraping, page-content projection, element-value reads, form mutations (`setValue`/`check`/`selectOption`/`clearField`/`fillForm`), input primitives (`click`/`clickSequence`/`type`/`scroll`/`key`), traversal primitives (`navigate`/`reload`/`back`/`forward`), page snapshots, accessibility projections, readiness waits, challenge detection, document-epoch reads, and brokered saved-login fills are fixed operations rather than bespoke provider methods; `src/browser/page-operations.ts` is the single typed encoder/decoder seam, and `BrowserRuntime` exposes the resulting semantic projection methods by composition rather than provider pass-through. Optional carrier abilities remain explicit optional methods (for example passive capture), not silent method-existence compatibility paths. The residual provider members are session-surface services — lifecycle/tabs, privileged arbitrary execution, media capture, downloads, and auth — not page operations; do not move them into `pageOperation` merely to reduce the method count.
- **Surface coordination:** the carrier only opens and arranges pages. Whether an open should be echoed to the Web sidebar is tool/host surface policy, owned by `tool-browser` and `host/open-slot.ts`; carrier navigation and native tab actions must not write that coordination slot.
- **Operation journal:** `SessionOperationJournal` is the single authority for session operation entries, sequence numbers, truncation, and clearing. Carriers only append primitive execution facts through `operationJournal`; `BrowserRuntime` owns history projection and replay orchestration, including the user-visible `replay` marker entries. Persistent visited-page history is a separate host-owned store injected as `visitedHistory`; carriers append through that write port while `BrowserRuntime` reads the projection through `registerVisitedHistory`, never through a carrier method. The two histories must never be conflated.
- **Credential brokering:** the host composition injects `credentialReader` into the carrier. The carrier may consume a credential inside the page-fill operation, but it never opens or configures the vault itself; missing brokering is an explicit unsupported capability.
- **Download handoff:** the carrier owns the authenticated local write and its evidence; `src/tool-browser/download-handoff.ts` owns the operator-configured handoff plan and the host executor-version adapter. The download tool composes those two results but does not inspect DSH executor implementation details itself.

## Desktop: the host allocates and composes native pages

Supported hosts start the profile's bridge entry through the Desktop main extension API, exposing bounded snapshot, command, download, and release capabilities rather than handing raw `WebContents` to tools. Native views render inside the sidebar slot of the existing DSH window; the slot owns clipping, sizing, and visibility, and page identity is handed to tools only after the formal navigation completes. When a conversation is not selected, the host rendering-retention interface can keep the page alive without stealing focus; older hosts may still require selecting the conversation first.

Native child tabs use the same ownership and leases. Child pages created by Chromium are adopted into the original sidebar rather than reopened from their URL. See the [child-tab contract](../docs/child-tabs.md).

## Web: isolated guest and reference channel

Manual Web browsing uses a proxied iframe. Site cookies belong to the proxy and are not shared with DSH application authentication. DSH 0.2.3's host fence rejects opaque-guest `Origin: null` / cross-site subresource requests; the plugin uses the host-supported `webserver/request` hook to admit only exact guest-proxy requests carrying a random capability from the application document, so the sandbox does not need `allow-same-origin` and pages remain in an opaque origin. The capability accepts renewal only from its owning authenticated document, is revoked immediately when the page closes, and expires after at most five idle minutes if the connection is lost abnormally. Selection and return-to-source commands use validated message channels tied to their owning conversation; across navigation they must match the current page identity. References freeze structured content first, then use the same preview and positioning flow for drafts, sent messages, and source reveal. Sent capsules do not need to fetch the page again to reconstruct previews.

Web provides neither native child pages nor CDP tools inside iframes. Unsupported capabilities fail explicitly; there is no automatic standalone-process fallback. When a separate window is required, the user must explicitly choose Electron, Chrome, or Edge.

## Explicit standalone Electron

After standalone Electron is selected, the plugin prepares a runtime in `$DSH_HOME/dsh-builtin-browser-host/electron-runtime`. Download starts only after explicit selection; the install package has no install-time scripts. Progress and failure reasons appear in the environment check, where failures can be retried. The runtime also accepts `ELECTRON_PATH` pointing at an existing bare Electron.

## Explicit Chrome / Edge

The default CDP carrier uses a DSH-managed separate profile. In personal-profile mode, the first operation of a new session tries the optional extension; if it does not connect, that session is pinned to CDP on the separate profile. Extension connections use Native Messaging; debug connections are reused and released by lease when switching tasks. Closing a task does not close the user's existing browser windows or tabs.

## Host maintenance

The host patch ships with the plugin and is applied only through explicit maintenance. Versions, target files, and applicable backups are verified; target conflicts refuse writes. Desktop maintenance runs after the application exits and restarts it to verify the bridge. The patch is never applied automatically during browser-carrier selection or plugin startup.

[User guide](../docs/user-guide.md) · [Compatibility and boundaries](../docs/limitations.md) · [Tool reference](../docs/tool-reference.md)
