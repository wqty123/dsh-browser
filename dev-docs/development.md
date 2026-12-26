# Host TypeScript checks in a DSH workspace

`tsconfig.build.json` checks plugin sources strictly against SDK declarations.
`exclude` cannot exclude an imported upstream `.ts` file, and `skipLibCheck`
only skips declarations, not implementation sources. A workspace checkout
therefore needs compiled SDK declarations or an isolated published SDK install.

If workspace packages resolve to `vendor/deepseek-harness/**`, install the
published SDK contracts in the plugin directory (one command, also in PowerShell):

```sh
npm install --prefix .dsh-sdk-types --ignore-scripts --no-package-lock --no-audit --no-fund @deepseek-ai/cordis@4.1.0 @deepseek-ai/schemastery@3.19.0 @deepseek-ai/dsh-brand@0.2.2-rc.5 @deepseek-ai/dsh-llm@0.2.2-rc.5 @deepseek-ai/dsh-tools@0.2.2-rc.5 @deepseek-ai/dsh-system-prompt@0.2.2-rc.5 @deepseek-ai/dsh-settings@0.2.2-rc.5
node_modules/.bin/tsc --noEmit -p tsconfig.build.json
```

The ignored `.dsh-sdk-types` directory takes priority over workspace packages
for type resolution only; runtime imports and the upstream checkout are not
modified. This validates the plugin against **0.2.2-rc.5** contracts, not against
arbitrary unreleased workspace changes. Refresh these pins when intentionally
validating a different published SDK. A standalone installation whose normal
`node_modules` already contains SDK declarations does not need the extra install.
Without declarations in either location, TypeScript can still fall back to
workspace source exports; do not interpret `skipLibCheck` as isolation in that case.

# Development

Neither `./host-main` nor `RemoteElectronViewHost` is a public export. The
standalone Electron carrier is internal to the explicit `electron` channel and
is never a missing-sidebar fallback. Native windows are not reopened automatically. Browser launches never add `--no-sandbox`;
environments that cannot run Chromium sandboxed must fail rather than silently
weaken isolation. Diagnostics use the same resolved DSH home as plugin state:
`<DSH_HOME or ~/.dsh>/logs/dsh-builtin-browser-host.log`.

The behavior tests require Node.js 22.13 or later (including 22.20), which provides
`node:module.stripTypeScriptTypes` for the client-only fixtures. There is no Node
engine pin or checked-in CI workflow in this package. Tests use the installed
`tsc` CLI for declaration checks, not the TypeScript JavaScript compiler API;
this supports both TypeScript 5 and TypeScript 7 installations.

### Remote preview admission and SDK evidence

Preview frame and session-list routes use Connection's documented
`requestRejection(request)` API, the same live-Peer/Host/Origin admission used
by DSH's API carrier. `authorizeIndex` is only a frontend login gate: it does
not apply that Host/Origin fence. An unpaired request returns 401, a rejected
authority/origin returns 403, and a host lacking API admission returns 503
(`browser-pairing-unavailable`), without listing sessions or capturing a frame.
There is no index-cookie-only or loopback bypass. The operator must first use
DSH's authenticated application URL to establish its host-signed browser
session; the plugin neither creates pairing tokens nor implements its own login.

`remoteView.enabled` is still required after host admission. Captures remain
passive and request-driven: listing sessions does not capture, and a frame
request does not select a conversation, initialize a guest, or focus a window.
Quiet automation can attach to the displayed conversation without OS activation;
an undisplayed conversation must be selected by the human first. Explicit
navigation/tab selection may select a tab inside that conversation's sidebar.

To exercise the **actual published rc.5 Connection runtime**, separately from
the declaration check above, install it in an isolated directory and build the
plugin's host JavaScript:

```sh
npm install --prefix .dsh-sdk-types --ignore-scripts --no-package-lock --no-audit --no-fund @deepseek-ai/dsh-client-connection@0.2.2-rc.5 @deepseek-ai/cordis@4.1.0
node node_modules/typescript/bin/tsc -p tsconfig.build.json
node scripts/verify-preview-sdk.mjs .dsh-sdk-types
```

The probe uses a real Cordis/Connection instance with an in-memory credential
store and a loopback HTTP listener. It exchanges the host's launch token for a
signed browser cookie without printing either, then checks unpaired, paired,
cross-origin and disposed-host responses. The browser is a recording stub:
this is host-contract evidence, not a Desktop/Web rendering or Mac focus test.
Neither widened `engines.dsh` nor these checks prove compatibility with every
DSH prerelease. A real native-sidebar keyboard reproduction on Mac remains required.

## Build and test

Use Node.js 22.13 or newer in a DSH workspace whose dependencies are ready. From the plugin package directory, run:

```sh
node scripts/build.mjs
node tests/run.mjs
node tests/run.mjs tests/code-tool.test.mjs
```

Behavior tests need `tsx` (or `ts-node/esm`) to load host dependencies; `workspace:^` cannot be resolved outside the monorepo. See the published-SDK type-check method at the top of this document first. The plugin does not install Electron with the package; the browser engine is supplied by the host, so do not weaken global dependency scripts to bypass approval.

CI coverage is a first-party host/backend ratchet, not a claim of complete client coverage. It excludes `lib/browser-electron/undici-runtime.js` because that file is vendored Undici generated by `scripts/bundle-host.mjs`, and excludes `lib/client.js` because the settings/sidebar tests execute reconstructed client module subsets in VM sandboxes whose line numbers cannot be attributed accurately to the shipped bundle. Browser-client behavior is covered by the VM suites and the real-Chromium settings visual matrix instead.

### 1.0.0 regression scope

| Scenario | Required verification |
| --- | --- |
| Desktop sidebar | Open native views, switch conversations, resize the panel, and open/close opener child tabs; verify cleanup affects only the owner and no standalone window appears. |
| Desktop bridge | On supported Windows / macOS installations verify exit confirmation, reinstall, recovery, and restart state; mismatched files or backups must not be rewritten. |
| Web isolation | Recheck ordinary child tabs and unsupported openers, references entering conversations and returning to source, and inaccessibility of host credentials. |
| Batching | Check common tools and load-by-group, PTC registration conditions, independent reads versus ordered actions, concurrent units in one task, output before cancellation, and multiline code. |

Unit tests are not installation acceptance. Scenarios requiring native composition, system focus, or install/exit flows must be rechecked against the corresponding running host.

## Deploying to a profile (directory link)

When a profile installs with `link:./plugins/dsh-builtin-browser`, pnpm does not apply `publishConfig`, so the package's
`exports` remain in development form (`./client` → `./src/client/index.ts`). The host's client-module service reads only
`exports`, therefore sends TypeScript source to the browser; the browser cannot execute it and the plugin never registers
(symptoms: the settings page stays on the skeleton screen and the host logs `loaded without registering`).

Therefore local deployment must always use the script rather than manually copying the directory:

```sh
node tools/deploy-local.mjs                  # build + write publish exports + verify every export target exists
node tools/deploy-local.mjs --no-build        # reuse existing lib/
```

The script writes `publishConfig.exports` (the same mapping npm applies during publish) into the installed directory's
`package.json`, and asserts that `./client` resolves to `./lib/client.js` with the `__ModuleLoader__` envelope.
Regression test: `tests/deploy-manifest.test.mjs`.

### Upgrading / replacing an existing installation (#131)

Copying directly over an existing directory leaves a mixed old/new installation. Back up the old directory before replacement:

```sh
node tools/deploy-local.mjs --replace        # rename the old directory to <target>.backup-<timestamp>, then install the new one
```

The backup timestamp is precise to seconds; after confirming the new version works, the backup can be deleted.
Directory-link installations (`node_modules/dsh-builtin-browser` is a Junction to that directory) **refuse** `--replace`:
renaming would leave the link dangling, so the script fails directly and asks the user to remove the link first.

Profiles installed through npm use DSH's own plugin management: remove the old version, then install the new one
(`dsh plugin remove` → `dsh plugin add`).

## Code structure

| Directory | Responsibility |
| --- | --- |
| `src/browser/` | `ctx.browser` seam and all request/result types |
| `src/browser-electron/` | provider, Desktop sidebar bridge, Chrome / Edge carriers, Web guest proxy, settings and history |
| `src/tool-browser/` | model-side `dsh_browser_*` tools; element/node field sets in `element-fields.ts` (item schema and projection share one declaration) |
| `src/types/` | Electron environment types (shim, avoiding a forced Electron type dependency) |
| `desktop-bridge/` | the bridge installed into Desktop and the idempotent install script (`install.mjs`) |
| `tools/` | operational scripts (such as `install-web-plugin.mjs`: pin version → install → repair profile → verify) |
| `docs/` | this documentation set |

## Rechecking host compatibility

After a DSH upgrade, to confirm whether it broke this plugin without starting a browser:

```sh
node scripts/verify-host-compat.mjs
```

It assembles a host from the **actually installed** `@deepseek-ai/*` packages in one profile, loads this plugin's compiled output,
registers tools through the host's own `defineTool`, then really invokes two tools (`dsh_browser_session` / `dsh_browser_a11y`)
with a fake provider. By default it reads profiles under `$DSH_HOME/profiles`; use `DSH_PROFILE` / `DSH_HOME` to select one.

### Rechecking the settings page endpoints (0.5.6)

```sh
node scripts/verify-runtime-status.mjs        # same profile resolution rule as above
```

Unit tests cover handlers and decision logic, but not the **wiring**: the two routes registered in `ctx.inject(['webServer'])`,
or the deps that read the settings document and installation tree into the report. An unregistered route and an empty route response
look the same — this probe assembles a cordis context from real host packages, registers a recording `webServer`, mounts the
plugin-registered handlers on real loopback HTTP, then asserts four things: both paths are registered, `GET` returns a renderable
report, `POST` without browser headers is refused with 403, and panel-style requests receive `provision` state. It runs in a
**temporary `DSH_HOME`** and pins `ELECTRON_SKIP_BINARY_DOWNLOAD`, so it touches neither the user's settings file nor a 100 MB download.

`node scripts/consumer-install-check.mjs <tgz> <empty-directory>` is the installation-side check: install the tarball with default pnpm,
with **no `Ignored build scripts`**, `scripts` exactly `build,prepack,test`, and the two `lib/` files for readiness endpoints present in the installed tree.

## About the DSH version range

The plugin declares `>=0.2.2-rc.3 <0.4.0-alpha.4` in **`engines.dsh`**.

The location was not chosen arbitrarily. Since 0.2.1-alpha.3, DSH uses `engines.dsh` when present and ignores
`peerDependencies` on `@deepseek-ai/dsh*`; only without `engines.dsh` does it fall back to peer rules
(`packages/boot/app-boot/src/plugin-compatibility.ts`; the official migration guide is in
`docs/upgrade-guide/v0.2.1-alpha.3/plugin-engines-dsh/`).

This plugin's 1.0.x line depends on `@deepseek-ai/dsh-error` and the `0.2.2-rc.3+` host contract. After moving into the monorepo,
peers use `workspace:^` (resolved to the host range when published), and CI continuously validates the thirteen lanes from
`0.2.2-rc.3` through `0.4.0-alpha.3`. With `engines.dsh` aligned to the real lower bound, hosts still on earlier versions
such as `0.2.2-rc.1` receive a clear refusal during installation checks instead of being admitted and rolled back later for missing peer packages.

Under **default semver semantics**, this range **does not match** any prerelease-tagged version (such as `0.2.3-alpha.3`) — that is
what the specification says: prereleases are admitted only by comparators with the same major.minor.patch tuple.

DSH evaluates with `includePrerelease: true`, so prerelease hosts such as `0.2.2-rc.3+` and `0.2.3-alpha.3` **are actually in range**.
If an external tool uses default semantics and concludes “incompatible”, that tool's semantics differ from DSH; the declaration here is not wrong.

`engines.dsh` does not accept `workspace:` values (only peers do); writing one is equivalent to declaring incompatibility.

The Web sidebar anchors in `dsh-host-patch/v023-alpha3.json` come from the npm-published
`@deepseek-ai/dsh-client-ui-sidebar-right@0.2.3-alpha.3`; `@deepseek-ai/dsh-desktop` is not published to npm, so Desktop
`lib/main.js` and `lib/preload-app.cjs` anchors and hashes come from a clean source build of upstream tag `dsh-v0.2.3-alpha.3`.
The alpha.3 Desktop `main.js` already imports `HarnessError` from `@deepseek-ai/dsh-error`, so the spec must not inline another class
with the same name; the sidebar artifact is a minified single file, so inserting `openReservedTab` must explicitly close the method
and leave the result parseable. Whenever the spec is updated, redo the full-target `status → apply → status → restore` round trip,
verify restored sha256 values match the original artifacts, and parse all three patched artifacts.
