# dsh-builtin-browser CHANGELOG

本文件记录各轮功能开发与问题修复(由仓库外独立文档迁移,随仓库管理)。

## 2.0.1 (2026-12-30)

- **Fresh Electron install: staged modules before Windows junction rewrite (#545, Refs #544)**:
  - Move staged `node_modules` into `runtime/node_modules` before rewriting staging-absolute Windows junctions. Rewriting first hit `ENOENT` on a clean install because the destination did not exist, so the first pnpm install never reached `install.js`.
  - Handle Node 24.22.3 `\??\Global\...` junction names through native-realpath/readback checks and `mklink /J` fallback; keep recursive cleanup off reparse-point targets; add fresh-install, dependency-closure, rollback and junction tests.
  - **#544 remains open**: the clean install that deletes the whole `electron-runtime`, starts from zero with pnpm, and validates the dependency-closure check under Node 24.22.3 still needs confirmation. This entry records the #545 change and its tests only, not a verified closure of #544.
- **DSH 0.4.0-rc.2 and 0.4.1-alpha.1 compatibility (#547, Refs #549, #550, #551)**:
  - Extend `engines.dsh` and `HOST_PEER_RANGE` to the strict prerelease-bounded range `>=0.2.2-rc.3 <0.4.1-alpha.2`, keep all previous lanes, and add `0.4.0-rc.2` and `0.4.1-alpha.1` to the CI compatibility matrix (**16 lanes**). Map the verified ranges: `@deepseek-ai/cordis` `~4.3.0` / `@deepseek-ai/schemastery` `~3.21.0` for rc.2; `~4.3.1-alpha.1` / `~3.21.1-alpha.1` for alpha.1.
  - Add exact Desktop host-patch specs `dsh-host-patch/v040-rc2.json` and `dsh-host-patch/v041-alpha1.json` with compressed fixtures and manifest hashes, derived from the official Authenticode-signed Windows installers `deepseek-harness-0.4.0-rc.2-win-x64.exe` (313306880 bytes, SHA-256 `59ef176c0375c5527088efef75194fc6426e96b679c2b5e5ed1639406bdd9065`) and `deepseek-harness-0.4.1-alpha.1-win-x64.exe` (313638304 bytes, SHA-256 `2edc076601cde46588ee3ddee66a95a4ffee922c6024e30209a08cfb4434fc61`). Both specs use the existing 29-anchor shape; alpha.1 carries its own main hash because its main bundle differs from rc.2.
  - Validate Web/CLI runtime compatibility for both target lines from the npm packages, including the npm sidebar-right Web client parity after the three CSS-module prefix substitutions. No runtime source change was required for these two lines.
- **#527 promised zoom, native sidebar chrome and docs (#548, Refs #527)**:
  - Unify page zoom across the sidebar chrome, iframe, Electron webview, standalone Electron window and Desktop native host validation to one canonical **50%–300%** ladder in 10-point steps, with per-origin memory and `Ctrl+=` / `Ctrl+-` / `Ctrl+0` shortcuts.
  - Add Desktop native sidebar Stop, guest-only zoom and in-page find (`findInPage` counts), host shortcut forwarding, and honest `chromeCapabilities`. Native `Page.stopLoading` bypasses the pending-navigation queue; the cold-spawn Web Electron pre-navigation document identity probe uses the lookup budget instead of the 3s evaluation cap.
  - Document sidebar controls, zoom limits and deferred scope in the user guide and limitations; add `issue-527-zoom`, `issue-527-native-chrome`, `issue-527-docs` and `issue-527-web-electron-cold-start` regression coverage.
  - Live 3-surface acceptance on DSH `0.4.0-rc.2` passed with 8 browser calls per surface (24 total) and zero tool errors; Desktop Native Stop on `httpbin.org/delay/10` cleared loading and the delayed response did not load.

## 2.0.0 (2026-12-28) ? DSH 0.4.0-rc.1 compatibility & 3-surface verification

Stable release published under npm dist-tag `latest` (`>=0.2.2-rc.3 <0.4.0-rc.2`, covering DSH `0.2.2-rc.3` through `0.4.0-rc.1`).

- **DSH 0.4.0-alpha.2, 0.4.0-alpha.3, and 0.4.0-rc.1 compatibility (#537)**:
  - Extend `engines.dsh` and `HOST_PEER_RANGE` to the strict prerelease-bounded range `>=0.2.2-rc.3 <0.4.0-rc.2` and expand the CI compatibility matrix to **14 lanes**.
  - Add the exact `dsh-host-patch/v040-rc1.json` 3-target Desktop host-patch spec (`sidebar-right`, `main`, `preload`) and compressed fixtures derived from the official signed Windows installer (313304568 bytes, SHA-256 `7c958eaca7f116af43b3a22cfefa0f432dbddcbb7db39c7ac277cfe906792a24`).
  - Keep `0.4.0-alpha.2` / `0.4.0-alpha.3` host-patch claims honest (no official Desktop installers were available, so their exact-version boundary remains unsupported).
- **Web Electron CDP timeout & quarantine recovery fix (#537)**:
  - Propagate caller `deadline` through `native-guests` -> `DesktopNativeViews` instead of using a fixed 15s timer; stop destroying leases from inside the runtime on timeout so provider quarantine owns recovery.
  - Prevent read-only `Page.getFrameTree` probes from wedging the queue and reset the queue after successful `Runtime.terminateExecution` while preserving ordering for mutating commands.
  - Add large-DOM observation scan-budget truncation, per-tab stale-handle invalidation (preserving sibling tabs), `BROWSER_GUEST_QUARANTINED.userAction = 'retry'`, Chrome Web `waitForPage` visibility/focus wakeup and listener cleanup, and plugin-owned 401 JSON `content-type` handling.
- **Chrome Web Gzip `drain` listener leak fix (#542)**:
  - Share a single pending drain wait per `ServerResponse` via `WeakMap` and remove forwarded listeners from the emitter returned by `response.on('drain', ...)`, eliminating `[Gzip] MaxListenersExceededWarning` under `compression` middleware.
- **Windows standalone test fixture fixes (#541)**:
  - Make `electron-automation-probe`, `electron-install`, and `main-extension-bridge` tests portable on Windows (boundary spy for `spawnSync`, unprivileged directory junctions instead of privileged symlinks).
- **Turn 30 isolated `0.4.0-rc.1` 3-surface verification**:
  - **132** top-level `dsh_browser_code` calls, **0** top-level errors across **Chrome Web**, **Web Electron 44.10.0**, and **Desktop `0.4.0-rc.1`**.

## 2.0.0-alpha.1 (2026-12-27) — DSH 0.4.0-alpha.1 compatibility & dual-mode tool surface

Pre-release published under npm dist-tag `alpha` (`>=0.2.2-rc.3 <0.4.0-alpha.2`, through `0.4.0-alpha.1` only).

- **Dual-mode tool surface & #527 carry-over (#535)**: land the 2.0 dual-mode tool surface and carry-over enhancements.
- **Polling visibility & wakeups (#529, #540)**: pause takeover polling on hidden documents and poll immediately (400 ms active cadence) when visible again; keep delivery polling paused for hidden session switches and wake delivery polling immediately after a new reference is accepted.
- **Bulk CIM ancestry cache & tool registry fixes (#374, #533)**: add bulk CIM ancestry caching and fix tool registry issues.
- **Native-host POSIX launcher (#487, #538)**: lock in POSIX Electron node launcher tests.

- Add the exact `dsh-host-patch/v040-alpha1.json` runtime spec and its `resources/app.asar` Desktop fixtures from the official Windows installer `deepseek-harness-0.4.0-alpha.1-win-x64.exe` (SHA-256 `22f5e2bba7cfb66138c731dcbe562c17058a3f6a91b8bfa5953fb06479e8d06d`). The Web sidebar client from `@deepseek-ai/dsh-client-ui-sidebar-right@0.4.0-alpha.1` shares the same anchors after normalizing its three CSS-module build prefixes.
- Extend `engines.dsh` (and the published host peer range) to `>=0.2.2-rc.3 <0.4.0-alpha.2`, keep all ten previous lanes, and add the `0.4.0-alpha.1` CI lane with Cordis `~4.2.2-alpha.3` and Schemastery `~3.20.2-alpha.3`.
- Adapt three client anchors to upstream `syncPresentation(sessionId, …)` / `reportAutoFullscreen` changes and the main `node:fs/promises` import (`readlink`, `symlink`); all four preload anchors are unchanged. All prior host-patch specs and fixtures remain covered.
- **macOS signed-natives archive validation**: the official macOS build signs the `app.asar.unpacked` natives after packing like Windows does, but the size the header keeps is not a boundary of the final image — the packaging pipeline can sign once before packing and again while packaging, and the second signature may start before the first image ended (measured on DSH Desktop 0.3.0-rc.5 macOS arm64: `frame-forwarding.node` records 173664 while its signature segment starts at 173024), so `validateArchive` refused a genuine install: `refusing to rebuild from an archive that cannot be verified: … unpacked size does not match the header`. Windows anchors on "the certificate table starts at the declared image size" (#160); macOS has no such anchor, so the gate adds `machoCodeSignature()` — a structural parse requiring a thin 64-bit Mach-O whose single `LC_CODE_SIGNATURE` segment reaches the end of the file — plus `appleSignatureVerifies()` (`codesign --verify --strict`) as the integrity anchor; the Windows Authenticode path is unchanged. New tests in `tests/install-signed-unpacked-macho.test.mjs`: a signed entry passes validation and is extracted with its signature bytes intact, while garbage growth, a segment that does not reach the file size, truncation, a byte flipped inside the image, and a non-Mach-O growth stay refused. Verified end-to-end on real 0.3.0-rc.5 install bytes: 23284 files extracted, host patch and CLI launcher applied as usual, and the extracted native is byte-for-byte the original.

## 1.3.1 (2026-12-25) — DSH 0.3.0-rc.5 compatibility and #528/#530 fixes

### DSH 0.3.0-rc.5 and Web/Desktop compatibility

- Extend compatibility through DSH `0.3.0-rc.5` across the full supported line, not only the newest lane: `engines.dsh` is now `>=0.2.2-rc.3 <0.3.1` (the published host peer ranges match it; the upper bound holds the 0.3.0 line and does not claim `0.4.0-alpha.1`). The CI compatibility matrix adds the `0.3.0-rc.5` smoke lane with Cordis `~4.2.1` and Schemastery `~3.20.1`; every earlier lane and host-patch spec remains installed and tested.
- Add exact `dsh-host-patch/v030-rc5.json` and `tests/fixtures/dsh-host-patch/v030-rc5/` from the installed Windows Desktop `0.3.0-rc.5` `resources/app.asar` (the archive wins over any unpacked leftover; the fixture's main, sidebar client and preload bytes all match archive entries and their SHA-256 anchors). Host-patch status read through the packed archive snapshot returns `absent` for the installed build, and apply/restore regressions pass. README and limitation docs now list `0.3.0-rc.3` / `rc.4` / `rc.5` as supported Desktop builds.
- Real DSH `0.3.0-rc.5` Web validation: install the local 1.3.1 tarball into an isolated Web profile, load the Web client (`window.__dshBuiltinBrowser` present, no runtime exceptions), then `dsh_browser_open` on `https://example.com` succeeds with a verified navigation; `dsh_browser_state` returns a complete state and `dsh_browser_content` returns page text. The Desktop rc.3/rc.4 host-patch specs and fixtures, including the real Windows rc.4 unpack/apply/restart validation, remain covered.

### Web 0.3.0-rc.5 real-world acceptance fixes & Desktop race fix

- **BUG-1 PASS — Web panel owner identity**: one shared `sessionOwnerKey`/`sameSessionOwner` normalizes the DSH `session-` prefix for the Web panel provider, sidebar hub, session/tab handle checks, runtime panel binding and last-open lookups. `dsh_browser_tabs { action: 'list' | 'switch' }` now works for session-prefixed agent ids; Desktop and bare-id Web sessions keep their existing handles. Covered by `tests/web-panel-tabs-owner.test.mjs`.
- **BUG-2 PASS — `tap + wait_idle` settlement on rc.5 Web (commit `3a9f457f`)**: read-only Web panel page operations retry on the replacement document after `GUEST_REFERENCE_IDENTITY_MISMATCH` or `source iframe document is not ready`, including once the same replacement document transitions to `ready: true` (its `documentId` can already be published while `ready` is false). The Web automation hub immediately rejects pending commands/results bound to a replaced document (`source iframe document changed`) instead of waiting out the 30s timeout, and `poll`/`wait_idle` retries that transient error. Mutating operations are not replayed. Real Runoob ref-first `tap ref 12` + `wait_idle` completes 2/2 on the new page (quiet 439ms, final URL `https://www.runoob.com/html/html-images.html`). Covered by `tests/web-panel-document-swap.test.mjs`.
- **BUG-3 PASS — multi-hop redirect retry on `weibo.com`**: `dsh_browser_open` initial snapshot and read-only Web page operations retry transient document-swap errors across multi-hop redirects; real first `dsh_browser_open` to `https://weibo.com` succeeds without identity mismatch.
- **Desktop `BROWSER_DOCUMENT_UNACKNOWLEDGED` race fix**: `settleDocument` treats transient native-host `BROWSER_DOCUMENT_UNACKNOWLEDGED` responses during the `attached -> document` stage as a phase to retry instead of immediately quarantining the guest, removing the first `open` and immediate `state` race. Covered by regression test `tests/desktop-document-ack.test.mjs`.
- **CI & community testing**: all 10 CI version lanes (`0.2.2-rc.3` through `0.3.0-rc.5`), `static`, and `compatibility matrix` pass. Further community testing across diverse environments and host builds is welcome; please report issues with your DSH version and carrier details.

### Fixes from #528

- **Click outside the viewport no longer reports success** (`src/browser-electron/provider-interaction.ts`): `document.elementFromPoint` returns `null` for an off-viewport target; the null case now returns `not_visible` instead of `ok:true`.
- **“Remove bridge only” no longer fails with `action must be reinstall`** (`src/browser-electron/maintenance-route.ts`): the bridge-maintenance route accepts both `reinstall` and `uninstall`, commits `uninstall-*` maintenance job ids, and persists `bridge.autoInstall=false` before uninstall maintenance starts.

### Fixes from #530

- **Electron host startup and errors (#524)**: the standalone Electron host no longer imports `@deepseek-ai/dsh-error` as a required peer; it resolves host `HarnessError` when available and falls back to a local base in standalone runtimes, preserving `instanceof`/carrier contracts. Host startup diagnostics are classified separately from guest quarantine.
- **Health banner (#525)**: excludes host-owned `maintenance.patch` limitations from the settings health issue count.
- **Windows native-messaging BOM (#526)**: strips an optional UTF-8 BOM from stdin across packet boundaries.
- **Client polling (#529)**: adds idle backoff and cleanup for takeover, open-request and delivery polling, and reuses unchanged takeover state.

## 1.3.0 (2026-12-16) — Windows/Web 验收回归修复与 Web 侧栏自动化

### 主要变化

- **Web 侧栏自动化**：Web sidebar 现在是如实声明的自动化载体，可在沙箱代理页面内导航、观察、点击、输入、滚动、执行受限脚本和捕获引用；它不是 CDP，输入是 synthetic DOM input，截图、下载、cookie 导出、原生标签和 trusted input 仍不可用。
- **Windows 自动填充与 Tauri 维护**：修复桌面桥接/webview 自动填充中继、导航期半安装状态和 Tauri 退出菜单维护超时。
- **外部 Edge/Chrome 可见性**：`browser.channel=edge/chrome` 且 `browser.headless=windowed` 时不再被 quiet 硬编码停到离屏窗口。
- **Web guest 兼容**：直接 `location.*` 导航回到代理，子资源瞬时网络错误有一次有界重试，微博媒体不再因 ORB/CORS/Referer 组合黑屏，容量较大的现代 JS bundle 可正确重写且重写耗时显著降低。
- **性能**：静态重写资源保留同一 `storage-context`，避免核心 JS/CSS 被预加载一次、运行时再改写成第二次请求；真实 Weibo 侧栏复测重复对为 0。代理 HTML 首包仍存在约 4 秒级上游/代理延迟，作为已知限制继续跟踪。
- **工具边界**：`dsh_browser_web_fetch` 的适用边界、Web 自动化限制和兼容性事实已明确，减少模型把 Web 侧栏误认为完整 CDP 载体的情况。

### 验证

- 未发布 tarball 已在真实 Windows Web/Desktop 验证；Web 侧栏用真实点击完成整局简单数独（58/58 步），微博 reload 后可见图片无 broken、视频无黑屏症状。
- PR #511 CI 13/13 通过；本版本仍未声称解决 #148/#216 的长时间渲染进程内存问题，也未声称 Web 侧栏具备 CDP/trusted input。

## 1.2.2 (2026-12-04) — Browser-owned batching, carrier architecture closeout, and release blockers

### Release-blocking fixes

- **The standalone Electron runtime no longer hard-requires npm** ([#309](https://github.com/wqty123/dsh-browser/issues/309), [#358](https://github.com/wqty123/dsh-browser/issues/358)): provisioning is owned by one shared bootstrap. It still uses npm when present, but can also use the pnpm bundled with DSH (or a system pnpm) to create the same `node_modules/electron` layout, and its dependency-closure check understands pnpm symlink/virtual-store layouts. Recovery text no longer treats missing `npx` as the only path.
- **The compatibility report can prove Electron automation**: a bounded spawn probe can move Electron-backed `browser.*` capabilities out of permanent unknown; failed probes remain honestly unknown. Unknown `panel.*` states also no longer use the terminal `panel-unavailable` reason code.
- **Published peer ranges use the real package version lines** ([#327](https://github.com/wqty123/dsh-browser/issues/327)): `@deepseek-ai/cordis` is published as `>=4.1.0 <5.0.0` and `@deepseek-ai/schemastery` as `>=3.19.0 <4.0.0`. Only peers that actually follow the DSH version line keep the `engines.dsh` range, removing the permanent “above the explicit upper bound” health warning on rc.5.

### Major changes since 1.2.1

- **Security and credential boundaries:** page-script execution is off by default and explicitly opt-in; credential vault writes are serialized across processes; fill validation, origin matching, OS keychain evidence, and local route boundaries were hardened; tool registration refreshes when settings change.
- **Evidence-bearing tools:** compact snapshot diffs, audit receipts, structured scrape validation, network waterfall/timing, download byte/hash evidence, trusted input generations, permission presets, download type policy, keyboard accessibility, and password CSV import are now part of the tool surface.
- **Carrier architecture closeout:** scraping, content projection, forms, input, traversal, credentials, history, document epochs, challenges, and readiness now sit behind fixed page operations / projections / the session journal instead of each carrier owning its own copy of the facts.
- **Real interaction and lifecycle reliability:** ambiguous semantic targets are refused rather than guessed; clicks wait for scrolling to settle; system-browser downloads, current PerimeterX challenge copy, unattended-vs-interactive presentation, and bounded managed-browser teardown were fixed.
- **Background tasks and batching:** the browser task worker supports incremental progress, revision-aware waiting, stop/steer, durable journals, and output evidence. `dsh_browser_code` is browser-owned in both standard and PTC modes; under PTC, host `run_code` is only transport. Cross-navigation scripts now fail with an explicit split-and-resume error.
- **CI closeout:** static checks run once; the three-DSH compatibility matrix remains; full real-browser E2E runs only on rc.5 while rc.3/alpha.3 run boundary smoke tests, and pack is no longer repeated three times.

### Still not claimed as fixed

- The long-running renderer memory / VM-region growth in [#148](https://github.com/wqty123/dsh-browser/issues/148) and [#216](https://github.com/wqty123/dsh-browser/issues/216) still lacks a confirmed reproduction. This release contains related lifecycle mitigations, but does not claim those issues are closed.

## 1.2.1（2026-12-01）— 修复 npm 1.2.0 的宿主补丁规格 0 字节

- **1.2.0 的发布包里 5 个 alpha3 宿主补丁规格是 0 字节**（`v023-alpha3-revision1/2/3/4/6.json.gz`）。`apply.mjs` 在模块加载期 `gunzipSync` 它们，抛 `Z_BUF_ERROR`，`browser-electron` 的 fiber 因此从未激活，载体整体失效，任何浏览器工具都报 `no browser provider is registered`（issue #188）。
- **规格加载改为容错**：新增 `dsh-host-patch/spec-load.mjs`，逐个读取规格；缺失、空文件、损坏的 gzip 都被跳过，只丢那一条修订，载体照常启动。
- **出包前拒绝空文件**：`scripts/pack.mjs` 现在会扫描暂存树，任何 0 字节文件都会让打包失败并列出路径——同类的截断不会再进到 npm。
- **`.gitattributes` 给 `*.gz` 标注 `binary`**，避免文本归一化把二进制规格当成文本处理。
- 回归测试：`tests/host-patch-spec-load.test.mjs`（含"某个修订 0 字节时 `apply.mjs` 仍能 import"）、`tests/pack-consumer-paths.test.mjs`（空文件被报出）。
## 1.2.0（2026-11-30）— DSH 0.2.3-alpha.3 适配与修复批次

合入 alpha3 适配与修复批次（PR #149–#184）：

- **适配 DSH 0.2.3-alpha.3**（#158、#161、#165、#166）：工具运行时与客户端构建适配 alpha3；宿主补丁按 spec 标记 alpha3 修订版本（r4）、绑定 dockkit 客户端入口的 `openReservedTab`、补齐 alpha3 主扩展依赖与渲染持有修正；alpha3 缺少 disabled 标签令牌与稀疏工具栏状态时回退。
- **Web guest 隔离与凭据轮换**（#153、#159）：guest 能力按 peer 生命周期约束并可轮换，过期撤销留墓碑、续期撤销竞态关闭；凭据 guest CORS 中和，恢复 opaque 隔离语义，保留下载语义。
- **凭据保管库 MVP**（#168）：加密凭据库、原生侧栏自动填充、桌面 Chrome 填充验证，写入支持回滚、填充防页面/导航滥用。
- **扩展 MV3 保活与管道超时**（#182、#184）：native host 周期 ping 保持扩展 worker，断开后短退避重连；relay 管道连接有独立的 1500ms 截止，不再与认证超时共用导致秒级卡顿。
- **会话释放清理**（#177–#181）：`releaseSession` 关闭会话的 panel guest，失败的 `ensureSidebar` 回收 guest；显式 release 才关闭页面；alpha3 rev7 原生槽位释放立即撤销；桥接恢复后清除中断的维护提示。
- **维护与重试**（#169、#172、#173）：卡死的 Desktop 超过优雅退出期限后强制终止；杀进度窗口前验证 pid 归属；中断的桥接任务显示为可重试而非静默；卡住的载体尝试不再阻塞后续重试。
- **其它修复**（#149–#152、#154–#157、#160、#163、#164、#167、#170、#183）：不可用 panel 诚实失败且不回退载体、重定向后允许原生接管；#132 重复注册根治；真实 CDP 视口几何与浏览器缩放截图修正；恢复独立 Electron 供应与不完整运行时拒绝；guest 代理 undici 内联进包；签名未打包 native 的安装器校验；rc.5 样式表自注入回退；panel 服务注册表与最长寿命服务保持控制权；模态/菜单覆盖时隐藏侧栏 guest；就绪读取不再随载体刷新持有；清单未声明的链接依赖按残留处理。
- **已知限制**：rc.3 恢复的侧栏标签页重启后不自动恢复；Web 模式下 guest 页面可通过 `location.href` 读到代理 URL；#148 的内存泄漏未复现（已含缓解）；完整真机 Desktop/Web 验收尚未全部完成。

## 1.1.0（2026-11-28）— 桌面端识别与退出修复合并发布

包含 1.0.4 的全部内容，并合入原先拆分的桌面端修复（PR #144）：

- **官方 Desktop 0.14.0 被正确识别**（#112）：`out/main/index.js` 入口 + `@deepseek-ai/dsh` 依赖作为候选入口，识别后按可打补丁状态给出说明，而不是当作"未检测到桌面端"。
- **退出不再被永久取消**（#137、#125）：`will-quit` 里 `preventDefault()` 之后的重入有截止时间，单实例锁随之释放。
- **native host 以 node 方式运行**（#129）：启动器带上 `ELECTRON_RUN_AS_NODE=1`，扩展连接不再拉起 GUI 实例抢焦点。
- **第三方壳被识别并说明**（#62）：共享包名但入口不同的 electron-vite 外壳，状态检查与安装器点名拒绝并说明原因，不改动任何文件。
- **宿主补丁 revision 9 快照**与标记随注入体移动。
- 1.0.4 的全部修复：出包完整性校验（`browser-extension/` 缺失即拒绝）、peer 范围改写、#140 截图几何、#127 dock 会话切换、#132 幂等注册、#142 终态失败失效、#126 仅移除桥接。
## 1.0.4（2026-11-28）— 打包形态修复与设置页收敛

- **修复 1.0.3 的打包缺陷（本次发布的主因）。** 1.0.3 的 tarball 缺 `browser-extension/`，导致 `native-host/install.mjs` 在真实桌面上报 `ERR_MODULE_NOT_FOUND: browser-extension/constants.mjs`，本机消息宿主注册全线失败，设置页显示 `DESKTOP_MAIN_EXTENSION_UNSUPPORTED`。现在 `scripts/pack.mjs` 整包复制、按 `files` 打包，并在出包前校验 10 个运行时关键路径（含 `browser-extension/constants.mjs`、`native-host/install.mjs`），缺一即拒绝出包；`npm run` 的发布清单不再删除 `files`。1.0.3 已标记废弃并指向 1.0.1。
- **发布链路的 peer 修复。** `scripts/publish-manifest.mjs` 把 `workspace:^` 改写成真实范围（`>=0.2.2-rc.3 <0.3.0`），避免 tarball 安装拿到无法解析的 peer。
- 其余内容同下方「设置页按载体收敛」一节（截图几何、dock 会话切换、幂等注册、补丁区显隐等）。
### 设置页按载体收敛与两个用户可见修复（1.0.4 内容明细）

- **#131 增加"替换已有安装"的备份路径。** `node tools/deploy-local.mjs --replace` 先把旧安装目录改名为 `<target>.backup-<时间戳>` 再装新版本，避免覆盖后新旧文件混杂；目录链接（Junction）安装会被拒绝并提示先移除链接。npm 安装仍走 DSH 的"先移除再安装"。
- **#140 截图按页面视口截。** 本机复现：页面 `viewport 1254×707`，截图却是 `231×960`（同一文档，洋红背景可见），说明原生 capture 描述的是"视图"而非页面布局面。现在原生截图的长宽比与 `Page.getLayoutMetrics` 的视口不符时，改用 CDP 视口 clip 重截；形状相符（含 DPR 2）不重截。`tests/screenshot-geometry.test.mjs` 守住这三条。
- **桥接重装不再卡在交互提示。** 用户机器的重装日志里 pnpm 打出一行 `?`（供应链接策略确认）后非零退出，事务回滚，桥接永远修不好。reconcile 现在以 `CI=true`、`--reporter=append-only` 运行，无人值守命令只产出日志、不提问。
- **#127 发布去重。** 标签页每次 tick 都会重建快照并写 store，store 每次 `set` 都通知订阅者，dock 于是重渲染再发布——这是 React #185 的典型燃料。现在快照未变化时不写 store（`sameFrameState`），新 `tests/frame-state.test.mjs` 守住"同值不发布、任一字段变化仍发布"。
- **#132 重复注册防护。** 同一上下文第二次 `apply()` 直接跳过并打 warn（`apply-guard`），版本自更新产生的新 bundle 仍是新模块实例、照常注册；`watchClientVersion` 与 `applySettingsSection` 各自 try/catch，一个注册失败不再连坐整批。
- **#59 诊断。** runtime status 逐条解析 6 个 host peer，未解析的在诊断区列出（包名 + 解析器原文），这是"四入口不激活"最缺的一条证据。
- **#106 诊断。** 每次载体采纳都记 reason（最近 8 条）并在诊断区列出，用于判断"选了 Chrome 却走侧栏"是检测失败还是被侧栏覆盖。
- **#140 的读数进 `dsh_browser_state`。** 状态行现在带 `viewport 1029×768 @2 (window 1050×1784)`：截图尺寸与页面自报几何不一致时，这一行就能证明"截到的是另一个 surface"。探测版本升到 10，已加载的页面会自动重装探测。
- **#142 桥接恢复后不再常驻「桥接维护失败」。** 上一次维护的终态 `failed` 记录只会在下一次维护开始时被覆盖，桥接明明已经 `installed` 且 `running`，设置页还是常驻红字。现在桥接健康时这条终态失败不再渲染（诊断折叠里仍保留原始记录），只有桥接仍不健康时才提示。
- **#126 新增「仅移除桥接」出口。** 宿主维护任务接受 `uninstall` 动作：还原宿主补丁与拆包布局后即停止，不再顺手重装；设置页在桥接行里给出「仅移除桥接」按钮，作为桌面集成本身出问题时的退路。
- **宿主补丁区按「这一版还需要吗」显隐。** 补丁规格里带上 `native` 标记（0.2.3 线已原生支持），宿主回报 `needed`；面板只在 `needed === false` 时整块隐藏，老版本（rc.3 / rc.5 / Tauri）仍显示。补丁操作收敛成**一个按钮、与标题同一行**：未打=安装、已打=卸载、出问题=重装。
- **可用状态统一绿色。** CDP 就绪、已找到但尚未启动的浏览器、Web 侧栏都算「可用」，统一绿色徽标；琥珀色只留给真正不可用。
- **浏览器扩展与「仅用 CDP 驱动」收进高级设置。** 主面板只保留「默认浏览器 + 环境检查（CDP）」；扩展状态、一键安装、「用我自己的浏览器」的选择在展开高级设置后才出现，不展开不渲染。
- **Web 表面不再报告 Desktop 专属状态。** 桥接、宿主补丁、扩展注册三类诊断都要求 `window.dshDesktop` 存在；Web 端侧栏状态改为「Web 侧栏可用」，不再借用桥接措辞。

## 1.0.3（2026-11-27）— 载体预算收口与文案去混排

- **载体与维护的时间预算收进 `assets/browser-policy.mjs`。** 同一个 30 秒原先在四个模块各写一遍（桌面桥调用、CDP 命令、桥接安装、profile 命令），改一处会漏三处；现在分别由 `CARRIER_CALL_TIMEOUT_MS` / `CARRIER_DOWNLOAD_TIMEOUT_MS` / `CARRIER_PROBE_TIMEOUT_MS` / `MAINTENANCE_PROCESS_TIMEOUT_MS` / `MAINTENANCE_QUIT_WAIT_MS` / `PROFILE_COMMAND_TIMEOUT_MS` 表达，并新增 `tests/carrier-budgets.test.mjs` 守住“探针 < 调用 ≤ 下载”的语义顺序。
- **缺浏览器提示不再中英混排。** `missing-system-browser.ts` 里 `'本机 Chrome / installed Chrome'` 这类同一字符串塞两种语言的写法改为单一英文标签（该提示正文本就是英文）；中文用户的入口是设置页的载体名，仍由面板文案负责。

## 1.0.2（2026-11-27）— 适配 DSH 0.2.3-alpha.2

- **`engines.dsh` 回到已验收的下限 `>=0.2.2-rc.3 <0.3.0`，CI 增加 0.2.2-rc.5 一条腿。** 之前的下限一度被抬到 `0.2.3-alpha.2`，官方桌面（内置 `0.2.2-rc.5`）因此装不上；而 0.2.3 的鉴权修复在运行中的 0.2.3-alpha.2 宿主上实测已经生效（插件路由返回 401 而不是 503），不需要靠抬下限来“声明支持”。现在三行都进 CI：rc.3、rc.5、0.2.3-alpha.2，`0.2.2-rc.1` 及更早仍被拒绝。
- **Web 侧栏的引用通道恢复。** 客户端只接受隔离来源（`null`）的消息，而授予了同源存储的载体会从本应用来源发消息，于是引用确认、子标签请求全部被丢弃。现在两种来源都接受，仍以 `event.source` 证明是同一个帧。
- **文档不再对已加载的页面报“加载失败”。** 等不到文档身份回执时不再触发 `guestFailed`（那会把整个载体标记为不可用），而是按已加载处理，引用通道保持不可用状态。
- **路由常量收敛到 `assets/browser-policy.mjs` 一处。** 打开请求、表面声明、桥接动作、宿主补丁维护、自动维护、接管、Web 来源这 7 条路由原先在模块里各自声明，客户端设置面板另有 7 处字面量；现在宿主与客户端都从同一份协议常量导入。
- **`dsh_browser_do` 的 tap 不再把按钮自己的子元素当成遮挡。** 可达性检查只比较 `elementFromPoint` 命中的元素描述，Heroku 登录按钮 `<button><i> Login</i></button>` 命中的是 `<i>`，于是报“被遮挡”。现在命中目标本身或其后代（含 open shadow root 内）都算落在目标上；目标内部的浮层（模态框）与真正的遮挡照旧按遮挡处理。
- **`dsh_browser_do` 不再把 `{"type": "field", …}` 当成输入步骤。** 之前只数步骤里属于步骤种类的键，模型写的 `{"type":"field","selector":"#username","text":"tomsmith"}` 被当成 `type` 步骤，在没有焦点的页面上输入字面量 `field`；`{"type":"tap",…}` 同理。现在参数 schema 的每个步骤是只含一个种类键的 `oneOf`，描述里给出 field 与 tap 示例，含其它键的步骤在任何动作执行前就被拒绝。
- **没有可编辑元素获得焦点时，输入直接报错而不再让页面崩溃。** Electron 访客页（DSH Desktop 与 DSH Tauri 侧栏）在无焦点时收到 `insertText`（原生或 CDP `Input.insertText`）会让渲染进程崩溃，DSH Tauri 随即关闭该页，页面显示「could not load」，标签页和浏览器句柄全部失效。现在 `type` 先确认焦点在文本框、文本域、可编辑元素或 `designMode` 文档上，否则返回 `BROWSER_TYPE_NO_FOCUS`，不发送任何输入。
- **Web 代理与引用取图不再受 DNS 重绑定影响。** 之前先解析一次目标做本机/内网/DSH 主机检查，连接时 `fetch` 再自己解析一次，第二次的回答可以是回环或内网地址。现在 `handleGuest` 和 `fetchGuestResource` 每一跳都只连检查过的那个地址（undici `Agent` 的 `connect.lookup` 固定返回它，Host 与 SNI 不变）。
- **Web 侧栏引用带图片不再失败。** 冻结快照只带图片 URL，服务端却用 CDP 浏览器会话下载/栅格化，而 iframe 侧栏没有会话，结果每次都是 422 `image-unavailable`。现在来自已登记 Web 来源的冻结快照，图片由服务端按 guest 代理同样的目标规则（禁本机/内网/DSH 主机，逐跳检查重定向）和 guest Cookie 取回，按 `source-image` 保存。
- **带图片的网页引用不再在提交时断开。** 页面侧引用栏把整份冻结快照（图片内联）POST 到 `/dsh-builtin-browser/reference/capture`，快照本身允许到 `MAX_FROZEN_CAPTURE_CHARS`（400 万字符），但这条路由沿用了设置接口 64 KiB 的请求体上限，超出就销毁连接，浏览器只看到 `net::ERR_UNEXPECTED`（Tauri 实测 65,728 字节的标题+首段+信息框图片选择失败，纯文本成功）。capture 路由的上限现在由快照上限推出（每字符最多 3 字节 UTF-8，加 64 KiB 其余字段）；其它路由仍是 64 KiB。
- **网页引用的内容真正送到模型。** 之前引用的正文、表格和图片只在 `browserReferenceSubmission` 提交缝里拼装，而 DSH 0.2.2-rc.5 与 0.2.3-alpha.2 的发送路径是 `[...附件, { type: 'text', text }]`，从不调用它，模型只收到一个 `<dsh-browser-reference …/>` 标记。现在提交缝已删除：引用确认时，正文与 Markdown 表格作为一段 `<dsh-browser-quote>…</dsh-browser-quote>` 引文连同来源标记插入输入框，随消息原样发送且只发送一次；图片经宿主自己的拖放路径（`conversation.createDrafts` + `inputActions.addAttachments`）放进输入框附件，引文中留有对应占位。已发送气泡仍只显示引用胶囊。卡片上的「引用评论」不再单独发送，补充说明直接写在输入框里。
- **安静模式下 Installed Chrome / Edge 打开第一个页面不再抢焦点。** 浏览器以 `--no-startup-window` 启动，第一个页面会新建窗口；`Target.createTarget` 只带 `background: true` 时 Chromium 仍会激活这个新窗口并把它带到前台。安静模式现在同时传 `focus: false`，新窗口打开但不改变当前窗口焦点；已有窗口里的新标签页仍在后台打开。
- **安静模式下 Installed Chrome / Edge 的第一个窗口不再盖住屏幕。** `focus: false` 只保住了键盘焦点，新窗口仍以正常状态出现在最前。最小化不可行：最小化窗口里的页面是 `hidden`，rAF 停止（Windows 实测 6 秒 0 帧），百度数独这类页面不渲染。现在第一个页面用 `Target.createTarget` 的 `newWindow` + `left`/`top` 直接建在屏幕之外、窗口状态保持正常（不支持该参数的旧 Chromium 退回不带它创建，随后用 `Browser.setWindowBounds` 移走）；建好后按页面自己的 `screen` 检查，仍与某个显示器重叠就继续往外移，直到不落在任何显示器上。启动参数加 `--disable-backgrounding-occluded-windows`（否则 Windows 遮挡检测会把屏外窗口当成隐藏）、`--disable-renderer-backgrounding`、`--disable-background-timer-throttling`。agent 的导航与切换标签从不移动这个窗口；用户在面板里选中标签、或请求人工接管时，把它移到主显示器并缩放到放得下，不激活窗口（选中的标签在后台时才 `Page.bringToFront`），在 Windows 上，窗口停在屏外期间有一个隐藏的 PowerShell 进程（Add-Type 只编译一次，每 500 ms 查前台窗口）在看前台窗口：用户从任务栏或 Alt-Tab 激活它（前台窗口属于我们的 Chrome 进程、且不在任何显示器上），同样移到主显示器；CDP 点击只让页面获得焦点、不会让窗口成为前台，所以 agent 操作不会触发。接管一个藏在别的标签后面的页面时，`Page.bringToFront` 会抢前台，因此等用户激活窗口后再发。监视进程在没有窗口停在屏外、浏览器重置或插件退出时停止，父进程消失时自行退出；PowerShell 不可用或崩溃时只记一次日志，退回面板与接管两条路。非 Windows 不启动监视，接管时隐藏页面立即 `bringToFront`。此后窗口归用户，插件不再移动。非安静模式不变。
- **DSH Tauri 侧栏登录在重启后保留。** DSH Tauri 不运行 DeepSeek Harness Desktop 的 `lib/main.js`，主进程是 electron-rs，侧栏页面拿到的是内存分区 `electron-browser-<uuid>`，重启后 Cookie 和 localStorage 全部丢失；插件也因此报告「DSH Desktop not found」。现在插件按 `runtime/<平台>/electron-rs.json` 的 `dsh-tauri` 标识识别 DSH Tauri（优先识别承载当前进程的那一个），设置页显示「DSH Tauri 侧栏补丁」，一键把宿主补丁 `dsh-host-patch/tauri.json` 应用到 `runtime/browser.cjs`（按 v0.33.0 原文件的 sha256 匹配，可恢复）：侧栏改用按 DSH_HOME 区分的持久分区（与 rc.5 一致，多个窗口共用同一份登录），并把 Chromium 退出时丢弃的会话 Cookie 存档、在下次发放侧栏页面前恢复。重启 DSH Tauri 后生效。Electron DSH Desktop rc.3 / rc.5 的补丁与桥接不变。
- **反爬拦截处理。** 拦截页识别收进一个分类器 `browser/anti-bot.ts`，页面内检测与 Web 代理共用：除 Cloudflare、reCAPTCHA、hCaptcha、Turnstile 外，还识别 PerimeterX「按住」、DataDome、滑块、百度安全验证、403/429 拒绝访问和 IP/网络封锁；只认可见的验证控件，登录页上的隐形 reCAPTCHA 不再被当成拦截。每个结果带 `recovery`（`takeover` 交给人工、`wait` 等待自动放行、`retry` 可重试、`environment` 环境限制）、建议和备用公开来源（站点 API、Bing / DuckDuckGo 搜索结果、Wayback Machine / archive.today 存档）。`dsh_browser_open` 遇到拒绝访问类拦截时暂停（默认 2.5 秒，`DSH_BROWSER_BLOCK_RETRY_MS` 可调）后在新会话中重试一次，人工验证和 IP 封锁从不重试；验证码一律不自动处理。
- **去掉明显的自动化标记。** 启动参数加 `--disable-blink-features=AutomationControlled`，页面上的 `navigator.webdriver` 不再为 `true`；无头模式下插件自己创建的页面使用同版本的普通 `Chrome/` UA（去掉 `HeadlessChrome`），用户自己的标签页不改。有显示器时 `headless: auto` 仍使用可见窗口。
- **Browser Use P0：动作后摘要。** `dsh_browser_code` 中每个动作（click、goto_url、type 等）的输出末尾多一行 `→`，说明动作后浏览器所处位置：导航到的 URL、新开或关闭的标签页、当前活动标签页；读取类调用不加。摘要通过 `list_tabs` 读取，它从不启动浏览器。
- **Browser Use P0：`wait_for_new_tab(triggerFn?, timeoutMs?)` 与 `with_tab(tabId, fn)`。** 前者执行触发函数（如 `() => click('打开报告')`）并返回它新开的标签页 `{ id, url, active }`，不传触发函数时等待调用之后出现的新标签页；后者在指定标签页上运行 `fn`，结束（含抛错）后切回原标签页。标签页轮询不进入调用 trace。
- **Browser Use P0：带标注的截图。** `dsh_browser_screenshot({ annotate: true })` / `screenshot({ annotate: true })` 仅在本次截图期间为视口内可交互元素绘制编号框，截图后立即移除，并返回 `elements: [{ id, x, y, role, label }]`（x/y 为视口 CSS 像素中心点，可直接用于 `click({ x, y })`）；不支持与 `fullPage` 同用。
- **Browser Use P0：同源 iframe 与开放 Shadow DOM 遍历统一。** 新增页面侧共享遍历 `deep-dom`，`find`、按 CSS/文本定位、`wait_for_element`、`read({ selector })`、`scrape`、`scroll` 到选择器、`upload_file` 与标注截图都会进入开放 shadow root 和同源 iframe（跨源 iframe 与 closed shadow root 仍不可见）；iframe 内命中的坐标换算为顶层视口坐标。`find` 不再命中 `<script>` / `<style>` 中的文本。

- **`dsh_browser_code` 超时或取消后保留已打印输出与已完成调用。** 之前 DSH 会把被取消调用的返回内容替换成 `tool call aborted`，已打印的输出因此丢失；现在由 `finalizeContent` 写回本单元的输出。单元停止时会先等仍在执行的调用结束（最多 5 秒），输出末尾和结构化结果的 `trace` 中列出每个调用的结果（`ok`、`error`、`interrupted`），避免与下一单元重叠，也便于判断哪些动作已经发生。
- **快捷函数失败也抛出 `ToolCallError`。** `click`、`goto_url` 等与 `tools.*` 一样带 `toolName` 和 `code`。
- **CI 同时验证 DSH 0.2.2-rc.3 与 0.2.3-alpha.2。** 两条线分别使用各自的 Cordis / Schemastery 版本组装工作区。
- **工具错误带稳定代码。** `dsh_browser_*` 失败时抛出 `HarnessError`（`@deepseek-ai/dsh-error`），DSH 在 `tool/result` 与 PTC 程序中都能读到 `{ name, code }`：人工接管等待为 `BROWSER_TAKEOVER_PENDING`，未知工具组为 `BROWSER_UNKNOWN_TOOL_GROUP`，已有代码（如 `BROWSER_BRIDGE_VERSION_MISMATCH`）保留，其余为 `BROWSER_TOOL_FAILED`；消息文本不变。
- **载体设置只读当前 `DSH_HOME`。** 删除了写死的 `D:/dsh-home` 回退路径。
- **Node 引擎声明为 `^24.22.3 || >=26.13.1`**，与 DSH 0.2.3 一致；`engines.dsh` 仍为 `>=0.1.1-rc.2 <0.3.0`。
- **第三方 DSH Desktop（[#62](https://github.com/wqty123/dsh-browser/issues/62)）明确不支持。** `dataelement/dsh-desktop` 同样名为 `dsh-desktop`，但入口是 electron-vite 的 `out/main/index.js`，没有桥接所挂接的 `lib/main.js` 主进程。状态检查与安装器现在点名拒绝并说明原因，不改动任何文件；请使用 DSH Web 或 DeepSeek Harness Desktop。
- **宿主补丁仍只覆盖 DSH 0.2.2-rc.3 / rc.5。** 在 0.2.3-alpha.2 上它报告 `unsupported version` 且不写任何文件，插件使用自身的侧栏载体；这是有意保留的行为，0.2.3 正式版发布后再按其 Desktop 字节制作补丁规格。
- CSS 已按 DSH 客户端模块的样式元数据挂载（`data-plugin` / `data-plugin-css`），会话状态未使用 `useSessionStatus`，Node PTC 的持久 REPL 说明已与 0.2.2-rc.5 起的行为一致，这三项无需改动。

## 1.0.1（2026-11-23）

### 修复：Windows / Tauri 上插件启用后代码执行失败（[#71](https://github.com/wqty123/dsh-browser/issues/71)）

1.0.0 加载时把 `ELECTRON_NO_ASAR=1` 写进了宿主进程的 `process.env`。此后宿主启动的每个子进程都继承它：DSH Tauri 以 Electron-as-node 运行、内核打包在 asar 里，`dsh-subprocess-local` 的 Windows Job runner 读不到自己在 asar 里的入口，直接以退出码 1 结束，表现为 `Windows Job runner exited with exit code 1 before proving its managed range empty` 或 `write EPIPE`。现在插件不再改动宿主环境；只有插件自己启动的包管理子进程在各自的环境里带 `ELECTRON_NO_ASAR=1`。

## 1.0.0（2026-11-22）— 自 0.5.8 以来的更新

这是自上一次公开发布 [v0.5.8](https://github.com/wqty123/dsh-browser/releases/tag/v0.5.8) 以来的累计更新。0.6.x 和此前的 0.7.x 是开发版本，不需要逐个安装。

### 侧栏面板与起始页

浏览器面板有地址栏、前进／后退、刷新和对话内标签。空白标签提供起始页，可选择默认搜索引擎，也可添加、删除常用网址；快捷方式与 `session` 工具组中的 `dsh_browser_shortcuts` 共用同一列表。载体、桥接状态、安静模式、远程观看与引用选项集中在 **设置 → 浏览器**。

### 浏览留在当前对话

- **侧栏是默认载体。** Desktop 与 Web 的页面归发起操作的对话所有。旧设置 `auto`、`bundled` 现在也只使用侧栏；缺少能力时说明原因，不另开 Electron 窗口、下载运行时或切换到本机浏览器。
- **桌面侧栏更贴合窗口。** 页面宽度随侧栏和显示缩放变化。支持原生视图的 Desktop 可以把真实子页接入同一侧栏，保留 opener、命名目标和关闭语义；切换对话时，可由宿主保持原侧栏渲染。
- **Web 保留隔离。** 支持手动导航、文字选区引用与人工接管。普通新标签链接在同一侧栏打开，站点不能读取 DSH 应用的存储或会话凭据。Web 不提供原生 CDP，也不模拟依赖 opener 的子页。
- **Chrome / Edge 仍是显式选项。** 默认使用 DSH 管理的独立配置。偏好个人浏览器时，可用扩展复用现有登录态；扩展不可用时，新会话固定使用独立配置的 CDP，清理不关闭个人窗口和原有标签。

### 网页引用保留格式，也能回到原文

在网页上划选内容，通过浮条加入对话。引用可保留段落、列表、链接、表格和公式；草稿里的引用可以预览、添加评论或移除。发送后只显示引用胶囊，不重复引用正文；悬停看保存的选区，点击 **回到原页面** 打开来源并定位。原标签已关闭时也可从引用重新打开来源；找不到原位置时仍可查看保存的预览。

### Windows 与 macOS 桥接维护

支持的 Desktop 安装可从 **设置 → 浏览器 → 卸载并重装** 退出、维护并重新启动。应用正常退出后才写入；正在进行的任务仍由 DSH 提示确认。随附的可选宿主补丁提供原生侧栏视图、子标签、后台渲染和主扩展。补丁按受支持的 DSH 0.2.2-rc.3 / rc.5 构建和备份校验，不能仅凭版本号判定兼容；不匹配的安装不会被强行改写。

Desktop 原生侧栏和 Web 代理各自在同一 `DSH_HOME` 内保留侧栏站点登录状态；二者不互相复制，退出登录和 Cookie 到期仍然有效。

### 常用工具直接用，复杂流程一次写

- **按需加载。** 常用浏览器工具默认可用；用 `dsh_browser_load_tools` 加载表单、导航、调试或会话等工具组。
- **两种批处理。** 固定步骤用 `dsh_browser_do`。标准模式的 `dsh_browser_code` 提供按任务隔离的 JavaScript REPL，可在后续单元复用变量；DSH PTC 模式默认用宿主 `run_code` 调用相同的浏览器工具。
- **取消更可预期。** 独立读取可并行，动作按顺序执行，同任务的代码单元不会互相抢占。解构、函数声明和多行模板可正常用于单元；执行中取消或到时仍返回已打印内容。页面动作不会被自动撤销。

### 升级提示

Desktop 和 Web 各有独立 profile。从 0.5.8 升级时，在要升级的 profile 中先移除旧包、再添加 1.0.0；无需清空 `DSH_HOME`。更新 Desktop 后重新检查桥接状态；若部署禁止修改宿主文件，请不要使用宿主补丁。不支持的操作不会触发外部浏览器回退，登录、验证码和敏感确认仍由用户接管。

**近期功能 PR：** [侧栏、引用与外部浏览器 #63](https://github.com/wqty123/dsh-browser/pull/63) · [Desktop 宿主能力 #64](https://github.com/wqty123/dsh-browser/pull/64) · [macOS 桥接 #65](https://github.com/wqty123/dsh-browser/pull/65) · [工具与批处理 #66](https://github.com/wqty123/dsh-browser/pull/66) · [REPL 稳定性 #67](https://github.com/wqty123/dsh-browser/pull/67)

详细用法见[用户指南](docs/user-guide.md)和[兼容性与边界](docs/limitations.md)。

### 桌面端探测补上注册表与平台约定位置

此项来自 [#49](https://github.com/wqty123/dsh-browser/pull/49)，已包含在 1.0.0 中。

`findDesktopInstall` 与安装器的默认探测已改为多根扫描，但仍有两个真实安装看不见：

- 自定义安装目录只记录在卸载登记表里，不读注册表就找不到（实测：`E:\Applications\DeepSeek Harness`，不设任何环境变量时返回 `undefined`）；
- macOS / Linux 上多根扫描完全由 Windows 环境变量驱动，全为空，一律返回 `undefined`。

现在在原有顺序之后追加两级来源：卸载登记表的 `InstallLocation`、平台的约定安装位置（macOS 的 `/Applications`、`~/Applications` 下的 `DeepSeek Harness.app` / `DSH Desktop.app`，Linux 的 `/opt`、`/usr/lib`、`~/.local/share`）。另外同时认可 `tools/install-web-plugin.mjs` 早已使用的 `DSH_DESKTOP_APP`（与 `DSH_DESKTOP_PATH` 并存）。

每一处候选仍要通过 `readDesktopIdentity()`，放宽的只是"去哪找"，不是"什么算安装"；原有根仍然优先，残留的注册表值不会改掉正常安装的判定。两级新来源都做成可注入参数，供测试隔离。

边界：macOS / Linux 的路径逻辑有测试覆盖，但**未在真机上端到端验证**。

下列 0.6.x–0.7.x 条目是未发布的开发记录，保留曾尝试并回退的方案，不代表升级后仍提供这些行为。

## 0.7.42（2026-11-20，本地开发记录）

### 引擎画面载体的引入与回退

上一版"不走代理"解决了渲染，却让侧栏读不到页面内容，引用只能靠工具用 `excerptText` 指定原文。这一版换一条路：页面在真实引擎里跑，侧栏按自己的尺寸与像素密度把它的画面画出来，输入一对一转发。

- 点击、拖拽划选、滚轮、按键与输入法提交全部可用：输入法经隐藏输入框收集合成结果，提交后整段转发，中文一次输入不拆字。
- 面板拉伸时重设引擎视口，页面按新尺寸重排，而不是缩放一张位图。
- 页面弹窗不再被静默接受：`alert` / `confirm` / `prompt` 的内容回传并在画面内显示，十秒无回答自动接受，避免页面永久冻结。
- 右键转发为可信指针，页面自定义的上下文菜单可以在画面里打开。
- 复制粘贴桥接：`Ctrl+C` 读取引擎选区后写入剪贴板，`Ctrl+V` 读取剪贴板后整段键入。
- 页内查找与缩放转发到引擎：宿主的查找只能搜到宿主文档（画面是一张图），改由引擎执行 `window.find` 与页面缩放。
- 页面自己打开的窗口会被枚举成标签，点击即可切换。
- 文件上传由宿主列目录代选（仅下载目录与当前工作区），选中后注入页面的 file input。
- 画面状态可读数：右下角读出帧率、累计帧数、平均帧大小、最近帧时间与重连次数，并写回宿主日志，用于区分"引擎慢"与"链路断"。

### 本轮修掉的七个实测缺陷

- 引擎被判为自动化：`navigator.webdriver` 为真、UA 含 `HeadlessChrome`、`--disable-gpu` 让 WebGL 报 `SwiftShader`。三者全部消除后必应搜索链路正常。
- 画面永远没有帧：`Page.startScreencast` 是页面级命令，但帧只发给启动它的那个 CDP 会话，订阅者退订后新连接即便启动成功也收不到。改为连接时夺取所有权（`Page.enable` → `stop` → `start`，被占用时重试）。
- 画面整体冻结：上一版"开流前先停流"的修法里停止是异步的，会落在新的启动之后，导致没有任何帧流在跑。
- 点击落点整体偏移：测量的是容器（412×996，含工具栏与标签条）而非画面本身（317×431）。改为优先测量画面区域。
- 引用已落库但输入框胶囊不出现：归属会话取错，且引擎会话的标签名在装配时被丢弃，恒为 `default`。
- 冷启动时永久显示"页面加载失败"：引擎还在启动，第一次请求被拒就把错误固定下来。改为首帧之前的一切失败都按"还在启动"静默重试。
- 同一引擎的两个画面互相覆盖视口：保证一个引擎只有一个画面，接管时释放旧的。

### 回退原因

画面是位图：文字发虚、滚动与点击有停顿、拉伸只缩放位图而不重排，达不到"和原本的侧栏浏览器一样清晰、操作无延迟、拉伸重排"的验收线，整体回退。

验收边界：实测覆盖引擎侧交互、必应搜索链路、拖拽划选与浮条、引用落库，以及独立探针宿主上的侧栏画面。未覆盖视频长时间播放与登录态跨重启；重排观感不合格正是回退原因。

## 0.7.41（2026-11-20）

### 面板读页的正文上限

- 面板读取的正文上限从 4,000 字改为 400,000 字：热点榜、结果列表都在页面靠后位置，只留前 4,000 字时"划线取原文"一律报 `excerpt-not-found`。
- `truncated` 不再由正文长度触发，只由元素数量触发。

## 0.7.40（2026-11-20）

### 直连渲染下的工具侧引用

- panel 面（侧栏直连渲染）没有 CDP 会话，拿不到实时选区；本版让引用不依赖会话：用代理读回的页面正文构造冻结快照，于是"直连渲染 + 工具引用"同时成立。
- 必须由调用方用 `excerptText` 指定原文；缺失时明确返回"panel 面没有实时选区"，找不到原文报 `excerpt-not-found`。
- 已知边界：引用需要调用方给出原文，划选后直接进入输入框的能力在这一版并不存在。

## 0.7.39（2026-11-20）

### 面板 open 处理适配直连渲染

- "工具打开了某页"的处理不再匹配 `/browser-view/guest` 形式的 iframe，只认插件自己的 `data-sidebar-browser-frame`。
- 打开地址时 `frame.src` 直接设为真实地址，与上一版的渲染路径一致。

## 0.7.38（2026-11-20）

### 打开页面不再走代理（侧栏 iframe 直连真实地址）

侧栏 iframe 曾把每个地址包进 `/browser-view/guest?u=…`，为的是让引用浮条能读到页面内容。代价是所有请求变成"服务端 fetch"：真实 Cookie、浏览器指纹、页面脚本都不存在，百度这类站点一律回人机验证页，而验证页依赖脚本与指纹，在代理里渲染不出来（白屏）。

- 侧栏 iframe 改为直接加载原地址：页面按浏览器原生方式加载，脚本、登录态、验证都能完成。
- 取舍写进代码注释：浏览优先；跨域 iframe 读不到页面内容，引用改由后续版本另行处理。

边界：直连之后，浮条与实时选区在侧栏页面上不再可用，引用只能靠工具侧用 `excerptText` 指定原文（见 0.7.40）。这条边界与本版目的直接相关，不是遗漏。

## 0.7.37（2026-11-20）

### 人机验证页换成可读说明卡

- 站点回挑战页时代理里渲染不出来，直接放行只会给一片白屏，连"发生了什么"都看不出。改为说明卡：写清侧栏通过同源代理加载、站点判定为自动化，并给出两个可执行下一步——打开该站首页、用系统浏览器打开同一地址。
- 卡片脚注保留上游状态码，便于排查。

## 0.7.36（2026-11-20）

### open 记录有效期收紧

- `OPEN_REQUEST_TTL_MS` 从 120 秒改为 10 秒：客户端两秒轮询一次，十秒足够送达；记录留得越久，"关掉侧栏后刷新又被拉起来"的窗口越大。

## 0.7.35（2026-11-20）

### 浏览器标签改为单实例

- 标签定义 `multiple: true` 改为 `false`：`multiple: true` 会让宿主在每次 `openTabIn` 时铸一个新的 content id，于是"先打开百度、再搜索数独"变成新开一个标签、上一页被丢弃。浏览器标签按会话只有一个，新地址在原地导航。

## 0.7.34（2026-11-20）

### 面板读页改用真实桌面 UA

- 面板读取页面时的请求头从自造标识 `dsh-builtin-browser/panel-reader` 换成真实桌面 Chrome UA，并补 `accept` 与 `accept-language`：自造 UA 会被站点当作爬虫直接拒绝。

## 0.7.33（2026-11-20）

### 反爬挑战识别与一次重试

- 按内容识别挑战（`安全验证`、`wappass`、`cf-browser-verification`、`Just a moment`），命中后先取站点根补一次 Cookie、带上根的 Referer 重试一次；仍失败就把响应交给上层。
- 判定不看罐子里有没有 Cookie：挑战页可能已经把上次的 Cookie 带上了。

## 0.7.32（2026-11-20）

### 预热结果判空

- `warmed !== ''` 改为 `warmed !== undefined && warmed !== ''`：没有 Cookie 时函数返回 `undefined`，旧判空会把它当空串继续往下走。

## 0.7.31（2026-11-20）

### 预热请求的 URL 类型

- 预热请求把 `URL` 对象改为 `.href` 字符串，避免运行期对 URL 对象做隐式字符串化的差异。

## 0.7.30（2026-11-20）

### 深链接预热

- 直接拉 `https://host/s?…` 这类深层地址时，站点看到的是"没有站点 Cookie 的首跳"并回安全验证页。本版先取一次站点根，把服务端种的 Cookie 收进罐子、把 Referer 指向它，这次跳转就变成正常的站内导航。
- 只在罐子里还没有该站 Cookie、且目标不是根路径时做一次。

## 0.7.29（2026-11-20）

### 还原 Referer

- 页面内跳转的 Referer 会是我们自己的代理地址，对站点毫无意义。本版还原成"上一页的真实地址"，站点才当成站内导航处理。
- 百度对 `/s?wd=…` 直接服务端拉取一律回安全验证；带上正确的 Referer 与首页 Cookie 后才会给结果页。

## 0.7.28（2026-11-20）

### open 记录改为按时间过期，不再由客户端清空

- 取消上一版的"回执清空"：同一进程里可能有多个 DSH 窗口或标签页，先问到的那个把记录清空后，另一个窗口就再也看不到这次 open，表现成"工具说打开了、这边没打开"。
- 改为只按时间过期（120 秒），每个客户端用 `sessionStorage` 各自记住"这条处理过了"，既不重放也不互相抢。

## 0.7.27（2026-11-20）

### open 重放的持久化与轮询节奏

- "已处理的 open 时间戳"从内存搬进 `sessionStorage`：那份状态以前刷新即归零，而宿主仍留着上一次记录，于是页面一刷新就把已关闭的侧栏和网页重新打开。
- 轮询改为页面不可见时不发请求、回到前台立刻补一次；节奏从 1.2 秒放宽到 2 秒。Web 端没有宿主到客户端的推送通道，这条通知只能由客户端来问，但不必在后台标签页里一直问。

## 0.7.26（2026-11-20）

### open 记录的回执清空

- 客户端把 open 摆进侧栏标签后回执，宿主随即清空记录；没有回执时旧记录会在刷新或换标签页时被重放，把用户关掉的侧栏重新拉起来。
- 新增 `clearLastOpen(at)`：只有记录的到达时间与回执一致时才清空。

## 0.7.25（2026-11-20）

### panel 面也能读到刚打开的页面

- Web 壳上 `dsh_browser_open` 把地址交给侧栏而不启动载体会话，读工具因此看不到刚打开的页面，报"nothing is open in this task yet"。本版记下 panel 面的地址，读工具通过插件自己的代理读同一页。
- 面板页读取独立成模块（`tool-browser/panel-page`），返回真实标题与元素列表，不再只给空壳。

## 0.7.24（2026-11-20）

### 表单中转带上真实地址

- 表单中转脚本改由注入处传入真实页面地址（`formRelayScript(target.href)`），表单 `action` 的解析基准不再依赖注入顺序。

## 0.7.23（2026-11-20）

### 表单中转的基准地址

- 表单中转脚本从 `data-dsh-guest-base` 读页面地址，解析 `action` 时以它为准而不是 `window.location.href`（后者在代理形态下是代理地址）。

## 0.7.22（2026-11-20）

### guest 代理改由根行注册

- guest 代理的注册从 Electron 行移到根行（新增 `web-guest`）：Web 上 Electron 行可能被关闭，代理不能随之消失。

## 0.7.21（2026-11-20）

### 同源 guest 代理成形

- 确立 guest 代理的完整形态：iframe 加载 `/browser-view/guest?u=…`，宿主取回页面、改写文档与子资源地址、注入引用浮条与表单中转，再从插件自己的源返回。frame 因此同源，选区、浮条与意图通道在 Web 上和在桌面 guest 里一样可用。
- iframe 呈现层与代理同步修改。

## 0.7.20（2026-11-20）

### 胶囊删除键的语义与轮询自愈

- 新增 `removeDraft` 文案（"从输入框移除这条引用"），胶囊内删除键改用它，与卡片上的"移除此条引用"区分。
- 引用序号改按草稿里的 `reflections` 计数。新增 `pollingRequested`：只有显式 `start()` 之后，会话绑定才自动重起轮询。

## 0.7.19（2026-11-20）

### 胶囊行改注册进 `conversation.input.chips`

- 胶囊行从 `conversation.input.overlay` 改到 `conversation.input.chips`：注册到 overlay 会让胶囊浮在输入框之上，占位文字与附件图片都会与它重叠（实测：胶囊出现时与占位文字重合，导入图片后图片盖住胶囊）。
- 注册进 chips 后胶囊属于输入框内部布局，附件与文字排版随输入框一起走。

## 0.7.18（2026-11-19）

### 引用路由与客户端接线

- 宿主侧引用路由与客户端入口同步调整。

## 0.7.17（2026-11-19）

### 删除键改用内联 SVG

- 胶囊尾部的删除叉从 CSS 伪元素改为内联 SVG：伪元素与字形都曾导致它不可见（某些字体把 `✕` 渲染成圆点或方框，实测多次只看到灰点或什么都没有）。

## 0.7.16（2026-11-19）

### 删除键可用化

- 胶囊尾部的装饰性灰点换成可点的删除键，位置就在原灰点处，不额外占位；叉先用 CSS 伪元素画（空元素，不依赖字形）。
- 坞根节点加 `data-dock-build="0.7.15"`，便于在页面上确认挂载的是哪一版坞。

## 0.7.14（2026-11-19）

### 胶囊独立成行

- 胶囊行改为独立一行（`width: 100%` + 下边距），此前胶囊压住了输入框的占位文字（截图里两行字重叠）。

## 0.7.13（2026-11-19）

### 引用坞整体打磨

- 引用坞的样式、装配、运行时与回复链接桥一并调整。

## 0.7.12（2026-11-19）

### 发送后退役胶囊、只插标记行、Web 的"回到原文"

- 每次坞渲染把当前草稿交给运行时：草稿由非空变空即"消息已被接受"，退役本会话的引用。此前发完消息输入框里还留着上一次的胶囊。
- 只往编辑器插入标记行，不插入引文正文：消息里出现整段原文属于信息泄露；标记行已能让草稿非空（"只有引用也能发"），引文本身保存在引用快照里。
- Web 形态（同源代理）没有浏览器会话，宿主的 reveal 只能回答 `session-unavailable`；这时用快照原文拼 `#:~:text=` 打开页面，由浏览器原生高亮——这是 Web 端"点胶囊回原文"唯一可靠的路径。此前胶囊里没有内容、点击报"侧栏网页不存在"。

## 0.7.11（2026-11-19）

### 幂等改为双指纹

- 一次划选会生成多条完全相同的引用：会话级指纹在页面侧拿到的会话 id 不一致时失效。改为两条指纹（会话级 + 跨会话兜底"页面 + 文本 + 评论"），且只对用户手选生效——agent 工具允许合法地重复抓同一段文本。

## 0.7.10（2026-11-19）

### 重复投递的合并窗口放宽

- 捕获幂等窗口从 5 秒改为 30 秒：页面侧同一次确认可能在更长的间隔里被发两次。

## 0.7.9（2026-11-19）

### 插入前先让编辑器拿到光标

- 确认按钮是在侧栏 iframe 里点的，那一刻焦点不在输入框，`insertQuote` 会静默失败（引文与标记都没进草稿）。新增 `focusEditor()`，插入前先把光标放回编辑器。

## 0.7.8（2026-11-19）

### 捕获幂等与插入限次

- 引用服务加捕获幂等：同会话、同页面、同文本、同评论在短窗内重复投递时直接返回既有引用。页面侧同一次确认可能被发两次（bridge 与 queue 各一次、点击与表单各一次），没有这层幂等，一次划选就会生成多张卡，表现为引用数量持续增长。
- 插入引文加 `MAX_INSERT_ATTEMPTS = 3` 限次重试：插入可能因编辑器未聚焦或修订号刚变而失败，但绝不能每轮都试，否则引文每秒叠加一条。

## 0.7.7（2026-11-19）

### 地址栏跟随页内跳转、插入账本持久化

- 新增 `recordObserved()`：页内点链接后 iframe 已显示新文档，应用却不知道地址；本版把已知地址换成观测值，地址栏才跟得上，也不再提示"URL 已变化"。
- 草稿 store 增加 `inserted` 账本并持久化：dock 重挂载（切会话、热替换）会重建运行时实例，内存记账随之清空，同一条投递被反复插进草稿——草稿里出现一整屏引号就是这么来的。

## 0.7.6（2026-11-19）

### 浮条定位、选区可见性与 iframe 高度

- 浮条定位首选选区第一行的矩形（`getClientRects()[0]`）：旧实现先折叠再按一个单元扩一格，跨块选区时 `endContainer` 是元素节点，扩一格得到整块高度，浮条据此判断"上方放不下"并被压到面板底部。
- 选区整体在视口外时不显示浮条：那种位置只会被夹到面板边缘，看起来就是"浮条卡在底部"。
- iframe 显式 `width/height: 100%`：它是替换元素，绝对定位下 `height: auto` 会退回固有高度（150px）；尺寸由父盒决定后，页面加载的内容变化不再回流到侧栏锚定高度，`ResizeObserver loop completed with undelivered notifications.` 那条往返随之消失。

## 0.7.5（2026-11-19）

### 投递泵提前启动、错误可见、标记行一次插入

- 投递泵移到任何可选集成之前启动：旧顺序把它放在最后，后面任何一步（可选 `uiConversation.userText` 注册等）抛错时，坞已渲染、会话也绑好了，唯独轮询没起来——现象是引用卡片永不出现、发送一直禁用，而外层 try/catch 把它吞成静默失败。
- 投递循环体的异常改为写一行可读诊断，以前是静默的。
- 标记行与引文一次插入：分两次插入时第二次会因编辑器修订号变化而失败，结果消息里只剩一段普通引文、没有"引用来源"胶囊。部件判别字段用 `type` 而不是 `kind`。

## 0.7.4（2026-11-19）

### 恢复按钮、guest 会话应答、去掉文档属性写入

- `restore()` 的目标改为 `restoreTarget ?? currentBrowserTarget(checkpoint)`：卡片由视图算出、快照里的目标在"本 occurrence 已带 url"时是 `undefined`，两处各算一遍就会出现"卡片在、点了没反应"。
- guest 页需要知道这条引用属于哪个会话。旧实现把应答放在设置面板里，只在设置页打开时才成立；本版由客户端半自己应答 `postMessage` 询问，挂起会话未绑定时的询问，会话切换后再推给已加载的 iframe。
- 移除 `document.documentElement.dataset.dshChips` 的写入：它没有读方，却每次渲染都改 `<html>` 属性，导致整篇文档样式失效、布局重算、所有 `ResizeObserver` 收到通知，最终报 `ResizeObserver loop completed with undelivered notifications.`（dev 下直接红屏）。
- 引用卡片的定位改为直写节点样式：走 `setState` 会重新渲染卡片，而"能改变测量几何的渲染"正是 measure→render→measure 的死循环。

## 0.7.3（2026-11-18）

### 运行期拦截新窗口点击

- 静态改写会把 `target="_blank"` 换成 `_self`，但仍有页面在运行期用脚本写 target、或链接在改写之后才插入。本版在捕获阶段拦下这类点击，强制在本 iframe 内导航，否则点一下就会新开窗口跳出侧栏。

## 0.7.2（2026-11-18）

### 引用客户端整体并入侧栏客户端

- `reference/client/**` 的 31 个文件迁到 `client/reference/client/**`：引用坞自此属于侧栏客户端的一部分，而不是并列的独立客户端；主入口的 import 改为相对路径。
- 同批落地的模块包括回复侧的 `dsh-browser-ref:` 链接渲染（不写系统 `href`，避免自定义 scheme 被 markdown 消毒或协议处理器接管）、草稿引用适配、有序提交、待投递队列，以及 production 装配（卡片、资产存储、可用性、协议、样式、HTTP 传输、回复链接桥、用户文本规则、多语言文案）。

## 0.7.1（2026-11-17）

- 仅版本号变更，源码无改动。

## 0.7.0（2026-11-17）

- 仅版本号变更，源码无改动（相对 0.6.5）。

## 0.6.5（2026-11-17）

- 仅版本号变更，源码无改动。

## 0.6.4（2026-11-16）

### 注册隔离与 require 注入

- 侧栏出现"浏览器入口和设置页同时消失"。原因是客户端 `apply` 里前一个注册抛错会掐断后续注册：引用坞挂载失败时，同一 `apply` 里的侧栏标签与设置页注册一起失效。改为每个注册各自隔离。
- 设置面板改为显式注入一个只认 `react` 的 `require`：dev 下客户端半是 vite 直接加载的原生 ESM，环境里没有 `require`，直接引用会在 `apply` 里抛 `TypeError`。

## 0.6.3（2026-11-16）

### 起始页脱离客户端半

- 起始页从 `client/startpage` 移到包根 `startpage`：它注册的是宿主侧的起始页偏好（布局版本、默认搜索引擎、搜索引擎列表、快捷方式 schema 与上限），不再依赖客户端打包。

## 0.6.2（2026-11-16）

### 侧栏设置面板

- 迁入后设置页里缺少本插件的具体设置分节（载体选择、就绪状态、桥接维护、静音模式、远程观看、引用开关）。新增 `client/settings`（`index` + 2846 行的 `panel`）：把旧插件的 ModuleLoader bundle 机械移植成普通导出函数，注册进设置页的 `settings.section`，渲染宿主 `/dsh-builtin-browser/settings` 的设置文档并回写补丁。
- 宿主那份设置文件仍是唯一事实来源，面板不可用时也能手改。

## 0.6.1（2026-11-16）

- 仅版本号变更，源码无改动。

## 0.6.0（2026-11-16）

### 迁入 monorepo 并引入载体抽象层

以 0.5.8 为基线迁入 `packages/web/dsh-builtin-browser`：0.5.8 的 46 个源文件全部保留，新增 79 个文件，共 125 个。

- 页面与呈现分离：页面（导航、历史、持久化）与呈现（iframe / Electron webview）各自独立，侧栏界面只依赖页面模型。
- 侧栏标签的页面、标题、控制器、持久化成为独立模块，标签切换与恢复不依赖具体载体。
- iframe 与 Electron webview 两种呈现并存，由宿主按可用的载体选择。

记录边界：本版新增的 79 个文件里，有一部分是把已有实现按新框架重写，而非全部为新增能力；侧栏与引用坞的既有外观在这一版之后才逐步恢复。0.6.0–0.7.41 的条目依据 `npm pack` 产物的内容级差异与当时的技术结论复原；0.7.42 是本次会话的一手记录。

## 0.5.8（2026-11-07）

### 五项已确认基线问题的修复与集成验收

- Chrome／Edge 安静模式不再覆盖有界面设置：由 `browser.headless` 单独决定窗口是否存在，安静模式继续只控制激活、展示与标签选择。
- 桥接卸载不再假成功：当 Electron 实际加载的入口仍含桥接片段时，返回 `INCOMPLETE` 与非零退出码；其它插件的补丁和原始备份仍逐字节保留。
- 远程观看在存在多个会话时提供简洁的会话选择，默认观看最近创建的会话，不再固定取会话列表第一项。
- 观看循环按代次隔离并中止在途请求：停止、切换会话、停止后重开与重复点击都只保留一条截图循环，旧帧不再被绘制。
- 临时浏览器配置清理改以整棵目录树内最近一次写入为判据：根目录时间很旧但嵌套文件仍在写入时保留配置；遍历不可证实也一律保留。
- 新增 8 项对应以上缺陷的行为回归测试；全套检查 789 项、788 通过、0 失败、1 跳过。
- 集成链路以单一总控按序跑通 10 个阶段：真实桥接安装 → 重装 → 其它插件补丁下的卸载（如实报未完成）→ 人工修复后干净卸载 → 安装并自动重启 → 重启后再次卸载 → 真实 Edge 安静模式窗口 → 真实 Electron 侧栏 17/17 → 真实渲染进程中的远程观看切换／停止／重开 → 活跃写入的临时配置清理；跨阶段一致性检查全部通过。

验收边界：以上结论只覆盖本次已验证的场景（隔离安装树、项目内置 Electron、本机 Edge／Chromium、受控会话与帧服务）。未覆盖真实 DSH 安装目录的一键维护、真实 LAN／隧道远程观看、全部浏览器与宿主版本组合，以及其它操作系统。

### 侧栏首次打开与标签绑定

- 选择 DSH 侧栏后，打开网址会显示目标会话、展开侧栏并初始化真实浏览器页面；连接丢失后继续重连侧栏。
- 安静模式保留系统前台窗口和鼠标位置，同时支持显式打开网址与切换侧栏标签。
- 桥接协议按逻辑页面绑定原生标签，支持同网址的多个独立页面，缓存页面再次导航时展开折叠的侧栏。
- 被动预览只读取已绑定页面，导航前的文档探测只使用已有 guest；销毁后的延迟初始化响应保留销毁状态。
- 侧栏文字和按键通过目标 guest 的原生输入接口发送，修复新增标签输入丢失及误投邻页；保持系统焦点和鼠标位置。
- 侧栏下载使用目标页面的浏览器会话，将数据分段写入临时文件并排他提交到用户指定位置，支持登录 Cookie、大小限制和失败清理。

### 桥接维护期间的独立进度提示

- 点击维护按钮立即显示准备状态，握手期间按钮显示忙碌状态。
- 独立进度窗跨桌面退出和重启显示当前阶段与总用时，完成后自动收起，失败或取消时保留结果。
- 进度窗跟随界面语言，保持后台显示，关闭后维护继续运行。

### 修复 Electron Node 模式安装桥接时的归档自锁

- 安装器统一使用原始文件接口完成目录探测、归档校验、解包与重命名，修复普通 Electron 文件探测缓存归档句柄后导致的 `EBUSY`。
- 桥接状态读取使用原始归档存在检查，读取状态后继续允许维护进程移动归档。
- 维护诊断合并重复的错误和安装输出，保留额外的恢复错误信息。
- 在 Electron 44.7 / Node 24.21 下完成官方完整归档的安装与还原验证，22,102 个文件解包后成功切换归档，恢复后的哈希一致。

### Windows 桌面端一键维护与环境检测

- 安装、修复、重装和卸载按钮由独立 Windows 维护进程协调正常退出、文件维护与自动重启，安装成功通过新进程的鉴权桥接连接确认。
- 正常退出使用原生菜单的无障碍调用；进行中的任务继续使用 DSH 原有的退出确认，取消退出会取消维护。阶段和结果跨宿主重启保存。
- 环境检查直接报告已找到的 Chrome / Edge、内置运行时与侧栏桥状态，自动模式显示选中的载体。
- 浏览器下拉菜单按内容设置宽度，选项保持单行；静态状态行保持普通背景。

### 桥接维护保留当前宿主会话（2026-11-06）

- 退出后维护取代此前的宿主内关闭、强制终止和 detached 交接重启方案。安装器在写入前检查目标桌面端已退出，并拒绝来自目标 GUI 祖先进程的调用。
- 插件启动时的自动安装路径已移除，`bridge.autoInstall` 默认关闭，旧配置中的开启值也保留当前运行会话。
- 安装器的文件维护接口保留最终结果和错误原因；上方显式维护流程负责桌面端的退出和重新启动。
- 手动维护按钮继续显示，诊断始终提供外部终端命令，包括已安装状态。
- Windows 进程枚举使用 UTF-8，并隐藏子进程窗口；归档读取和解包在成功与失败路径均释放文件句柄。
- 桥接状态核对部署模块的存在和内容，旧副本及缺失副本显示修复入口，安装目录按 DSH 身份核验。

### 设置入口完整性与坐标操作命名

- 自动浏览器模式恢复登录状态保留和窗口模式入口，这两项在自动选择 Chrome / Edge 时继续使用原有配置。
- 页面定位更名为坐标点击与拖拽，选项改为允许和禁止，保留 `auto` / `nonVisual` 配置值。
- 登录状态保留选项补充重启后生效提示。

### 恢复设置面板的桥接管理入口

- 就绪状态下方显示安装、修复或重新安装桥接按钮，已安装时在诊断中提供卸载入口。
- 点击后调用安装接口，在目标桌面端退出后校验并执行文件维护；操作期间锁定按钮，完成后刷新状态。
- 显示安装器返回的失败原因，并覆盖 HTTP 成功但安装失败的结果。

## 0.5.7（2026-11-05）

### 适配 DSH 0.2.2-alpha.3：插件路由改用宿主会话鉴权

新版本把插件 HTTP 路由收进了宿主的浏览器会话鉴权：没有有效会话的请求一律拒绝。本版把所有插件路由（预览帧、预览会话列表、桥状态、桥动作、就绪状态、就绪准备、设置）统一包进 `authenticatedRoute`，由宿主 `connection.authorizeIndex` 决定放行；拿不到该服务时返回 `503 browser-auth-unavailable`，而不是悄悄放行。原有的同源检查保留在 handler 里，作为第二道边界。

两个探针同步更新：`verify-runtime-status.mjs` 现在注册一个 `connection` 桩再发请求（它验的是我们的 handler，不是宿主的 cookie）；`install.mjs` 新增 `--preflight`，身份核验不再需要动归档。

### 侧栏首次导航与延迟初始化（#47）

- 导航前的文档探测只读取当前 handle 已附着的 guest，首次导航直接使用带 URL 的初始化预算。
- guest 在预算内尚未出现时返回 `panel-initializing`，保留连接、会话和原始错误；guest 稍后出现后可重试。旧 bridge 的 `produced no page` 回复也按此方式处理。
- 创建浏览器标签后记录对应的标签 ID，展开、选中和后续 guest 轮询均定位到该标签。等待期间复用同一标签。
- 显式 `panel-unusable` 继续触发载体切换。

验证包含真实 Electron、真实 webview 与最小侧栏服务的隔离对照：原版 0.5.6 复现 `bridge closed`，修复版在 guest 延迟 5.5 秒附着后完成导航，guest 延迟 22 秒时仍可在首次预算耗尽后重试恢复。完整自动检查 578 项，577 通过、1 项因环境跳过。

> 主题：**把工具面补齐**。读完 DSH 市场里 174 个 browser 类插件的代码后（`dsh-browser/04-`），缺的不是驱动能力，是**批量、观测、断言**这三类"用起来省"的工具。

### 九个新工具，全部建立在一个页面探针上

探针用 `execute` 注入页面（幂等、按版本覆盖），因此**三种载体行为一致**：自托管窗口、驱动中的 Chrome/Edge、桌面侧栏。没有改宿主、没有改桥协议——走 CDP 事件捕获要同时改三个载体和桥，而探针当天就能在所有载体上工作。

| 新工具 | 解决什么 |
| --- | --- |
| `dsh_browser_do` | 一次调用跑一串步骤（open/tap/field/type/key/scroll/sleep_ms/wait_text/wait_gone/wait_url/wait_idle/eval/check），失败即停并指出第几步；等待基于条件；`tap` 被 cookie 横幅盖住时先关掉它 |
| `dsh_browser_console` | 页面控制台最新若干行（按 level、可过滤、可清空） |
| `dsh_browser_network` | fetch/XHR/资源计时行：方法、状态、地址、耗时；`onlyFailures` |
| `dsh_browser_wait_for_response` | 等**本次调用之后**到达的响应——"提交到底有没有到服务器"，截图答不了 |
| `dsh_browser_assert` | 一次断言 selector/text/url/js，逐条给证据 |
| `dsh_browser_dialog` | alert/confirm/prompt 记录 + 自动应答（默认 dismiss），`confirm()` 不再冻住一次调用 |
| `dsh_browser_drag` | 视口内拖拽（pointer+mouse 合成事件） |
| `dsh_browser_doctor` | 自检：URL、在飞请求、静默时长、探针状态、本任务被限制掉哪些工具 |
| `dsh_browser_help` | 主题索引（locate/wait/batch/dialogs/network/verify/recovery/limits） |

命名踩到一次真实碰撞：断言工具最初叫 `dsh_browser_check`，与**表单勾选**的 `dsh_browser_check` 重名——宿主拒绝重复名，那条注册被静默跳过。改名 `dsh_browser_assert`，并把全部新名字补进 `restrict-policy` 的注册清单。

### 边界写清楚

- 探针看到的是**页面能看到的东西**：fetch/XHR 有状态码，资源计时行没有（记 0）；浏览器自己的弹窗（`beforeunload`、HTTP 认证、权限提示）不在覆盖范围
- `drag` 是页面内合成手势，只认 `isTrusted` 的 canvas 页面仍用 `click_sequence` 的坐标点击
- `do` 的 `eval` 步骤仍然过 `execute` 的设置门控（模型打不开）

### 测试

`tests/page-probe.test.mjs`（10 条，真跑探针）：二次安装保留缓冲、fetch 状态与拒绝透传、弹窗按策略应答、settle/clear、find 命中与未命中、overlayAt 的"挡路者 + 关闭键"、无探针时返回错误、拖拽事件顺序。全量 510 → 520，`tsc` 干净。

### 桥：从"给你一条命令"改成"面板里一个按钮"

本节记录当时的实现。当前维护策略见上方 2026-11-06 的宿主会话保护修复，原有 `--restart --yes` 宿主内重启流程已被替代。

原来面板只把修复命令印出来，让用户自己去终端跑。这一步会**关闭并重启桌面端**，手工跑半个（cwd 不对、node 不对、路径带空格引号掉了）就会把外壳留在更难诊断的状态。

- 新端点 `POST /dsh-builtin-browser/bridge-action`（`{action:"install"|"uninstall"}`），**按写操作准入**（`sameOrigin(request, true)`）：它会停掉外壳，不该和读取同一把尺子
- 新模块 `bridge-install.ts`：只负责拼 `install.mjs <root> [--revert] --restart --yes` 并回收退出码，所有打补丁/备份/身份校验仍然在安装器里，和人工跑的是**同一个文件**
- 就绪区按钮：`安装 / 修复桥`、`卸载桥`（已安装时出现），处理中提示"桌面端会自动关闭再打开"，完成后重读状态
- 失败不吞：退出码与输出尾部一起回给面板，并附上可复现的完整命令行

真机验证（未触发安装，避免关掉桌面端）：无浏览器头 POST → **403**；非法 action → **400** `action must be "install" or "uninstall"`；坏 JSON → **400** 带解析原因。测试 `tests/bridge-install.test.mjs` **6/6**：两种 argv、成功/失败/起不来的映射、超长输出只留尾部。

### 交付：下载之后交给 MCP 工具（设置里由人决定）

下载先落本地，再由用户在设置里指定的 MCP 工具接手（飞书 `lark_drive_upload`、百度网盘自己的上传工具）。**留空 = 与之前逐字相同**，行为零漂移。

- 设置文档新增 `delivery`：`tool`（工具名，空=只存本地）、`args`（`{path}`/`{name}`/`{size}` 模板）、`onFail`（`keep-local` / `stop`）、`sites`（按 host 覆盖）
- 面板新增「交付」一节：工具名、参数模板、失败策略、站点覆盖，中英文案随语言切换
- 失败语义写死：远程失败时**本地路径与远程错误同时报**；`stop` 则整体报错并写明"已存到哪"；工具名写错不会静默降级
- 工具名走 `/^[A-Za-z0-9_.-]+$/` 校验，`args`/`sites` 只收字符串映射——手改配置写坏不会把整份文档顶掉

测试 `tests/delivery.test.mjs`（5 条）：留空零漂移、填了就交且两边都报、远程失败保留本地并说明、`stop` 报错带本地路径、站点覆盖优先于默认。全量 **520 → 525**。

### 再补四个工具 + 一个 skill 层

| 新工具 | 说明 |
| --- | --- |
| `dsh_browser_upload` | 把**工作区内**的本地文件塞进 `input[type=file]`：Node 侧读字节 → base64 → 页面里重建 `File` + `DataTransfer` → 触发 input/change。20 MB 上限，超限直接拒（不截断）；工作区外的路径一律拒绝 |
| `dsh_browser_hover` | 悬停让菜单/tooltip 出现（JS 驱动的菜单会开；纯 CSS `:hover` 需要真实指针） |
| `dsh_browser_find` | 页内查找（Ctrl+F 等价），返回片段与视口坐标 |
| `dsh_browser_state` | 一次调用回答"现在屏幕上是什么"：URL/标题/加载态/在飞请求/静默时长/输入框·按钮·链接数量/滚动/选区/前 400 字 |

**skill 层**：`skills/dsh-builtin-browser/SKILL.md` + `references/{locate,batch,verify,recover}.md`——对标 BrowserSkill 那类"只带文档也值钱"的形态，把"什么时候用哪个工具、失败怎么退"写进按需加载的 skill，而不是只放在给人看的 docs 里。`package.json` 的 `files` 已带上 `skills`。

`pdf` **没有做**：它需要 `Page.printToPDF` → 经过 provider 和三种载体，还要接上保存路径准入；工具层绕不过去。留作下一批的第一件。

## 0.5.6（2026-11-03）

> 主题:**"装好即可用"变得可见、可修**。0.5.3 把 Electron 运行时下载从安装里搬到了首次需要时,这是对的(否则默认 pnpm 的 profile 直接装不上);代价是**新装后的头一分钟里,第一个浏览器调用可能撞上仍在进行的下载而失败,而这件事在界面上没有任何痕迹**——只有一行日志。这个版本把"现在能不能用"变成一个可读的状态,并给了唯一的那个修复按钮。

### 设置页顶部新增「就绪状态」

- 一条结论 + 三行事实:**当前载体**(channel 解析成什么)、**内置浏览器运行时**(`present` / `preparing` / `idle` / `skipped` / `failed`,附原因)、**桌面侧栏 bridge**(`installed` / `missing` / `stale` / `absent`,并且**已安装还要分在不在跑**)。
- 判定按**载体**给,不按插件给:`bundled` 看运行时,`sidebar` 看 bridge,`auto` 二者其一即可。把"插件就绪"当成一个统一状态,正是面板会显示绿色而浏览器打不开的原因。
- 只有 `failed` / `skipped` 才把编排模块自己的那句话显示出来(它带原因),其余状态只给标签 —— 状态标签已经说完了,再复制一遍是噪音。
- 轮询**只在 `preparing` 时发生**:那是唯一会自己变化的状态;其他状态下每两秒发一次请求是白烧。

### 「已安装」不等于「在运行」

这是同一个绿色的另一半,而且是最常被踩的那一半:**桌面端没开**。

`bridge-status` 读的是**安装树**(shell 的 main 里有没有我们的 marker、`app.asar` 有没有让位),它在重启之后依然成立,却完全不知道进程;真正说明"现在有人应答"的是 shell 运行时发布的**端点文件**(port / token / pid / 刷新时间戳)。两者都看,才叫就绪:

- 刷新戳超过 60 s(与 `bridge-connection` 的 `ENDPOINT_STALE_AFTER_MS` 同一个常量,不复制第二份)⇒ 那是墓碑,不是慢 shell;
- `pid` 用 signal 0 探活(什么也不发,`EPERM` 也算活着);
- **没有时间戳不算过期**:老桥从不写它,那种 shell 该按 pid 判,而不是被判死。

于是面板那一行有三种说法:`已安装(桌面端正在运行)` / `已安装,但桌面端没在运行` / `未安装`。第二种下面跟一句说清是哪个 pid 不在了,**不给修复命令** —— 没有东西需要修,需要的是把桌面端打开。

真机复核时抓到的缺陷:初版报告**只按安装树判定**,因此在桌面端已经关掉的情况下仍会说 `ready` —— 那条路径是代码事实,不是推断。现在 `installed + 未运行 ⇒ blocked` 由测试守着。

### 两个新端点,读与写分开

- `GET /dsh-builtin-browser/runtime-status`:与设置文档同级(读开放给普通客户端),返回整份报告。**每个响应都是完整替换**,所以一次迟到的轮询不会在屏幕上留下过期状态。
- `POST /dsh-builtin-browser/runtime-provision`:**按写操作准入**(`sameOrigin(request, true)`)。它启动的是约 100 MB 的网络下载,不该和一次读取同一把尺子。
- POST **立即返回** `preparing`,不等待下载:等待会在慢网络下先让浏览器超时,而面板本来就能轮询。

### 「准备内置浏览器」按钮真的能重试

编排的尝试是每进程记忆化的(`attempt ??=`)。只加重试按钮等于给用户一个摆设:**失败一次之后,按钮的答案永远是那次失败**。`provisionElectronInBackground` 新增 `force`,只作废**已结算**的尝试;**在飞的那次永远被加入**(往同目录放两个下载是唯一必须拒绝的结果)。这条有测试,含"在飞时 force 不重启"。

### 设置页的文案跟随运行时切换语言

`translate` 是模块级绑定,`apply()` 在每次 locale 快照时重新绑定它 —— 但 React 不知道这件事,已经渲染的标签会一直停在旧语言。`666cbff` 修的是浮标(原生 DOM,自己改写文本),这一版补上 React 侧:locale 订阅同时**递增版本号并通知订阅者**,设置分区与就绪区因此重新渲染。两种受众一次通知。

### 顺手修掉的用户可见乱码

- `package.json` 的 `description`(npm 页与市场列表上就是这一行)里,破折号曾经过一次有损 GBK 往返,变成 `閳?`;现在恢复为 `—`。
- 桌面桥里 37 处 `鈥?` 同类乱码(其中一处是**运行时会打印给人看的消息**,其余是注释)。

两处都是同一个成因:`—`(E2 80 94)被按 GBK 解码成"一个汉字 + `?`",而那个 `?` 吃掉了后面的空格 —— 所以修复是 `— `(破折号 + 空格),不是 `—`。

### 测试

全量从 **469 → 510**(509 过 / 1 跳过 / 0 失败,62.9 s,`tsc` 干净),新增 41 条落在五个文件:

- `runtime-status.test.mjs`(13,新):就绪报告按载体逐条 —— bundled 看运行时、sidebar 看 bridge、auto 二者其一、显式 Chrome/Edge 一律 `unknown`;`installed + 未运行 ⇒ blocked`;「已安装但端点过期/pid 已死」两种墓碑;以及 `present` 时那句说明必须与状态一致。
- `bridge-endpoint.test.mjs`(8,新):缺文件 / 目录冒充文件 / 坏 JSON / 新鲜戳 + 活 pid / 超 60 s 墓碑 / 窗口内慢刷新 / 活戳死 pid / 无戳老桥按 pid 判。
- `runtime-route.test.mjs`(8,新):读开放给普通客户端、跨站读 403、**无浏览器头的 POST 403 且不启动任何东西**、面板式 POST 200 拿到 `preparing`、失败是 200 带原因、`provision` 抛错仍给报告、两条路由互相拒绝错误动词。
- `electron-provision.test.mjs`(+4):`idle` 初值、下载中可见 `preparing`、结算后可重试而**在飞时不可重启**、失败信息同时指向面板与命令行。
- `client-panel.test.mjs`(+8):真跑 React 分区 —— 三行事实与徽标、`failed` 时才出现的「准备内置浏览器」、下载中不提供第二个、点按钮确实 POST 到 `runtime-provision`、**老宿主 404 时整段不渲染**(版本错配不该报成用户的错)、语言切换重绘已挂载标签、「已安装未运行」与「已安装运行中」两种说法。

两条是**防漂移**的:面板本地化的状态词表必须与宿主导出的联合类型一致;每个状态/载体/两种 bridge 说法在 zh 与 en 两张表里都要有标签 —— 模板字符串拼出来的键,`client-locale` 那条按 `t("…")` 扫描的用例看不见。

## 0.5.5（2026-11-03）

> 与 `0.5.4` **内容相同**。当时 `0.5.4` 这个版本号发布返回"正在处理"却迟迟不出现,随后报 `E409 Cannot publish over previously staged version "0.5.4"`,而 `npm stage list` 为空、`npm unpublish --force` 也清不掉,于是换了号。
>
> **更正(0.5.6 复核)**:`0.5.4` **最终在 registry 上成立了**(`2026-11-03T14:43:09Z`,tarball 可下载,解开后 `version=0.5.4`),只是本仓库没有为它建 GitHub release。E409 当场报错并不等于版本号被永久占住 —— 下一次先查 `registry.npmjs.org/<pkg>/<version>` 与 tarball `HEAD`,再决定换不换号。

### 预览是只读动作,不该改动读者的布局

报告:点上浮动观看按钮之后,该会话的侧栏浏览器面板自己弹出来、会话被切过去;没装 bridge(走自托管窗口)时不出现。

链路是真实的:**取帧走 `sendCommand` → 载体的取页 → 桥的 `ensureSidebar`**,而这个 op 的职责就是"让这一页出现"——对工具调用是刻意设计,对预览是副作用。旧版桥更直接:它像人一样按侧栏快捷键、点卡片、往地址栏打字。

改法不是给预览加一个"别动"的提示,而是**根本不让它走到那一步**:

- `sendCommand` 增加 `CommandOptions.present`;`capturePassive` 明确以 `{ present: false }` 调用。默认行为不变——工具调用照旧把页面带到人眼前(有测试钉住这条区别)。
- host 的非呈现分支**只调 `list`**,不调 `ensureSidebar`。`list` 在任何桥版本上都是纯读,所以即使装的是 issue #37 之前的旧桥,预览也推不动侧栏。这一点很关键:报告者的症状正是"装上 bridge 才出现"。
- 取不到页时抛 `BrowserPanelNotDisplayedError`,路由已有逻辑把它变成面板的 `paused`;**没有重试循环**,预览不会为了取一帧而反复催显示。

### 浮标几何、关闭入口与层级

- 面板从 `bottom: 40px` 改为 `bottom: calc(100% + 8px)`:按钮占距底 16–46px,原来 40px 的面板底边正好压住它 6px,而不透明的背景把唯一的出口盖掉了。用 `100%`(按钮自身高度)而不是第二个魔法数字,字号或内边距变了也不会重现。
- 关闭键从"16px 字形、70% 不透明度、无边框"改成有边框、有底、悬停变色的控件——原来它与标题同色,用户点开后找不到关闭入口,只能刷新。
- 层级从 `z-index: 2147483000`(压在页面一切之上,包括宿主自己的对话框)降到 `1000`:浮动辅助层是客人,不是主人。

### `img.hidden` 无效

`.dsh-bw-watch-img { display: block }` 是作者样式,而 `hidden` 属性靠 UA 样式表的 `[hidden]{display:none}` 生效——作者样式恒胜,与特异性无关。所以脚本里的 `img.hidden = true` 什么也没隐藏,空态图片仍占布局。补 `.dsh-bw-watch-img[hidden] { display: none; }`。

测试 +7(4 条预览只读:标记为非呈现、工具调用仍呈现、只发 `list` 不发 `ensureSidebar`、无页时抛显示状态;**3 条 CSS**:面板在按钮之上、关闭键可见且层级受控、`[hidden]` 规则存在),`tsc` 干净。

### 远程观看改为设置里的一个开关,立即生效

报告的补充意见很实在:**手机上没有快捷键**,不能指望用户按 Ctrl+R 刷新页面来让入口出现。

- 设置页新增「远程观看」分组与开关(`remoteView.enabled`),写入走既有的设置文档;
- 客户端在写入涉及 `remoteView` 后**立刻重估入口**:开则挂载并问一次桥状态,关则卸载并停止正在拉取的画面 —— 不需要刷新、不需要重启;
- 与"默认安静"不冲突:关闭时仍然不挂载入口、不发任何请求。

### 顺带:CI 抓到的超时定时器缺陷(0.5.3 引入)

`electron-provision` 的 `Promise.race` 超时定时器被 `unref()` 了——意思是"不要为了一个下载挂住进程"。方向错了:当事件循环上没有别的句柄时,这个定时器**永远不会触发**,于是"永不返回的下载"既不超时也不返回,等待它的调用方永远等下去(实测:node 直接以 `Detected unsettled top-level await` 退出,exit 13)。

CI 在 0.5.3 tag 上抓到了它(`Promise resolution is still pending but the event loop has already resolved`,并连带取消了其后 3 条用例)。修法:定时器保持被引用,并在 `Promise.race` 结束后 `clearTimeout`,这样成功时也不会留下 180 秒的句柄。新增一条**子进程**回归用例:单一下载 + 没有其他句柄,断言进程在预算内退出且返回 `failed`——这正是本地进程内测试跑不出来、CI 才暴露的形态。

**注意**:预览这一条不依赖桥重装;但桥本身若仍是 issue #37 之前的版本,`bridge-status` 会报 `stale`,重装仍建议(它还有别的修复)。

## 0.5.3（2026-11-03）

> 这是一个**修复安装**的版本。0.5.2 在市场里装不上(见下),而绕法不该是用户要做的事——`0.5.3` 把下载从安装里彻底移除了,装完即用,不需要任何环境变量、不需要批准构建脚本、不需要重试。

### 安装不再依赖网络:去掉 `postinstall`(issue #41 / #42)

插件市场的一次真实安装失败暴露了两个缺陷,根源是同一个:**下载被放在了安装里**。

```
[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: dsh-builtin-browser@0.5.2
# 放行构建脚本之后:
postinstall: Preparing Electron 44.10.1 … TypeError: fetch failed
postinstall: Electron installation failed (exit 1) … [ELIFECYCLE] Command failed with exit code 1
```

- 默认 pnpm 11(`strict-dep-builds`)会拦下安装期脚本,**插件因此装不上**——而需要 Electron 的只是四种载体之一,桌面侧栏根本不需要。
- 放行后,下载失败会把**整个安装**判死:一个网络抖动被报成"插件是坏的"。

改动:

- **`package.json` 去掉 `postinstall`**;`bin.dsh-browser-install-electron` 保留,随时可手工补。经本机 pnpm 11.7.0 实测:打包后 `pnpm add <tarball>` 退出 0,不再出现 `ERR_PNPM_IGNORED_BUILDS`(electron 44 的 package.json 自身已无 scripts,所以拦截名单里只有我们那一条)。
- 新增 `electron-provision.ts`:**首次需要时才准备运行时**,且**永不失败安装、永不写死在请求路径上**——失败只返回状态并记一行日志,附上"侧栏 / Chrome / Edge 仍然可用"和重试命令。
- 触发条件只对 `bundled` 与 `auto` 两种通道(显式选了 chrome/edge 就不必下载);每进程最多一次,两个并发调用共享同一次尝试;有 180s 上限,超时即放弃(它可能正与一次工具调用并行)。
- 解析失败的错误文案改指 `npx --no dsh-browser-install-electron`,并说明运行时现在由插件自动准备。

测试 +10(`tests/electron-provision.test.mjs`):包内**没有**任何安装期生命周期脚本、bin 与依赖仍在、已存在运行时不下载、`ELECTRON_SKIP_BINARY_DOWNLOAD` 生效、下载失败/抛错/超时都只返回状态(含 `fetch failed` 这条真实形态)、并发共享一次尝试。

### 安装器先验身份,再动手

issue #40 的复核把这条排在第一位,因为后果最重:**形状不是身份**。旧判据是"有 `resources/app/lib/main.js` 或 `resources/app.asar`"——而这是每个 Electron 应用都有的形状。实测:一份自建样例(其 `package.json` 明写 `unrelated-meeting-app`)被认成 DSH Desktop,拿到一条指向它的安装命令;执行后它的入口文件被改、bridge 被复制进来。另一份样例在 archive 校验失败**之前**就被删掉了 `resources/app`。

- 身份规则收敛成一份数据 `desktop-bridge/desktop-identity.json`(接受的包名 + 主入口),**安装器与 `bridge-status` 同读这一份**;测试断言两边没有第二份硬编码的名字表,且 `FALLBACK_RULE` 与 JSON 逐字段相等。
- 判据换成应用**自己的 `package.json`**:`name` 必须是 `@deepseek-ai/dsh-desktop`(`dsh-desktop`),且声明的 `lib/main.js` 必须存在。泛型 Electron 布局不再算证据。
- **archive 存在时只读 archive**。Electron 优先加载 `app.asar`,桌面更新又会把旧解包目录留在原地,所以身份与主入口都从 archive 的 package.json / header 里读;旁边的目录不参与判断。
- **顺序**:身份校验放在任何停止、删除、解包、重命名、备份、写入之前——包括 `--restart` 关程序之前。拒绝时的输出明说"未停止、未删除、未解包、未写入"。
- **校验先于删除**:packed 布局先用只读方式验证 archive(header 可解析、主入口存在、每个 `unpacked` 条目存在且大小与 header 一致、内容偏移在文件内),通过后才允许 `rmSync(resources/app)`。archive 不可用时不删任何东西。
- `readBridgeStatus` 对非 DSH 目标返回 `present: false` 且**不再附带安装命令**;`findDesktopInstall` 也按同一规则发现(bridge 诊断请求与"让它跑安装器"不再指向一个没验过身份的应用)。

测试:+11 条(`tests/desktop-identity.test.mjs`),含"另一款 Electron 应用被拒且安装器**字节零改动**""身份检查位置早于 `stopShell`/`rmSync`/写入""packed 布局下 foreign 包名被拒、archive 与目录都未被触碰""不可用 archive 不解包目录"。原先把形状当证据的两条测试(`found by shape` / `default install is found by shape`)按新规则改写,并新增"目录名对但清单是别人"的负例。

### 观看入口按需挂载

- `remoteView` 关闭时**不挂载入口、不发 `bridge-status` 请求**。原来入口在每次 `apply()` 都无条件 `appendChild`,并在启动时立刻请求桥状态:一个没人打开的功能因此常驻一个按钮、常驻一次诊断调用。
- 探针(`/browser-view/sessions`)回答 `enabled: false` 或不可用时,`unmount()`;开启时才挂载,挂载后才问桥状态。
- 面板静态标签(标题、只读说明、停止、入口文案)改在挂载时**重新取一次**文案。

### 翻译时序

- `apply()` 里把字典注册与 `ctx.locale.bind` 提到 `installWatchPanel` **之前**;面板再在挂载时 `relabel()`。此前标签在 `apply()` 里只写一次、且写在 `locale.register` 之前,发布的包里标题一直是字面量 `watch.title`。测试用"懒解析"的 locale 桩断言标题是译文而非 key。

### 配色

- 面板改用 `--dsw-alias-bg-layer-2`。原用的 `--dsw-alias-bg-elevated` 在 rc.5 主题里**0 次出现**(`bg-layer-2` 5 次),所以看到的永远是写死的深色 fallback,浅色主题下就是一张黑卡。

测试 432 → 443(新增 11 条身份守卫 + 4 条入口/翻译/令牌),`tsc` 干净。

**未做**:复核第 5、6 条里"桥诊断只在真的用侧栏时才提示"与"由用户主动唤起观看面板"是产品决定,本轮不改;按当前原则(默认安静、按需展示)入口已经不常驻,再进一步需要先定交互。

## 0.5.2（2026-11-01）

### 侧栏页面不再需要人先把侧栏打开、或先切到那个会话

`browser.channel = "sidebar"` 在桌面上曾有两种稳定复现的失败，两种都以"用户去点一下"收场。现在都不需要了。

**根因一：外壳只渲染「展开状态下、激活标签」的 body。** 折叠（或从未打开）的列仍保留 tab strip，所以读侧一直报 `panel: true`，而承载页面的 `<webview>` 从未被创建：`guestId` 恒为 `null`，等满 20 秒后报"面板不可用"，再把载体换成自带窗口——用户看到的是"浏览器开在了另一个窗口里"。

- 客户端 `openPanel` 放置标签后新增"让页面出现"这一步：`isExpanded()` 为 false 时 `toggleExpanded()`，再 `focus()` 把刚放的标签设为激活。两者都是外壳自己的布局命令，不派发按键、不点元素。
- 旧外壳缺 `isExpanded`/`focus` 时退化为"只放置"，不抛错。

**根因二：判"该不该动列"不能用 DOM。** "本会话在前台、右侧栏从未打开"和"别的会话在前台"都没有面板 DOM，动作却相反：前者要展开，后者绝不能碰。改判据为外壳自己的 `screen()`（当前显示的会话 id）——这也修掉了一个真实现象：**刚启动的外壳右侧栏根本没被打开过**，旧判据把这种前台状态当成"不在前台"，于是刚重启的机器上修复不可达。

**根因三：不在前台的会话。** 标签能放进它的 surface store，却永远长不出 webview。客户端现在调外壳自己的 `uiWorkspace.openSession(sessionId)` 请求显示该会话（与会话列表的跳转同一条路），并在裁决里回报 `switched`。

- host 侧把"未显示"当作**可重试的显示状态**：400 ms × 4 次（≈1.6 s），因为 React 在下一趟渲染里就把它变成可用；耗尽后才报错，文案是"外壳已被请求显示该会话、面板仍未渲染"。
- 重试判据同时认**旧 bridge 的措辞**（`can only attach`，无 code）。本机实测：`resources\app\lib\plugin-browser-bridge.js` 曾是 issue #37 之前的版本（42,256 B，全文没有 `panel-not-displayed`），只按 code 归类会让"没重装过 bridge"的机器吃满失败。重装 bridge 后两者一致，但**不重装也能工作**。
- `uiWorkspace` 与 `sidebarRight` 用两个独立 `inject`：老组合缺 workspace 服务时，面板本身不受影响。
- 不可能渲染的情况（iframe 外壳 / `produced no page`）行为不变：仍然降级，不被重试掩盖。

**实测（桌面 rc.5，两次重启各验一发）**：① 全新窗口首开 `weibo.com` → 侧栏出现 webview（`frame: webview`，无独立 electron 窗口）；② 切到另一个会话后开 `example.com` → 侧栏出现新 webview，shell 窗口标题回到该会话，工具调用不报错。

### 新增 `dsh_browser_click_sequence`：批量坐标点击

- `provider.clickSequence()`：只 `present()` 一次；每点走 `mouseMoved`/`mousePressed`/`mouseReleased`；间隔默认 40 ms（低于此值页面会把两次按下读成双击或直接丢弃）；首点失败即停并返回 `failedAt`。
- 为什么要它：canvas 页面只认 `isTrusted` 的真实输入，页面里的 `MouseEvent`/`PointerEvent`/`element.click()` 全部无效；原来每格两次工具调用，一盘 86 次。
- **实测**：sudoku.com 一盘（38 给定 / 43 空，求解器唯一解校验）用 2 点探针 + 84 点一次批量完成，全部命中并通关（连胜计数 `0`→`1`，弹出通关页）。

测试 417 → 427（新增 10 条，覆盖展开/聚焦、已展开不折叠、后台会话请求显示、缺 workspace 服务、宿主重试到成功、旧 bridge 无 code 拒绝），`tsc` 干净。

## 0.4.16（本地发布候选，2026-10-31）

本版本正在准备,尚未发布到 npm。建议现有用户在发布后升级;更新步骤与备份范围见[用户指南](docs/user-guide.md#升级到-0416)。

- **减少任务串扰**:系统 Chrome/Edge 并发选页按连接排队;桌面 rc.5 侧栏按会话与精确 tab 身份列页和关闭。
- **保护文件与权限选择**:下载/截图不覆盖既有临时文件或最终文件;bridge 收紧输入和认证边界;设置损坏或无法读取时关闭敏感能力。
- **恢复更可靠**:修复载体切换与旧连接晚到结果、临时 profile 清理和历史保留规则;bridge 回滚保留升级后的应用归档。
- **补齐安装体验**:新增本插件的 `postinstall` 与本地命令 `dsh-browser-install-electron`,明确解析已安装 electron 包的 `install.js` 准备二进制,避免 Electron 44 懒下载导致安装成功却没有可启动内核。宿主需允许构建脚本;DSH rc.5 的 pnpm 11.7 `strict-dep-builds` 首次可能需要原生插件管理器批准,不自动修改 `allowBuilds`。遵守 `ELECTRON_SKIP_BINARY_DOWNLOAD`;下载失败保留错误并返回非零退出码。
- **启动诊断**:自托管启动日志记录可执行文件路径、选择来源及实际 Electron/Chromium/Node 版本;选中低于安全阈值的 44.x 时明确告警,保留显式覆盖的优先级。
- **关闭连接**:接住 readline 转发的 socket 错误,避免父连接重置误报为全局未捕获异常;仍记录实际传输故障并按原路径退出。
- **更新依赖**:Electron 声明 `^44.10.0`,锁文件解析到 `44.10.0`,限定在 `44.x`;安全最低阈值为 `44.9.1`。undici override 为 `7.30.1`,CI 使用冻结锁文件。

插件、DSH 外壳、外壳内 bridge 与 `ELECTRON_PATH` 覆盖分别管理。此版本不会自动替换已安装的外壳或 bridge,也未实现内置 Electron 的服务器无显示启动或远程预览。

### 发布准备验证（2026-10-31）

- 已使用独立用户数据目录中的真实 Electron `44.10.0` 通过自托管烟测:双任务页面隔离、DOM/无障碍树、输入与点击、JPEG 截图、测试 cookie、带登录态下载及拒绝覆盖、标签操作。
- 最终源码在冻结锁文件的独立依赖环境中通过构建和完整回归:381 项中 380 通过、1 项 Windows 文件符号链接权限跳过、0 失败;88 项依赖审计各级已知漏洞均为 0。安装准备、运行时版本诊断及真实 TCP FIN/RST 回归包含在内。
- 这些记录验证自托管链路与测试覆盖的边界,不代表桌面外壳已升级或侧栏端到端通过。生成本地安装包仍不表示已经公开发布。

### 桌面 rc.5 适配（2026-10-31）

- 根据已安装 rc.5 的真实 DOM 修复侧栏适配：正确处理 SessionView/SidebarPanel 的嵌套会话标记、手工创建且没有 React fiber 的 webview,收集同会话各 pane 并去重。
- 以最近 DOM 会话归属和一致的 tab 属性验证身份,优先调用 closeIn 并检查移除结果;缺少归属、身份冲突、跨会话、关闭失败均明确拒绝,现代 DOM 不再回退到过期 React 身份。
- 适配阶段新增真实结构对应的客户端回归测试;当时 365 项全量测试中 364 通过、1 项 Windows 文件符号链接权限跳过。另以已安装 rc.5 的真实宿主 peer 验证 34 个工具注册和两个假 provider 调用;这不是侧栏端到端验证。
- 此项源码适配没有替换已安装桌面外壳、部署 bridge 或更新用户级 ELECTRON_PATH。

### 审核缺陷修复（2026-10-30）

- 系统浏览器的选页、attach、登记按连接串行执行,阻止不同任务同时认领同一空白页面;attach 失败后允许后续任务重试。
- 下载和截图通过独占随机临时文件与禁止覆盖的提交保存,不再触碰既有 `.part`,并拒绝覆盖网络等待期间由其他写入者创建的最终文件。
- 桌面桥拒绝非对象 JSON,限制认证前缓冲和等待时间;侧栏呈现使用真实 guest 数字 id。
- 侧栏页列表和关闭按请求会话校验面板归属,按精确 tab 身份关闭并确认结果;未知宿主结构或旧客户端缺少能力时明确拒绝。
- bridge 回滚发现当前 app.asar 时保留当前应用与旧备份,不再删除可能由升级安装的新归档。
- 从 Chrome/Edge 切回内置或 auto 回退时安装新的自托管载体;取消旧发现任务,阻止旧连接的晚到结果或通知覆盖新选择;卸载正确释放当前载体。
- 系统浏览器临时 profile 在进程退出后再清理,避免与退出时的写盘冲突。
- 设置文件访问异常、非法顶层 JSON 关闭能力门控,仅文件不存在使用首次运行默认值。
- 历史记录收紧限制后立即限制查询,清理不再沿用旧阈值;过期清理独立于数量批处理,保留正常导航的批处理开销。
- 安装辅助脚本正确解析选项值,所有必要检查先于 pin/peer/备份写入。
- Electron 审核时将安全最低阈值提高到 44.9.1,发布准备阶段进一步将依赖声明收紧为 `^44.10.0`,锁文件解析到 44.10.0;undici override 更新为 7.30.1。CI 改用冻结的 pnpm 锁文件。
- 明确 cookies.persist/headless 目前仅控制本机 Chrome/Edge,本轮未添加远程预览或扩展 bundled 无头功能。

---

# 第五十三轮(2026-10-30,安静模式:Agent 操作不再还原窗口、不抢焦点)

用户报告(issue #35):把浏览器窗口最小化后,agent 下一次截图或点击会把它重新弹出来并抢走键盘焦点 —— 正在别处打字的内容就丢了。要求不是改默认行为,而是**新增一个配置项「安静模式」**,由用户决定要不要"agent 在后台干活"。

## 根因

不是某一条路径忘了判断,而是两个既有设计假设:

- **截图必须看得见**:自托管截图先 `show()` / `restore()` / `focus()` 再 `capturePage()`,因为 `capturePage` 对隐藏/最小化视图返回空图。CDP `Page.captureScreenshot` 本来就不需要显示表面,但它被放在 `capturePage` 失败后的兜底里,还带一轮 detach/restore 兄弟视图的重活;
- **输入必须有表面**:Chromium 对没有显示表面的视图静默丢弃 `Input.*`,于是 `presentView()` 在每次点击/输入前把窗口 `show()` + `moveTop()`。这条屏障本身是对的,错的是它默认"呈现 = 接管屏幕"。

## 改法

新增 `ui.quiet`(默认 `false`),沿用既有设置文档与设置面板;不开启时行为与改动前完全一致(0.5.2 的默认路径不变)。打开后由 provider 把决定随每次 `showView` / `presentView` / `capture` 传给载体,`host-main` 按它分叉:

| 路径 | `ui.quiet: false`(默认) | `ui.quiet: true` |
| --- | --- | --- |
| 截图 | `show()` / `restore()` / `focus()` → `capturePage` | 不碰窗口;`capturePage` 拿到空图时走 CDP 兜底 |
| `showView` | `show()` + `moveTop()` | 导航/切标签:只换窗口内可见标签;输入屏障:最小化则 `restore()`、不可见则 `showInactive()`,不 `moveTop()` |
| 工具栏/用户操作 | 不变 | 不变(本来就发生在该窗口内) |

三个关键决定:

1. **默认关闭**。共享同一个窗口是这个插件的立身之本,quiet 必须是用户显式选择;设置面板新增「安静模式」开关与说明。
2. **输入仍然呈现,只是不抢焦点**。`showInactive()` 让窗口可见但不成为 key window,这是在不破坏 Chromium 输入前提下的最小让步 —— 文档里写明了"点击/输入仍可能让窗口出现"。
3. **截图与导航彻底不动窗口**。用户抱怨最直接的是截图(纯观察却把窗口弹出来);导航同理,没有任何理由为此把最小化的窗口拉回来。两者都只做窗口内的标签切换,截图在 `capturePage` 空图后直接走 CDP 兜底,不再 restore。真正的输入屏障是唯一例外 —— 没有显示表面就没有输入。

## 改动文件

- `settings-store.ts`:`ui.quiet` 字段、默认值、解析(类型不对按默认关,不会因为一个手滑的 `"true"` 打开);
- `provider.ts`:`isQuiet()` 实时读设置,`showView` / `presentView` / `capture` 携带 `quiet`;截图在 quiet 下不再调用 `showActive`;
- `remote-host.ts`:RPC 透传(只在 true 时携带,旧子进程不受影响);
- `host-main.ts`:抽出 `revealViewInWindow`(只换窗口内可见标签),`showViewInWindow(…, quiet, needSurface)` 按"是否需要表面"分叉,`capture` 跳过还原/聚焦;
- `client.js`:设置页新增「安静模式」开关(中英文案);
- `docs/limitations.md`:quiet 的边界(只作用自托管载体、输入仍需要可见表面);
- `tests/quiet-mode.test.mjs`(新增)+ `tests/settings-store.test.mjs`:4 条断言开关贯通,2 条断言默认值与手滑值。

## 验证

rebase 到 0.5.2(5442a00)后 `tsc` 干净(完整 peer 依赖,0 error);全量 **419** 条,通过 **414**。5 条失败都是既有问题,与改动无关:4 条本机沙箱/权限检查(未修改的 HEAD 同样失败),1 条 `electron-install` 在 macOS 上把 `/var` 与 `/private/var` 当成不同路径(upstream/master 上同样失败)。

**未验证**:真实 Electron 窗口上的最小化/焦点行为没有自动化覆盖。`host-main` 只能跑在 Electron 子进程里,现有测试套件从不启动它;`showInactive` 的行为(可见但不成为 key window)与 macOS/Windows 的窗口管理器相关,建议合入前在真机上各点一次。这一点会写进 PR。

---

# 第五十二轮(2026-10-19,两个启动缺陷:hand-off 只认一次、启动参数白送一个空标签)

报告者在 Windows 11 + Chrome 156 上报了两个,并自己定位了位置。他先报在 0.4.7 上,**升到 0.4.14 复测后两个都仍在** —— 我核实确认。

## 一、exit 0 的认领只做一次(0.4.14 上是"读早了")

`start()` 在 child 退出后判 `clean = exitCode === 0 && signal === null`,然后调**一次** `adoptRunningBrowser('after a hand-off')`。0.4.14 已经把"exit 0 当作移交而不是失败"做对了,但**只认一次**。

报告者测出了为什么必然失败:Windows 上启动器 stub **300 ms 就退出**,而 `DevToolsActivePort` **441 ms 才落地** —— stub 退出那一刻文件还不存在,认领返回 undefined,于是仍然抛 `exited immediately after launch (exit code 0)`,而浏览器其实已经在启动。

改法按他的建议做成**有界重试**:`HANDOFF_ADOPT_MS = 8_000`、间隔复用既有的 `PORT_PROBE_MS`(250 ms),`this.disposed` 或超时即停。8 秒是他实测可用的上界,相对那约 150 ms 的间隙是宽裕的;真正失败的启动仍会在同一预算内报错,不会被拖成"慢失败"。

**重试只在 `clean` 分支内**。非 0 退出码或信号仍然立即判死并给出"它没有把请求交给谁"的措辞 —— 把它们也重试会把一句明确的"检查它能不能跑"变成 8 秒停顿后同一句话。

## 二、启动参数 `about:blank` 白送一个空标签

参数列表原来以 `'about:blank'` 结尾。插件自己的页面是首次使用时由 `Target.createTarget` 建的(`buildSession`),**开头那个标签从来不复用也不关闭** —— 标签栏是"空页 + 目标页"两行,而 `dsh_browser_list_tabs` 只报 1 个,因为那个空标签不在插件的模型里。这正是报告者描述的形态。

改为 **`--no-startup-window`**:不建窗口、不起初始 page,浏览器仍然存活并可连 CDP。报告者实测(用正确引号重测后):`DevToolsActivePort` 599 ms 落地、`/json/version` 200、`/json/list` 只有两个 extension target 没有 page、然后 `Target.createTarget` 能正常建出窗口与页面。

**兼容性没丢**:若某个浏览器仍开了一个空白页,`normalizeBlankPages` 会关掉多余的、`buildSession` 会领养留下来的那个 —— 这条路径本来就在,现在只是不再主动制造它。

## 三、验证:先证明断言能区分修复前后

3 条新断言,把源码回退到修复前跑同一组:**3 条全失败**(其中启动参数那条等了 30 秒超时),修复后 3 条全过。全量 **295 → 298**(297 通过 + 1 条平台门控跳过),`tsc` 干净。

**未验证部分**:我没有在 Windows 上跑真实的 Chrome 156 复现那 150 ms 的间隙。两个改动都按报告者的实测参数落地(8 秒 / 250 ms、`--no-startup-window`),但真实时序仍需在他的机器上复测。

---

# 第五十一轮(2026-10-19,无显示环境无法启动浏览器:自动 headless)

报告者把一个 systemd 服务上的部署失败追到了底:Debian 13、`dsh web` 以服务常驻、**进程里没有 `DISPLAY` / `WAYLAND_DISPLAY`**,于是每次 `dsh_browser_*` 都报 `exited immediately after launch (exit code 1)`,`DevToolsActivePort` 从不出现,整组工具不可用。底层原因是 Chromium 打印 `qt.qpa.xcb: could not connect to display` 后立即退出,而我们的启动参数从来不含 `--headless`。

他给了本地补丁(改在 `node_modules` 里)、端到端验证(重启服务后成功打开页面并产出 780×437 的 PNG),并明确要求**上游做成设置驱动**,因为 `node_modules` 的改动会被插件更新覆盖。

## 一、核实

`start()` 的参数确实只有 `--remote-debugging-port=0`、`--user-data-dir`、`--no-first-run`、`--no-default-browser-check`、`--disable-features`、两个 bubble 开关 —— **没有 `--headless`,也没有 `--no-sandbox`**。而 `--headless` 缺席时,无显示的 Chromium 必然退出。这不是配置问题:桌面端有显示所以能开窗,服务端没有所以必然失败,而服务端恰好是"用截图把结果回传"的主流用法。

## 二、改法:设置项 + 环境变量,而不是只在源码里加参数

新增 **`browser.headless`**,取值 `auto`(默认) / `headless` / `windowed`:

| 值 | 行为 |
| --- | --- |
| `auto` | 有显示 → 窗口;**无显示 → headless** |
| `headless` | 强制 headless |
| `windowed` | 强制窗口;显示不可用时**明确失败**,不悄悄退化 |

**为什么是三个字符串而不是布尔三元组**:JSON 文档里混用 string 与 boolean 会产生歧义(手写 `true` 与 `"true"` 是两回事)。但手写 `true` / `false` 仍然接受,分别映射到 `headless` / `windowed` —— 那是任何人第一次写这个设置时会写的形态,因为类型差异拒绝它属于咬文嚼字。任何不认识的值都会被**报告**并回落到 `auto`,理由与 `browser.channel` 相同:被丢弃的值和生效的值看起来必须不一样。

**环境变量优先于设置**:`DSH_BROWSER_HEADLESS=1` / `=0` 覆盖设置项。报告者第 4.3 条提的就是这个 —— 运维改一个运行中的部署不该需要编辑文件。测试里专门断言了**覆盖在模式判断之前生效**,否则存下来的设置会压过运维的应急开关。

## 三、headless 时补的三个开关与一条安全约束

`--headless=new`(不是旧 `--headless`):新模式的行为更接近有窗口的浏览器,而本插件所有命令都是对着有窗口的浏览器写并实测的 —— 包括 CDP 输入,Chromium 会静默丢弃"它认为没有显示表面"的视图的输入。

`--disable-gpu`、`--disable-dev-shm-usage`:无 GPU、`/dev/shm` 远小于桌面的环境里,这两个是让 headless 可用的前提。

**`--no-sandbox` 只在必要时加**,按报告者第 4.4 条:只有"以 root 运行"或"在容器内"(`/.dockerenv` 或 `container` 环境变量)才加,并且**在 stderr 明确写出这次降级**。默认仍走沙箱;降低进程隔离这件事必须让人能看见并反对。

## 四、验证:先证明断言能区分修复前后

5 条新断言,把源码回退到修复前跑同一组:**4 条失败**(其中"启动参数"那条等了 30 秒超时 —— 那正是没有 `--headless` 时浏览器起不来的表现),修复后 5 条全过。唯一在旧代码上也通过的是"windowed 不加 headless",它本来就该一直成立。

`--no-sandbox` 那条是静态断言(检查它挂在 `headless && needsNoSandbox()` 条件下、且会打印),因为本机是 Windows、`needsNoSandbox()` 恒为 false,无法在这里触发真实的 root/容器分支。

**未验证部分**:本次没有在真实的 systemd / 无显示环境里跑过。报告者已经用等价补丁做过端到端验证(页面打开 + PNG 产出),而我实现的路径与他的补丁在同一处、同样的开关;但仍需在真实无显示环境复测,这一点如实记下。

**测试**:290 → 295(新增 5 条:`tests/headless-launch.test.mjs`)。`tsc` 干净。

---

# 第五十轮(2026-10-17,对齐 DSH 0.2.1 的插件契约 + 工具描述瘦身)

## 一、版本范围改到 DSH 真正读取的位置

DSH 从 0.2.1-alpha.3 起改成:**有 `engines.dsh` 就只看它**,`@deepseek-ai/dsh*` 的 `peerDependencies` 被忽略;没有才回退到 peer 规则(官方指南 `docs/upgrade-guide/v0.2.1-alpha.3/plugin-engines-dsh/`)。

本插件原来把范围写在 **`dsh.compatibility.dsh`** —— **那一块没有任何代码读取**(在 `packages/boot` 里搜 `manifest.dsh` 只命中 `dsh.bundle` 与 `dsh.profile.bundles`,`dshReleases` 零匹配)。当时的兼容完全是 peer 回退规则顺带成立的,而且声明下限还与 peers 不一致。

现在 `engines.dsh: ">=0.1.1-rc.2 <0.3.0"`,与 peers 逐字相同。用 DSH 自己的 `evaluatePluginCompatibility` 验证:改前改后在 `0.2.1-rc.1` 上都是 compatible,`0.3.0` 与 `0.1.0-rc.8` 两个方向都被 BLOCKED,非字符串取值被明确拒绝。

## 二、更新路径改成两步

`plugin-install-over-installed`(0.2.1-alpha.2):`installBundle` 对已依赖的包**在跑 pnpm 之前就失败**,报 `already-installed`(代码证据:`plugin-manager/src/index.ts:439`、`:444`)。原文档写的"更新它 = 把依赖更新到新版本"照做会撞上这个失败。已改为明确的 `remove` 然后 `add <版本>`,两版 README 与用户指南都同步。

## 三、工具描述瘦身(省 5%)

先测量,再动手。34 个工具的**模型可见**开销是 `name + description + parameters` —— 注意**不含 `output.schema`**:DSH 的 `schemaOf()` 只投影前三个字段,所以第一版把 `output` 算进去得出的 79k 字符 / 22k tokens 是**高估**,实际是 20,348 字符 / 约 5,650 tokens。

据此重排优先级:参数 9,782 字符(48%)、描述 9,932 字符(49%),平均每个工具 166 tokens —— **已经算紧凑**,所以"精简能省一大截"不成立。

只压最长的 6 条描述(restrict / screenshot / auth / click / open / fill / a11y),保留全部操作约束、参数含义与安全警告,删掉解释性从句与重复列举。结果:

| | 改前 | 改后 |
| --- | --- | --- |
| 描述合计 | 9,932 字符 | 8,932 字符 |
| 模型可见合计 | 20,348 字符 | 19,348 字符 |
| 估算 token | 约 5,650 | 约 5,374 |

**收益 5%,如实记录**:不是数量级改进,但它是确定性的、无风险的部分。

## 四、评估后不做的两条

- **`presentationMeta`**:查了 `packages/core/tools/src/presentation.ts`,它是把结构化数据存进会话日志、由 `presentResult` 读回来渲染成**特定卡片类型**(`card: 'read'`、`'search'`)。UI 只认已定义的卡片,浏览器元素没有对应类型,加了只会回退到原始文本 —— **收益为零**,不做。
- **`ToolSchema.deferLoading`**:看似正是为这种情况设计的(Anthropic 的 `defer_loading`)。但 DSH 的语义是"延迟的基线工具仍需一次 tool-addition 才能激活",且在不支持 tool-update 的路由上标志会被**剥掉、全部立即加载**。插件单方面标记它的风险是工具直接不可用,不做。

**真正能省一个量级的是 PTC 模式**:prompt 里从 34 个工具变成 `run_code` 一个入口,省掉约 5,000 tokens。但它需要宿主有 `ctx.ptcRuntime` 且 agent preset 切到 `mode: ptc` —— **插件无法单方面启用**,只能写进文档由使用者选择。

## 五、验证

- `scripts/verify-host-compat.mjs` 在 **0.2.1-rc.1** 上全绿:34 个工具注册、`dsh_browser_session` 与 `dsh_browser_a11y` 实跑成功;
- DSH 自己的 `evaluatePluginCompatibility` 对改动前后、四个版本边界逐一验证;
- **测试 290 → 290(289 通过 + 1 条平台门控跳过)**,`tsc` 干净。

---

# 第四十九轮(2026-10-17,DSH 0.2.1 的兼容性新规:版本范围必须写在 `engines.dsh`)

DSH 升到 **`0.2.1-rc.1`** 后,兼容性判定规则变了。本插件把版本范围写在一个**没有任何代码读取**的位置,当时的"兼容"是靠回退规则蒙对的。

## 一、规则变了什么

官方迁移指南:`docs/upgrade-guide/v0.2.1-alpha.3/plugin-engines-dsh/`(英文/中文各一份)。判定实现在 `packages/boot/app-boot/src/plugin-compatibility.ts`。

**新规**:**有 `engines.dsh` 就只看它**,`@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-*` 的 `peerDependencies` **被忽略**;**没有** `engines.dsh` 才回退到 peer 规则。另有三条附带约束:

- `engines.dsh` 里**不接受** `workspace:` 值(只有 peers 接受),写成那样等于声明不兼容;
- 非对象 `engines` 或非字符串 `engines.dsh` → manifest 对兼容性而言**不可读** → 拒绝该包;
- `IncompatiblePlugin` / `PluginCompatibility` 的 `peers` 字段**改名为 `requirements`**,键为 `engines.dsh` 或 peer 包名。

## 二、本插件的处境

范围原来写在 **`dsh.compatibility.dsh`**:`>=0.1.1-rc.1 <0.3.0`。**那一块没有任何代码读取** —— 在 `packages/boot` 里搜 `manifest.dsh` 只命中 `dsh.bundle` 与 `dsh.profile.bundles`,`dshReleases` 零匹配。当时的兼容完全是 peer 回退规则(`@deepseek-ai/dsh-*: >=0.1.1-rc.2 <0.3.0`)顺带成立的。

于是这个声明在两个意义上都是虚的:写在没人读的地方,而且它的下限也与 peers 的 `<0.1.1-rc.2` 不一致。

## 三、改法

`engines` 里加 `dsh: ">=0.1.1-rc.2 <0.3.0"`,**与 peers 逐字相同**。迁移指南第 1 条明确要求"范围必须覆盖所有支持的 release,因为 peers 不再增减它" —— 取与 peers 相同的值,是保证"换规则前后答案不变"最直接的方式。

`dsh.compatibility` 块保留但**去掉 `dsh` 字段**,并加 `_comment` 说明它现在只是给人看的兼容性记录、不参与任何判定;`dshReleases` 补记 `0.2.1-rc.1`。留着比删掉好 —— 逐版本的支持记录对人有价值,而且它不会被误认为判定依据了:真正的判据在 `engines.dsh` 里一眼可见。

第三条不受影响:插件代码从不读 `IncompatiblePlugin` / `PluginCompatibility`(`src/` 里那三处 `requirements` 是注释里对需求文档的引用,与 API 无关)。

## 四、验证:用 DSH 自己的判定函数

不靠推断,直接 import `packages/boot/app-boot/lib/types/plugin-compatibility.js` 里的 `evaluatePluginCompatibility`:

| manifest | `engines.dsh` | 0.2.1-rc.1 上的判定 |
| --- | --- | --- |
| 改之前 | 无(靠 peers 回退) | compatible |
| 改之后 | `>=0.1.1-rc.2 <0.3.0` | compatible |

范围真的生效,两个方向都试了:`0.3.0` → BLOCKED、`0.1.0-rc.8` → BLOCKED、`0.2.0-rc.2` → compatible;非字符串的 `engines.dsh` 被明确拒绝(`Plugin manifest engines.dsh must be a string`)。

**改前改后都是 compatible,这一点值得说清楚**:这一轮不是修一个"装不上"的故障,而是把一个**恰好成立的默认**换成**显式成立的声明**。区别在于今后 DSH 再收紧规则、或有人照着 `dsh.compatibility` 去改范围时,行为会与声明一致,而不是继续靠巧合。

**测试**:285 → 290(新增 5 条:`tests/manifest-compatibility.test.mjs`)。其中一条直接调用 DSH 的判定函数,在 checkout 不存在时跳过(CI 上没有那个 checkout);另一条守住下面那条文档要求。`tsc` 干净。

## 五、其余迁移指南逐条核对(结论:一条要改文档,其余无关)

0.2.1 前后共有 40 余份迁移指南。按"本插件是否用到被改动的 API/配置"逐条核对,用 grep 确认而非推断:

| 指南 | 是否影响 | 依据 |
| --- | --- | --- |
| `plugin-engines-dsh` | **是,已改** | 见上文 |
| `plugin-install-over-installed` | **是,改文档** | 见下 |
| `tool-presentation-mode` | 否 | 搜索 `presentAs` / `mode: both` / `DSH_TOOLS_MODE` 零匹配 |
| `jsonl-persistence-plugin` | 否 | 不使用 `sessionPersistence`,自有一份 history 存储 |
| `web-listener-trust-config` | 否 | 不注入 `webRuntime`,设置路由走 `ctx.webServer` |
| `remove-runtime-invariants` | 否 | 不导入 `@deepseek-ai/dsh-invariants` |
| `working-directory` | 否 | 34 个工具用的 `output` 是返回值 JSON Schema,不是 `output.presentationMeta`(该字段零匹配) |
| `instruction-home-override` | 否 | 不配置 `agent-instructions` |
| `subpath-plugin-display-manifest` | 否 | 本包是包根插件,不是子路径插件 |
| `plugin-option-placement` | 否 | 那是 CLI 参数位置,不影响已安装的包 |
| `experimental-package-composition` | 否 | 本包的 `dsh.bundle.patch` 是完整 insertion,不是"只启用被移除的行" |
| `new-session-generations`、`account-*`、`pi-ai-*`、`sdk-*`、`subagent-*`、`python-*`、`desktop-*`、`schedule-*` 等 | 否 | 均不涉及浏览器插件使用的任何接缝 |

**`plugin-install-over-installed` 要改的是文档,不是代码**:从 0.2.1-alpha.2 起,`installBundle` 对 profile 已依赖的包**在跑 pnpm 之前就失败**,报 `already-installed`,且不改任何 profile 文件。代码侧证据:`packages/boot/plugin-manager/src/index.ts:439`、`:444` 的 `refused('already-installed', ...)`,以及 `tools.ts:18` 的错误文案本身就写着"to install another version, call remove_bundle first, then install_bundle again"。

原来的文档只说"更新它 = 把依赖更新到新版本",**照做会撞上这个失败**。已改为明确的两步(`remove` 然后 `add <版本>`),并写明替代路径(Web 插件管理页的 Update 按钮会自己先移除再安装),README 中英两版都加了这一步的提示。

这一条加了一条守护测试:断言文档里 `remove` 出现在 `add` 之前,且 README 两版都带这步 —— 否则下次改文档时很容易又把一步写回去。

---

# 第四十八轮(2026-10-16,实机四载体检验:三次误判、一个真 bug、一个跨载体缺陷)

YG 要求逐个检验四种载体(侧栏 / 自托管 / Chrome / Edge)能否正常拉开并操作。检验过程里我犯了一个贯穿始终的错误,也发现了两个真实缺陷。

## 一、我判断错了:"点击无效"是我用错了判据

我反复报告"点击不触发导航",依据是**点击后当前标签的 `location.href` 没有变化**。**这个判据是错的。**

实测数据:点击确实开出新页面 —— 侧栏载体上三次点击产生三个 webview guest,Chrome 窗口里有四个页面:

```
frame=webview   guests=4   sidebar(webview)=3
  id=5  webview  https://example.com/                    ← 点击注入链接的结果
  id=4  webview  https://www.4399.com/flash_fl/5_1.htm   ← 点击"益智"的结果
  id=3  webview  https://www.4399.com/flash_fl/3_1.htm   ← 点击"体育"的结果
  id=1  window   dsh-app://app/
```

另一次独立验证:点击 `#chskin` 后 DOM 从 236014 字符变为 237758。

**根因是我把两个不同的信号混淆了**:
1. **虚拟光标**(`showCursor` 在点击位置画的红色标记)—— 那是给用户看"agent 正在此处操作"的,不代表导航;
2. **真实的页面变化**。

而我把"当前标签地址未变"当成了失败的证据。**页面开在新标签里,当前标签的地址当然不变。**

这个错误值得记下来,因为它有代价:它让我把一个**正常工作的功能**报了三次故障,并据此写了一个错误的修复(`buttons` 位掩码 —— 见下,那个改动本身是对的,但当时被当成了根因)。

## 二、修复一:`buttons` 位掩码(改动正确,但不是根因)

`Input.dispatchMouseEvent` 需要两个不同字段:`button`(这个事件关于哪个键)与 `buttons`(**事件发生时有哪些键被按住**的位掩码)。原来只发 `button`,不发 `buttons`。

改动本身是对 CDP 语义的正确修正(合成按压应当声明"主键按下中"),实测页面上 `mousedown` 现在带 `buttons: 1`、`mouseup`/`click` 带 `buttons: 0`,序列完整。**但它不是"导航失败"的原因** —— 那个现象不存在。

## 三、修复二:Edge 自报为 `Edg`,被我的判据拒绝

切换到 `edge` 载体时报:

```
edge (...) exited immediately after launch (exit code 0). That means it handed the request to an
instance already using this profile directory and quit
```

**而 Edge 全程都在运行**:插件自己的 profile 上有 15 个进程,`/json/version` 回答 `Browser=Edg/155.0.4283.45`。

接管判据写的是 `/chrome|chromium|edge/i`,而 **Edge 的产品名是 `Edg`** —— 三个字母,不含 "edge"。于是活的 Edge 被拒绝,接管返回 undefined,移交被报告成启动失败。**那正是我加接管逻辑要消除的错误,被我对字符串的假设重新引入了。**

改为 `isBrowserProduct()`,匹配 `edg`,同时仍然拒绝 `Fake/1.0`、`not-a-browser/1.0` 这类不声称自己是浏览器的应答。

## 四、修复三:载体自己开的页面不进标签模型(跨载体的真实缺陷)

每个载体都会自己创建页面:点击一个在新页面打开的链接,或页面里的任何 `window.open`。**这些页面没有任何路径回报给插件**,于是 `dsh_browser_list_tabs` 只报插件自己创建的那些 —— 而那些页面**看得见(用户在浏览器窗口里看得到)、占内存、关不掉**,会一直累积到浏览器退出。

**三个载体的差别决定了这是宿主层能力而不是 provider 自己能做的事**:

- **自托管**:Electron 的 `setWindowOpenHandler` 把弹窗转成 `newTab` user action,provider 的 `case 'newTab'` **确实使用了 url**(L3347-3349),所以这条路径本来就正确,无需改动;
- **侧栏**:页面由外壳在面板内创建,只经 `list` 的 `sidebar` 字段报出;
- **Chrome/Edge**:页面由浏览器创建,只经 `Target.getTargets` 报出。

**修法**:接口加一对能力 —— `listPages?()` 与 `closePage?(id)`。一对,不是单个:**列出一个关不掉的页面比不列出更糟**,两个工具会互相矛盾。

- `DesktopBridgeViewHost` 用 bridge 的 `list` 取 sidebar guests,关闭走 `closeSidebarBrowser`(**按标题、且只关调用者自己的 guest** —— 那条限制阻止过"一个会话的清理销毁另一个会话的页面",所以是查标题而不是绕过它);
- `SystemBrowserViewHost` 用 `Target.getTargets` 列、`Target.closeTarget` 关;
- provider 的 `listTabs` 以 `page:` 前缀合并这些页面并**去重**(provider 自己的 view 也在载体的列表里,不去重会每个标签报两次),空白页跳过;
- `closeTab` 认得 `page:` 前缀并走宿主关闭;宿主不支持关闭时明确报错,而不是假装该 id 不存在。

**测试**:272 → 278(新增 6 条:`tests/carrier-pages.test.mjs`)。`tsc` 干净。

**未验证部分**:上述修复**都还没有在实机上跑过** —— 运行中的插件进程加载的是改动之前的 `lib/`。检验方法已就绪(四种载体逐个切换 + 桥探针读 guests + CDP `/json/list` 读真实页面),等一次重启。

---

# 第四十七轮(2026-10-16,侧栏面板是 iframe 的外壳:装上 bridge 反而把浏览器弄坏)

报告者的现象一句话概括:**不装 bridge 时自托管载体工作正常;装上 bridge 反而彻底不能用** —— 载体被换成侧栏,而侧栏在那个外壳上给不出 guest,且没有任何回退路径。他的排查给出了两条独立的硬约束与七处证据(含对照实验与完整预算观察)。

## 一、为什么这个外壳的侧栏不可驱动

官方侧栏浏览器面板只在**外壳同时满足**两个条件时才是 `<webview>`:

1. `preload` 暴露 `dshDesktop.browser`(而不只是 `protocolVersion`);
2. 外壳窗口开启 `webviewTag`。

**DSH Desktop 2.0.17 两者皆无**。报告者给出的证据链:主窗口 preload 为 `lib/preload.cjs`,其中 `exposeInMainWorld("dshDesktop", Object.freeze({ protocolVersion: 1 }))`;官方面板据此二选一(`carrier?.protocolVersion === 1 ? carrier.browser : void 0` → `undefined`),走 `createIframePage`;而窗口的 `webPreferences` 里 `webviewTag: false`。**carrier 是 `Object.freeze` 的,页面脚本也补不上 `browser` 字段。**

两条各自独立成立,所以这不是配置问题。**iframe 没有 webContents、没有 `getWebContentsId()`、没有 CDP 端点** —— 而本插件的 34 个工具全部建立在 CDP 之上,所以不是"暂时取不到",是原理上够不着。

**本机无法复现**:这台机器的桌面端是另一种布局(`resources/app.asar` 存在、无 `preload.cjs`、desktop profile 里没有装 `dsh-client-ui-sidebar-browser`)。因此这一轮的依据是**报告者给出的行号与代码片段**,以及我们这侧可以独立核实的三处(见下)。

## 二、修法一:接管之前先读面板形态

面板自己带标记:官方客户端在两种呈现上都写 `element.dataset.sidebarBrowserFrame = "webview" | "iframe"`。插件从这一轮起在 `list` 探活时**一并返回该属性**,`discover()` 判到 `iframe` 就**不接管**,自然停在自托管。

判据被刻意收窄:`none`(面板尚未建立)与 `unknown`(读不到)**都不算拒绝** —— 前者是每个会话首次打开时的正常状态,后者只说明这次探测跑早了。

**形态的读取不带会话**:两个条件都在**窗口创建时**固定,答案不随会话变化。这一点同时保住了一条既有不变量 —— **探活必须保持 owner-less,因为它不代表任何会话**。(第一版实现传了 `sessionId`,被 `tests/bridge-boundary.test.mjs` 的"探活是唯一 owner-less 的 list 调用"当场拦下。)

## 三、修法二:让"面板给不出 guest"也能触发回退

这是"装桥更糟"的直接原因。`ensureSidebar` 超时后抛 `produced no page`,而 `isGuestGone()` 把它归为"值得换一个 guest 重试一次" —— **重试的仍是同一个不可用的载体**。真正能救场的 `restoreSelfHosted` 只由 `host.onLost?.()` 触发,而它挂在 `BridgeConnection.notifyLost()` 上,**只有"外壳进程退出、端点停止刷新"才会到达**。外壳活着、面板却给不出 guest,这个组合不在任何回退条件里,于是每次调用都失败,重启后又选中侧栏继续失败。

修法:`ensureSidebar` 的失败若指名 `produced no page`,即视为载体丢失,走同一条回退路径 —— 机制本来就有,只是触发面太窄。

## 四、修法三:文档写明前置条件

`docs/limitations.md` 的"载体行为"新增这两条前置条件,并写明 DSH Desktop 2.0.17 两者皆无、以及 0.4.10 起的行为是"能用但多一个窗口"。此前 README 首页的"装好即用,载体自动选择"与桌面端小节的"bridge 不是必做项"叠加,会让人以为 `dsh plugin add` 之后就应当看到侧栏。

## 五、这一轮里被抓到的两个自己的错误

两条既有守护测试当场拦下了我第一版实现里的错误,值得记下来:

1. **`the liveness probe is the only owner-less list call`** —— 我给探活传了 `sessionId` 以便"读那个会话的面板",破坏了"探活无主"这条不变量。修正后形态改从外壳级读取,不涉及会话。
2. **`every reply value that drives a branch has a fallback`** —— 我写的是 `answer.frame === 'iframe'`,而对方可能不给这个字段。改成 `String(answer.frame ?? 'unknown')`。

**测试**:268 → 272(新增 4 条:`tests/sidebar-frame-kind.test.mjs`)。`tsc` 与 `node --check` 干净。

---

# 第四十六轮(2026-10-16,desktop-bridge/install.mjs 的三处缺陷:回滚毁掉还原点、默认路径过期、提示语误导)

报告者逐条给了行号、字节数与复现清单。**第 1 条最严重:它让回滚在正常情形下执行"销毁还原点"而不是"还原"。**

## 一、`--revert` 在正常安装后不还原,并把原始备份覆盖掉

**判据是反的**。原代码:

```js
const identical = backedUp.equals(current)
if (!identical && stillHasOurMarker && !backupHasOurMarker) {
  writeFileSync(backupPath, current)   // 刷新备份(销毁原始)
  reverted = true                       // 且以 0 退出
} else if (!identical && !stillHasOurMarker) { /* 跳过 */ }
else { copyFileSync(backupPath, mainPath) }   // 真正的还原
```

**刚装完的稳定状态恰好满足第一个条件**:备份取于补丁**之前**(无 marker),当前文件是补丁**之后**(有 marker),两者必然不同。所以**正常回滚必定走进"刷新备份"分支** —— `main.js` 没还原,原始备份(213913 B)被覆盖成补丁版(215576 B),第二次 `--revert` 更无从下手。而 `reverted = true` 让脚本以退出码 0 结束并打印成功语义,调用方无法察觉回滚没有发生。

注释里要防的是 `dsh-purge` 那类第三方补丁,但 `stillHasOurMarker && !backupHasOurMarker` **无法区分"第三方补丁过"与"我们刚补丁过"**。

**修法**:安装是在末尾 `export {};` 之前插入 `SNIPPET`,因此反向切除是精确可逆的。判据改为**"切除我们的片段之后是否恰好等于备份"**(`withoutOurSnippet`),不再需要任何启发式:

- 成立 → 还原,`reverted = true`;
- 当前文件无我们的 marker 且与备份不同 → 别人改过,跳过(原逻辑,保留);
- **有我们的 marker 但切除后不等于备份** → 中间确有别的改动 → **不写任何文件**,备份保持不动,并说明原因;
- 与备份相同 → 无需还原。

第 3 条分支是新加的:原实现里这个情形会走进"刷新备份",而那是**用猜测覆盖唯一的还原依据**。

## 二、`DEFAULT_INSTALL` 指向不存在的目录名

原为 `%LOCALAPPDATA%\Programs\DeepSeek Harness`,而当前 DSH Desktop 的安装目录是 `...\Programs\DSH Desktop` —— 于是 README 与用户指南里**不带参数的裸命令必定失败**。两个名字在不同构建上都出现过(本机即 `DeepSeek Harness`),所以固定猜测不可靠。

**修法**:改为按**形状**探测 —— `resources/app/lib/main.js` 或 `resources/app.asar` 存在即为一个安装;先试 `DSH Desktop` 与 `DeepSeek Harness` 两个已知名,再扫描 `Programs` 下的目录,全部落空才回退到历史默认值(并在错误信息里给出具体路径)。

## 三、unpacked 布局下提示删除正在使用的目录

回滚结束时无条件打印 `note: <resources/app> is inert while app.asar exists; delete it to reclaim ~350 MB`。**unpacked 布局里 `app.asar` 并不存在,`resources/app` 正是 Electron 实际加载的目录** —— 这句话会让用户删掉应用本体。

**修法**:按已有的 `packedLayout` 判定后再打印。

## 四、验证方式:先确认断言能区分修复前后

本节的价值不在于"新代码通过测试",而在于**同一组断言在修复前的脚本上失败**。

- 回滚往返:取 `git show HEAD:desktop-bridge/install.mjs` 在沙箱里跑同一组断言 —— 旧脚本 `revert restored main.js: false`、`backup still the original: false`(正是报告描述的两条);新脚本两项皆真。
- 默认探测:把 `LOCALAPPDATA` 指向一个只含 `Programs\Some Other Name\resources\app\lib\main.js` 的假目录 —— 旧脚本以 `not a DSH Desktop install` 退出 1,新脚本找到并备份。

**一个恒真的断言不能构成证据**,这一点在第 44 轮已经付过代价(守护测试漏掉含数字的工具名却"通过")。

**测试**:264 → 268(新增 4 条:`tests/install-revert.test.mjs`,驱动真实脚本对真实目录形状做逐字节比对)。`tsc` 干净。`node --check` 干净。

---

# 第四十五轮(2026-10-15,系统浏览器载体的启动生命周期:多开空白页 + 重启后孤儿)

报告者给了一份很硬的证据链 —— CDP `/json/list` 每 200ms 采样的时序、五处建议改法、以及**一条自我更正**(他撤回的第一条建议:去掉启动参数里的 URL 会让 Chrome 变成两个窗口,更糟)。两个问题都发生"把浏览器拉起来"的那一刻,除此之外毫无关系。

## 一、启动那个页面被丢弃,多出来的空白页无法关闭

**现象**:每次载体启动都看到 2 个空白标签,其中一个被关掉或残留;残留的那个**不在插件的标签模型里**(`dsh_browser_list_tabs` 只报 1 个),所以 `dsh_browser_close_tab` 关不掉它,窗口长期不关时会累积。

**根因两处**:
1. `start()` 的启动参数末尾带 `about:blank`,而 Chrome 自己的启动页也在 —— 实测**干净退出后的全新启动也是 2 个页面**,所以不是崩溃恢复,是 Chrome 的固有行为(报告者做了对照实验排除,并保留了那句参数:去掉它会变成 2 个**窗口**)。
2. `buildSession()` 用 `Target.createTarget({url:'about:blank'})` **新建**,而不是领养已经存在的那一个 → 启动那个被永久丢弃。

**修法**:连上后 `Target.setDiscoverTargets({discover:true})` + `Target.getTargets`,把无人认领的空白页收成**最多 1 个**(只关 `about:blank` 与 `chrome://newtab*`,且**绝不碰已在 `sessions` 里的**);`buildSession()` 先领养那个空白页,没有再新建。**`setDiscoverTargets` 不能省** —— 不先开发现,`getTargets` 可能列不出握手前就存在的页面,而**那正是需要关掉的那个**;报告者第一版补丁就是因此静默失效。

## 二、DSH 重启后旧的载体浏览器成为孤儿,下一次 open 必定失败

**现象**:重启 dsh 后,上次拉起的 Chrome 仍在跑;第一次调用直接报 `exited immediately after launch (exit code 0)`,必须手动杀掉用该 profile 的进程才能恢复。

**根因**:`start()` 里"杀掉上一个浏览器"只在 `this.child !== undefined` 时执行,而 **DSH 重启后新进程里 `this.child` 是空的** → 旧实例没人管 → 新实例把请求移交给它然后退出 0 → 而这个退出被判成"启动失败"。

**修法**:`start()` **在 spawn 之前**先 `adoptRunningBrowser()` —— 读本 profile 的 `DevToolsActivePort`,要求端点自报家门(`/json/version` 的 `Browser` 字段 + `Browser.getVersion` 的 `product`,都必须像浏览器),通过就接管,**不 spawn**;启动回来是 hand-off(exit 0)时再试一次接管。

**为什么"接管"是安全的**:启动循环刻意不信任上一次留下的端口文件,理由正当(端口号会被复用到非浏览器进程上)。但**这里多两个前提**:文件在**本插件自己的 profile 目录**里(只有用这个 `--user-data-dir` 启动的浏览器会写它),而且端点要**两次**自证是浏览器。

**顺带撤销一处有害的"保护"**:spawn 前删除 `DevToolsActivePort` 被去掉了。它保护不到任何东西 —— `freshPort()` 本来就只认 spawn 之后写入的文件 —— 却销毁了"那个浏览器还在跑"的唯一记录,而那正是接管所需要的。测试里那条"过期文件必须已被删除"的断言随之反正。

## 三、teardown:先请它自己关,再杀

`dispose()` 原本固定超时后 `kill()`,而 Windows 上那是 `TerminateProcess`:浏览器来不及写 profile,Chrome 会把这次结束记成崩溃 —— **下一次启动因此触发会话恢复,用户看到一个多出来的窗口**。现在先发 CDP `Browser.close`,给 `CLOSE_GRACE_MS`(6s,`unref` 的定时器,不拖住进程退出)让它自己走,仍在才杀。

## 四、这一轮最该记住的事:同一个位置之前碰过三次,每次只修了一层

用户的疑问是"我记得之前改过类似的,怎么又犯了"。查证后:**不是回归,是一个决定从来没被做过**。

| 轮次 | 当时解决的 | 当时没解决的 |
| --- | --- | --- |
| 第三十三轮 | "只认本次启动写下的端口"(mtime),不再误连到别的进程 | 那个**真浏览器**被留在原地没人管 |
| 第三十六轮 | `'exited'` 的文案按退出码区分,不再把崩溃码也说成残留进程 | **它已经准确描述了 hand-off 这个现象,却仍然把它当失败报出来** |
| 第三十七轮 | `forgetBrowserState` 覆盖"进程已退出、`this.child` 被清空"的形态,视图不再指向死浏览器 | 孤儿进程**仍然占着 profile** |

三次都走到了同一个岔路口,三次都只修了自己那一面 —— **没人问"那浏览器还在跑,我们为什么不接上它"**。第三十六轮那句文案尤其值得记:它把 hand-off 描述得足够清楚,于是读到它的人和报告者都得出"去手动杀掉残留进程"的结论,而正确的结论是"这不该是一个错误"。

**测试**:254 → 260(新增 6 条生命周期守卫:接管先于启动、hand-off 读作"已经在那儿"、发现先于列举、只保留一个空白、领养而非丢弃、teardown 先请后杀)。`tsc` 干净。

---

# 第四十四轮(2026-10-14,工具名空间:`browser_*` → `dsh_browser_*`)

腾讯 BrowserSkill 的 DSH 插件(`@wxg-prc-cpg/browser-skill-dsh-plugin` @0.3.2)与本插件同装时,它六个工具一个都注册不上。根因不是它的 bug:双方都往**全局**工具层注册了 `browser_session`,宿主对重名直接抛错,而它把注册包在 `try/catch` 里只 `console.warn` —— 桌面版看不到 stdout,于是表现成"插件完全没反应"。用户先怀疑的是它坏了。

## 改名

33 个工具从 `browser_*` 移入 `dsh_browser_*`。判断依据是 issue 作者那句:**`browser_*` 是无前缀通用名空间,任何第三方浏览器插件都极可能撞上** —— 而这次六个名字里只撞了一个,就把对方整套拖下了水。

**这是破坏性变更**:文档、别人的提示词、肌肉记忆都要跟着改。**旧版本(0.4.7 及以前)不更新** —— 它们与旧版腾讯插件仍然撞,但那是已发布的事实,不做兼容层,靠 release notes 说明。

对方上游(main 分支)也已把六个工具改名为 `bsk_*`,并把名字集中到 `tool-names.json`。两边各自划定名空间之后,同装互不干扰。

## 一个名字不能再毁掉整套工具

33 个工具原本是**顺序的直接注册**:第一个抛错会中断余下的 apply,用户看到的是一个"半存在"的插件——**那正是腾讯那个失败的同款形状**。现在每个调用点都走 `registerSafely`,碰撞变成一条点名报错的 WARN,其余工具照旧。

## 两次做错的替换(自我更正)

第一次用 PowerShell 的 `-replace` —— **它默认不区分大小写**,于是 `BROWSER_PROFILE_DIR` 和所有错误码常量一起被改名:`code === 'BROWSER_...'` 的比较全部失配,`BROWSER_PROFILE_DIR` 成了未定义标识符。tsc 当场抓到,但**测试从 250 掉到 218**(文件级崩溃)。

第二次改用 `-creplace` 修常量,却踩了另一个:**PowerShell 5.1 把无 BOM 的 UTF-8 当 ANSI 读**,含中文的 36 个文件被双重编码,`client.js` 的界面文案全成了乱码——而 **tsc 依然通过**。

两次都回滚重做,最终用一个 Node 脚本完成(默认区分大小写、默认 UTF-8)。**教训:批量改名这种操作,判据不能只有 tsc——它看不出编码损坏,也看不出语义错位。测试数从 250 掉到 218 才是真信号。**

**测试**:250 → 254(新增 4 条:命名空间完整性、无裸名残留、容错注册的形状、以及大写常量未被误改)。

---

# 第四十三轮(2026-10-12,三个"看起来无关"的缺陷:载体被写死、宿主死了不换、设置读了不生效)

这一轮的共同点不是症状,而是**判断被做了一次就再也不做了**:载体在启动时选一次、连接端口在建立时记一次、`browser.channel` 在 apply 时读一次。三次都发生在"当时是对的"的情况下,三次的后果都是"之后永远不对"。

## 一、标签级三件套 + 裸根拦截(issue #26,@dengyun2018-commits)

他带着一份本地 patch 来,已在 0.4.0 → 0.4.5 四个版本上实跑、每次 `apply --check` 零偏移。四条全部收下,两条判据换了实现:

**标签 URL 跟踪**:每个标签记住"最后一次被接受的 URL"。`listTabs` 不再探测它已知为空的标签——未提交的视图上那次往返只能回答"没有";而"从未导航"与"导航过但读不出来"终于可区分(此前两者都塌进同一个空字符串)。读失败时保留上次的 URL,而不是把标签报成空的。

**空白标签短路**:`snapshot` / `a11y` 在未导航的标签上立即返回空页,而不是在一个没有文档可提交的视图里跑采集器、先耗尽整个 30 秒预算。

**超时自愈**:超时的读操作**原位替换**卡死的视图(标签对调用方保持同一个 id),并抛出 `BROWSER_SNAPSHOT_TIMEOUT` / `BROWSER_A11Y_TIMEOUT`。此前视图留在会话里,于是**之后的每一次读都要再付一遍 30 秒**——`terminatePage` 只中断正在跑的脚本,并不会让视图变得可读。它还有个每视图 3 次的待终止上限,所以反复读会累积挂起的 evaluate。

**裸根拦截**:`browser_open` 拒绝不带 token 的 DSH web 根地址——它返回 401 页面,读起来像一个真站点。**判据用的是 `DSH_WEB_URL`(harness 自己导出的环境变量),而不是端口号**:这台机器的 GUI 在 3080 和 19387 上都跑过,硬编码端口会在最需要它的那次不匹配。识别陷阱靠的是形状——同源 + 根路径 + 无 token——不是数字。

## 二、桌面壳退出后,浏览器面板跟着一起死

用户报的是"浏览器不能正常使用了,只能重启 DSH"。

链条是两处叠加:**载体只在启动时选一次,而且只能向上走**——自托管先注册,发现桌面 bridge 后把它换成 provider,紧接着 `selfHosted.dispose()`。**没有回退目标。**启动时那四次重试只覆盖"bridge 出现得晚",而代码注释自己写着这个交换是单向的。

**`refreshEndpoint` 也救不了,原因很精确**:它比较 port 和 token,而死掉的 shell 留下的文件**内容原封不动**——文件看着是新的,指向的是尸体。

**判据来自文件里本来就有的字段**:活的 shell 每 15 秒重写 `updatedAt`,所以**四次没刷新就不是"慢",是"没了"**。超过一分钟的端点现在被判定为墓碑,一次性上报,经由载体接口上新增的 `onLost`;entry 收到后用自托管把 provider 重新注册回来。**缺失 `updatedAt` 刻意不算过期**,否则所有比这个字段更老的 shell 都会在首次使用时就判死。

失败信息也不再是裸的 `ECONNREFUSED`——它点名原因,因为读它的人正是决定要不要回退的那个。

## 三、`browser.channel` 只在 apply 时读一次(issue #27,@sbtxdy)

他给了一组对照测量:`Electron/44.5.1` 对 `Edg/155.0.0.0`,以及"改完不重启、进程里没有任何带插件自有 `--user-data-dir` 的 msedge.exe"。三条建议全收,第一条选了**热切换**而不是退让到 `restartRequired`。

**载体实时重选**:选择逻辑改成一个 `chooseCarrier()`,设置路由在写入改变 channel 时重跑它。这里有一处必须一起动:`adopt` 原有的一次性 guard 会把晚到的载体直接 `dispose` 掉——**防两个载体抢入是对的,对"用户改设置"恰好是错的**,因为那正是"写成功了、然后新载体被安静丢掉"的来源。现在换掉旧载体的是新载体,且在装好之后才释放。

**不生效的写会说出来**:响应区分"已应用"和"只存了"(`carrierRechosen`);载体由 composition 提供(桌面 shell)而 channel 无法生效时打 WARN。**对一次没人会读的写回 `ok`,是调用方唯一分不出"成功"和"什么都没做"的地方**。

**拼错的值不再静默**:`resolveChannel` 把未知值退回默认——它的注释写着这是有意为之("手改的错别字不该静默选中别的浏览器"),**但结果让错别字和"设置没生效"长得一模一样**。退回是对的,静默退回不是:现在会报出原值并列出接受集合。**缺席保持安静**,否则警告会变成噪音。

## 四、自我更正

**第二节的光标是我的**:`BridgeConnection.refreshEndpoint` 的存在恰恰证明我知道"端口会变"这件事,但判据选成了"与当前不同",而墓碑的特征是"与当前相同但已经死了"。同一个字段的两端,我只写了会变的那一端。

**测试**:237 → 250(本轮新增 13 条:标签 URL 与空白短路 3 条、墓碑与回退 4 条、channel 重选 6 条)。`tsc` 干净。其中超时自愈那条是**形状断言**而不是行为断言——真跑 30 秒太慢——这一点写进了 commit 和给报告者的回复里,免得以后有人把它读强。

**发布**:0.4.7。`npm` 与仓库同步。

---

# 第四十二轮(2026-10-08,三个"能看见的"缺陷:跨会话读错、空白页堆积、升级登出)

0.4.5 发布后,用户连续报了三个现象。**三个都在同一段代码的新实现里**,而它们看着毫不相干——一个是"别的会话读到我这边",一个是"一次开一堆空白页",一个是"升级后所有站点被登出"。前两个实际上是**同一个会话在两种状态下的两种表现**。

## 一、面板查找越出本会话(跨会话读错)

**症状**:另一个会话调用时读到了**本会话的侧栏**——同一段对话里两次读取给出相反结论(先说"已登录"、后说"未登录"),点 GitHub 登录也没有反应。

**根因(实测确认,不是推理)**:客户端半边的 `guestsInPanel` 从本会话的侧栏条**向上走**,找"第一个含 `<webview>` 的祖先"。而**外壳把所有会话的侧栏都挂在同一棵文档树里**(隐藏的也在),所以多走一步就落到了共同根,那里的"第一个 guest"属于**外壳先渲染的那个会话**——顺序随挂载状态漂移,于是同一个会话两次能拿到不同的页面。

现场证据:

    panelGuest(本会话 session-fe0a980a) →
      {"panel":true,"guestId":3,"url":"https://github.com/login?...virtualembryo.ai..."}

那个 GitHub 登录页**不是本会话打开的**。本会话因此会去驱动一个不属于它的页面——第二次读取时那个页面已不在,于是"未登录"。

**修法**:向上走的循环**一遇到不属于本会话的侧栏条就停**。同级的侧栏条是"已经跨出本会话"的精确标志,且不依赖任何类名;一个会话自己可以有多个,所以判据是**"有没有不是我的"**,不是数量。起点也改回侧栏条自身(而非其父节点),这样 guest 与条同级的布局也能走到。

**守护用例**构造了两会话共存的树、邻居持有 guest,断言本会话报告自己没有、且打开面板时**不导航邻居的任何页面**。

## 二、等待期间误建页面(一次开一堆空白初始页)

**症状**:"一次性打开很多个浏览器初始页面,但只有最后一个是我们需要的。"

**根因**:桥在等 guest 附着时每 250ms 轮询一次,**而每轮调的都是 `openPanel`——那是个会创建标签的动作**。20 秒的预算 = 最多 80 次创建,每次一个不带地址的初始页。"最后一个是需要的"也对得上:第一个才是带地址的那次。

**修法**:等待改用**只读**形式。`evaluatePanelService` 现在明确区分两种语义——**`null` 是读,字符串才是放置/导航**。只读形式自带 `ok`,因为"你现在有什么"回答"还没有"是合法答案,不是请求失败(否则每一轮都像出错)。

**守护用例**:无论等待多久都**恰好一次**放置,且每一轮调的都是 `api.panelGuest(`、从不调 `api.openPanel(`。匹配的是**调用**而非名字,因为每个表达式都带 `typeof api.openPanel !== 'function'` 的能力检查。

## 三、升级把浏览器登出(profile 路径变更的尾巴)

**症状**(由 @EmyiaC 在 issue #21 复测后报告):0.4.1 → 0.4.5 升级后,浏览器**登出所有站点**。他建议写进 release notes。

**根因**:早先修过一个路径不一致——从快捷方式启动的桌面端(环境里没有 `DSH_HOME`)把浏览器 profile 放在 `<homedir>/dsh-builtin-browser-host/`,而 settings 与 history 在 `<homedir>/.dsh/dsh-builtin-browser-host/`。**登录态就在 profile 里**,路径一改,旧目录连同登录态被丢下。

**修法**:**不写那行 release note,而是把代价去掉。** apply 时若旧根存在、当前根不存在,则把旧根**移**过去。两条规则兜住风险:

- **只在目标缺席时移动**——正在用的 profile 永不被覆盖;
- **任何失败都退回空 profile**(跨设备 rename、权限、被别的进程占用),此时旧目录**原样保留**而不是移一半。Windows 的 rename 需要目标父目录存在,所以先建。

**守护用例四条**:移动、不覆盖、无可迁移、两侧同路径。旧根做成**带默认值的参数**,这让移动**可以在不碰真实 home 的情况下被测**。

**对已升级的人(包括报告者)为时已晚**——他们的登出发生在修复发布之前。它有效的是"下一次升级的人不必再付这笔代价"。

## 四、这一轮的自我更正

**第一个缺陷是我两条命令之前刚引入的**:同一轮里我先修了"向外读错",又在修"等待误建"时把轮询从创建改成只读,**中间那版一度让"标签数没增加"被误判成"侧栏没挂载"**——而 `openTabIn` 对同类页面是**去重**的,所以那个判据会把"已经持有该页面"读成"未挂载",于是"打开过的地址反而打不开"。判据改为**"从 0 到 0"**才是真信号,那条守护用例在写出来的当次就抓到了同批的一个 `created` 恒真错误。

**发布**:0.4.6。`npm` 与仓库同步——**没发出去的修复等于没有修复**。

---

# 第四十一轮(2026-10-06,桌面端:会话串扰的真正根因,以及一次架构级改正)

用户报的症状只有一句:**"还是其他窗口的侧栏"**。前几轮都在 owner 台账上加检查,这一轮做的第一件事是**不采信台账的立论,把它实测一遍**。

## 一、owner 台账的立论是错的

上一轮写下并自称"实测过"的前提:

> 每个 DSH 会话是自己的插件进程 …… 两个会话时桌面有两个 host 进程。

这一轮把进程全量枚举:

| pid | 命令行摘要 | 真实身份 |
|---|---|---|
| 47648 | `DeepSeek Harness.exe` | Electron 主进程 |
| 27136 | `--expose-internals …dsh-desktop-host/lib/index.js <app> <profile> …` | **唯一**的 DSH 宿主进程 |
| 44348 / 7648 / 39192 | `dsh-subprocess-local/runner.js -- powershell.exe …` | **工具执行的沙箱 runner**,随每次命令起落 |

宿主进程的命令行里**没有任何会话标识**。上一轮看到的"第二个 host 进程"是**工具 runner**,不是会话进程。前提塌了,建在它上面的台账也就没有意义。

**而且这不只是理论问题**:`entry.ts` 的 `readSessionId` 取 `ctx.get('agents').list()[0].id`。打包版 `dsh-desktop-host/lib/index.js` 自己用 `agents.list()` 只是为了判断"有没有活跃任务"(L144、L167)——它是**单例**进程,这个列表装着**所有**会话。`[0]` 是哪一个是完全不受控的,所以那个 `owner` 完全可能是**另一个会话的 id**。用户看到的"还是其他窗口的侧栏",这就是来源。

## 二、真正的机制:创建面板的通路只看屏幕

DSH 的 `browser.new`(`Ctrl+T`,或启动页的「浏览器」卡片)最终落到:

    ui-sidebar-browser/src/client/index.ts:59-63   openTabFromTarget('browser', target)
    ui-sidebar-right/src/client/service.ts:534     → this.require()
    ui-sidebar-right/src/client/service.ts:727     const sessionId = this.mounted.getSnapshot()

`mounted` 是**外壳此刻显示的那个会话**。所以任何"模拟按键 / 点卡片 / 往地址栏打字"的创建方式,**结构上只能建到人此刻在看的会话**——"在 A 里发指令、切到 B、页面落在 B",是这条通路的定义,不是偶发。

## 三、正规入口本来就在

    ui-sidebar-right/src/client/service.ts:358     openTabIn(sessionId, kind, options)
    打包运行版实测存在:dsh-client-ui-sidebar-right/lib/client.js:6418

它按**指定会话**导航,**完全不读 `mounted`**,而且"reaches any session's store by id … on screen or not"(同文件 L1-35 的设计说明)。这一轮把它变成唯一的创建通路。

## 四、改了什么

**1. 渲染侧:一个按会话工作的面板服务(新增)**

`client.js` 发布 `globalThis.__dshBuiltinBrowser`:

    openPanel(sessionId, url)   有页面就报 guest id;没有就 openTabIn 再等它出现
    panelGuest(sessionId)       只读地报当前 guest

面板按会话 id 在 React fiber 上找(`[class*=_tabStrip]` 上的 `sessionId`),**只在那个子树里**读 `<webview>` 的 `getWebContentsId()`。找不到该会话的侧栏就**具名拒绝**,不去够别人的。

**2. 桥:创建通路换成一次求值**

    ensureSidebar  →  evaluatePanelService(shell, owner, url)
                    →  shell 里执行 __dshBuiltinBrowser.openPanel(sessionId, url)
                    →  拿到该会话自己的 guest,CDP 驱动

**没有点击、没有按键、没有 DOM 查询决定页面去哪**。

**3. 宿主:owner 从"进程"搬到"视图"(架构改正)**

一个插件进程服务**所有**会话,所以 owner 放在 host 上只能是一个会话的 id 施加给全部。现在:

    ElectronBrowserViewHost.createView(owner?)      ← 新增参数,provider 传 label
    DesktopBridgeViewHost.views: Map<viewId, { guest?, owner }>
    releasePage(owner?)                             ← 具名释放,不再关掉别人的页面

`showView` / `releasePage` / `orphaned` 全部随之带上归属。

**4. 删除**

上一轮为"串扰"写的补偿代码整体移除,共 **743 行**:`legacyEnsureSidebar`(Ctrl+T + 点卡片 + 往地址栏打字,517 行)、`ensureTabs`(只数不建的 84 行)、`shellPrepareSidebar`(108 行)、`sidebarState`、宿主侧的 `sidebarOwnership` + `SIDEBAR_OWNERSHIP_PROBE`。桥从 1357 行回到 614 行。

删除而非改名:`legacyEnsureSidebar` 留着就是一个**能手工调用、且必然开错地方**的入口。

## 五、验证

`tests/` 从 222 条到 **230 条,229 通过、0 失败、1 跳过**(平台门控)。`tsc` 干净,两份产物 `node --check` 干净。

新写的守护用例直接盯住这次的机制:

| 用例 | 断言 |
|---|---|
| `opening a panel names the calling conversation and never the on-screen one` | 调 `openTabIn` 且**从不**调 `openTab` |
| `the panel lookup never leaves the calling conversation subtree` | 同一文档里两个会话的侧栏,A 拿不到 B 的 guest |
| `a conversation the shell has not mounted is refused by name, not driven` | 拒绝,**零次**导航 |
| `nothing in the bridge clicks or types into the shell any more` | 全文件无 `card.click()`、无 `Input.dispatchKeyEvent` |
| `two conversations asking in turn are each answered with their own page` | 路由按会话 id,不靠仲裁 |
| `every view of one conversation drives that conversation's one page` | 该载体的语义是"一个会话一个可见页面" |

**违反上一轮假设的用例被改写成守护新机制,而不是删掉**——旧用例记录的是旧通路,那正是现在要防止回归的东西。

## 六、实机验证:机制成立,并且发现了两条只在真机上才看得见的事实

`tsc` 与 230 条测试都是离线的。之后用一条直连桥的探针(`probe-panel.mjs`,只走 socket 协议、不经插件)在**运行中的外壳**上实测,得到三件事。

**① 两条假设都被证实,不需要重启。**

- `exec.agent.id` **就是**渲染侧用来标记侧栏的那个 sessionId:探针用本会话 id 调用时,渲染侧的服务**找到了该会话自己的 store**,并在其中成功放置了面板。
- 插件 client 半边**已经注入到 `sidebarRight`**:它返回的是本文件自己写的裁决,而不是 "the shell's sidebar service is not available"。
- 另外发现:`client.js` 的改动**不必重启外壳**即生效(探针在未重启的进程里就吃到了新代码)。

**② shell 窗口的 debugger 通道不可靠,guest 的可靠 —— 而这不是本轮的改动导致的。**

分层实测:同一个 `op: 'cdp'` 对 guest(页面)秒回,对 shell 窗口(`dsh-app://app/`)则**反复挂起数分钟**,连 `Browser.getVersion` 这种不碰页面 JS 的命令也一样。所以面板通路**不再走 CDP**:shell 只是一个宿主 UI,本轮要它做的只是一次同步求值,改用 `webContents.executeJavaScript` —— 不经 debugger、没有会失效的 attach、没有会丢的回包。`evaluateInPanel`(`showTab`/`closeSidebarBrowser`/`collapseSidebar` 用)一并改掉。**guest 驱动仍用 CDP**,因为驱动一个页面确实需要协议。

顺带修了一个会让桥永久失声的缺陷:`stop()` 不 detach debugger,而 attach 属于 `webContents`、不属于模块;热重载(见下)换掉模块后,新桥看到 `isAttached() === true`,于是跳过自己的 attach,把命令发进一个已经死掉的会话。现在 `start()` 里先把残留的 attach 全部丢掉 —— 刚启动的桥没有任何自己的 attach,所以此刻还挂着的必然是遗留。

**③ 外壳只渲染"当前显示会话"的侧栏 —— 这是 DSH 的行为,不是插件的。**

实测数据:DOM 里只有一个侧栏容器,它的 owner 是**另一个会话**;而本会话的面板被成功放置(公开方法 `tabsIn` 证明 tab 真的进了本会话的 store),只是**没有 DOM**,因此读不回 guest。

```
wanted : session-fe0a980a-…
strips : 1
owners : ["session-279557d6-…"]     ← 只有屏幕上那个会话有 DOM
```

**这条数据同时是最强的正确性证据**:渲染侧看到了**别的**会话的侧栏,没有去动它,而是**具名拒绝**并回报自己找到了什么。**开错地方这件事在结构上已经不可能发生。**

由此得到一条必须写进 README 的行为:**在会话 A 里发出的请求会落在 A 的侧栏;A 若不是屏幕上显示的那个,面板会照建立,但页面要等 A 被显示时才附上**。所以"我在 A 问、随后切到 B,A 的页面仍然只在 A"成立;而"切走之后立刻从 A 里读回页面"做不到 —— 那是外壳不渲染后台会话侧栏的结果。

**④ 会话内成功验收。**

用户切回本会话后,同一条真实链路走通:

    browser_open https://example.com/   →  URL: https://example.com/
                                           Title: Example Domain
                                           [1] link: Learn more
    browser_content (markdown)          →  页面正文(多语言示例文本)

工具层 → provider → 宿主 → 桥 → 渲染侧按会话 id 打开面板 → guest 附着 → CDP 读回,**整条链路成立**,页面落在**发起会话自己的侧栏**里。

而更有价值的是它与前一次的对照:用户切走时,同一次调用得到的是"面板已放置,但页面只能在被显示时附着";用户切回后,同一次调用成功。**两次的差别只有屏幕上是哪个会话,落点没有变**——这正是本轮要建立的性质。

---

# 第四十轮(2026-10-05,桌面端:侧栏多标签、设置保存,以及一次收敛失败的自查)

用户报的三个症状:**设置面板全部点不动**、**第二次打开浏览器报"认不出"**、**不断新建浏览器入口**。

这一轮的特殊之处是:**十三处修复里有四处是我自己在同一次会话中引入的**。因此后半段的方法从"改代码"转向"建立能发现我自己错误的检查",最后才收敛。

## 一、设置面板点不动 —— 三次猜错,第四次是实测

**症状**:桌面端任何开关改了都不生效,退出再进仍是旧值。

**根因**:`sameOrigin` 用 `Origin` 与 `Host` 比对,而外壳从 Electron 自己的 `dsh-app://` 提供 UI、插件路由在 `127.0.0.1:<port>` —— 两者必然不等,每笔写入被 403 拒掉,而面板不显示这个错误。

**三次猜错**:先后假设请求头是 `dsh-app://app`、是 `null`、是缺 `Sec-Fetch-Site`。**全部落空。**

**实测纠正**:加一段临时诊断记录真实请求头,答案是**三个头全空**:

    origin=""  sec-fetch-site=""  referer=""  host="127.0.0.1:19387"

Chromium **不对离开自定义协议的请求附加跨源元数据**。判据改为测"手写客户端不会带的东西":完整的 `user-agent` + `accept-language`。curl 两样都没有、仍写不进去;而伪造它们意味着能直读磁盘上的设置文件 —— 那从来不是真正的边界。

**实测**:`POST /dsh-builtin-browser/settings` → **200**,`channel` 从 `bundled` 变为 `sidebar`,文件 mtime 更新。**此修复不需要重启**(插件是 link: 的,lib 每次进程启动重读)。

## 二、第二次打开:宿主的真实调用形态从未被测过

**实测出的宿主机制(两步)**:

    建「浏览器」标签(Ctrl+T 或标签栏 "+")  ->  标签存在,但【没有】webview
    在该标签里导航                          ->  webview 才出现

而这轮读宿主工具层才发现:**会话的第一次 `browser_open` 到达桥时【没有 url】**,因为打开 view 的命令是 `documentStamp`(走 `Runtime.evaluate`),`Page.navigate` 在它之后。桥在无 url 时只做一件事 —— 探"恢复上次页面"按钮。于是第一次打开实际是**赌侧栏里恰好有一个可恢复的页面**;而我自己早先的验证之所以通过,是因为我总是**直接带着 url** 调用 `ensureSidebar`,那是宿主第二次调用的形态。

## 三、十三处修复

| # | 问题 | 后果 |
|---|---|---|
| 1 | `ensureSidebar` 复用分支无视 owner 台账 | 会话 B 被直接还给 A 的页面 |
| 2 | `list` 返回所有 guest | 能看到别人的页面 |
| 3 | `showTab` 不验 owner | 能把侧栏切到别人的页面上 |
| 4 | `closeSidebarBrowser` 不验 owner | **能关掉别人的页面** |
| 5 | `ensureSidebar` 返回 `created[0]` 而非新建的 guest | 导航被施加到别人的标签;调用方报失败 |
| 6 | `+` 控件没做可见性过滤(页面有两个,一个隐藏) | 点到隐藏元素,什么都不发生 |
| 7 | `guestFor` 从不传 `newTab` | 第二个 view 的重担落到最脆的 `ensureTabs` 上 |
| 8 | `releasePage` / `showView` / `closeSidebarBrowser` 调用点缺 owner(3 处) | **全部静默失效**:什么都没关、什么都没切 |
| 9 | 无 url 时只探"恢复"、不建页面 | 首次打开靠运气 |
| 10 | `newTab` 与无 url 两条路都点卡片 | 一次调用建两个页面 |
| 11 | 有地址栏时仍点卡片 | 又建一个多余页面 |
| 12 | 普通路径用**前缀**匹配启动器卡片 | 命中标签栏上名为「浏览器」的标签,只切标签不建页面 |
| 13 | **`String(await sendCdp(...))?.result?.value`** | 探测函数永远返回 `undefined` → 永远走"点卡片" → **"不断新建"的真正根源** |

写表之后又找到三处,共同点是**都来自"回到早期实测数据重新读"**,而不是继续读代码:

| # | 问题 | 后果 |
|---|---|---|
| 14 | `newTab` 激活的是"名字以「浏览器」开头的最新标签" | 而 Ctrl+T 建的那个叫「开始」(实测的标签栏内容)。于是它激活了一个【旧】标签,地址栏因此可见,下一步便断定"已有页面"并跳过点卡片 —— 新建的引导页标签永远停在引导页 |
| 15 | 无 url 时等满 12 秒(24 轮 × 500ms) | 而 guest 只在【导航】后出现,这次调用不导航 —— 每个会话的第一次 `browser_open` 都白等 12 秒。不是边缘情况:宿主的首个调用(`documentStamp`)本来就无 url |
| 16 | `ensureTabs` 点 `+` 与卡片试图建标签(循环 30 次) | 它建出的标签**永远不会产生 guest**(同上:它不导航),于是等满 18 秒后失败,**并把那个空的「开始」标签留在侧栏里** —— 那正是"不断新建浏览器入口"的另一半:里面什么都没有的入口 |

第 13 处是这一轮最重要的发现:它**通过了 `node --check`、所有权测试、边界测试,以及我自己三次逐行阅读**。发现它靠的不是读代码,而是一个**数点击次数**的 harness —— 这一整个会话的失败模式不是"答错了",是**"答对了太多次"**。

## 四、为了发现自己的错误而建的检查

后半段的工作重心从修 bug 转为建立检查,每条都对应一次**实际犯过的错**,而不是预想的错:

- `bridge-parses` —— 我第四次把反引号写进模板字符串,整个文件不再解析。改用 Node 自己的解析器,外加一条只扫 `expression: \` 到 `})()\` 之间的定点检查(通用扫描器误报十几处,已废弃)。
- `bridge-ownership` —— 5 条,用**进程内加载真实桥文件**(改写 electron import 为 stub)驱动,不必部署。
- `bridge-boundary` —— 4 条,检查"宿主发的 op 桥都有"与"桥设门的 op 调用时都带 owner"。这一条抓出了第 8 处的三处静默失效。
- `bridge-card-clicks` —— 4 条,**数点击次数**。抓到第 13 处。
- `bridge-reply-shape` —— 2 条,扫描"响应被先 String 再取值"这一形状,并验证过它在旧代码上会报出恰好 1 处违规。
- `acceptance-script` —— 3 条,证明验收脚本**能失败**。永远不会失败的检查器是最坏的浪费。
- `session-invariants` —— 7 条,把这一轮建立的全部不变量从代码里重新推导一遍。

## 五、收敛判定

十轮静态自查之后,结论由**不变量**给出而非"看起来对了":

    七条不变量全部成立 → 静态层面没有更多可提取的事实，剩下的未知只有运行中的实例

因此重启前的最后一件工作是 `tools/accept-desktop.mjs`:**八项检查,一条命令**,脚本自身已用三个假桥端点验证过"正确时通过、错误时失败"。

**一个没有采纳的方向(记录以免重复)**:曾尝试在进程内模拟完整流程 —— 让 harness 模拟外壳的行为
(Ctrl+T 产生「开始」标签、点卡片把它变成「浏览器」标签、导航后才产生 guest),从而不必重启就能验证。
实测发现:桥发出的第一个页面脚本就是 `shellPrepareSidebar`,而它自己负责找地址栏、点卡片、发 Ctrl+T,
调用方必须精确回答它返回的每个 verdict(`FOCUSED` / `CLICKED_LAUNCHER` / `SENT_CTRL_T` / `NO_ADDRESS_BAR`)。
这意味着模拟器要携带"桥的页面脚本长什么样"这一知识,而**每次改桥都会让它悄悄失效** —— 一个过期的模拟器
比没有更糟:它会报告流程正常而真实外壳行为不同。因此保留现有两层(分支级 harness + 真机 10 项验收),
不做中间层。
## 六、教训

**十三处里有四处是我自己引入的。** 后半段每次改动的期望收益都在下降,而"再读一遍代码"已经证明抓不到第 13 处那类错误。真正有效的是:**把问题从"这对不对"换成"这发生了多少次"。**

---

---

# 第三十八轮(2026-10-05,桌面端:设置面板、自动打开、多标签、issue #25)

一轮端到端的桌面端故障排查。**全部结论都来自运行中的实例**(探针日志、boot manifest、combo 响应、真实请求头),而不是读代码推断 —— 这一点很关键,因为本轮**三次静态推断都是错的**,最后都是实测纠正的。

## 一、设置面板在桌面端根本存不进去(所有开关都点不动)

**症状**:桌面端设置面板里任何开关点了都"没反应",退出再进仍是旧值。web 端正常。

**根因**:sameOrigin 用 Origin 与 Host 比对,而桌面外壳从 Electron 自己的 dsh-app:// 协议提供 UI、插件路由在 127.0.0.1:<port> —— 两者**必然不等**,每笔写入都被 403 拒掉,而面板不显示这个错误。

**三次猜错**:先后假设请求头是 dsh-app://app(加白名单)、是 null(加 referer 兜底)、是缺 Sec-Fetch-Site(调整顺序)。**全部落空。**

**实测纠正**:加了一段临时诊断记录真实请求头,答案是**三个头全空**:

    origin=""  sec-fetch-site=""  referer=""  host="127.0.0.1:19387"

Chromium **不对离开自定义协议的请求附加跨源元数据**。判据因此改为测"手写客户端不会带的东西":完整的 user-agent + accept-language。curl 两样都没有、仍写不进去;而伪造它们意味着能直读磁盘上的设置文件 —— 那从来不是真正的边界。

**实测**:POST /dsh-builtin-browser/settings → **200**,channel 从 bundled 变为 sidebar,文件 mtime 更新。

## 二、同一会话只能有一个浏览器页面

**实测出的宿主机制(两步)**:

    建「浏览器」标签(Ctrl+T 或标签栏 "+")  ->  标签存在,但【没有】webview
    在该标签里导航                          ->  webview 才出现

桥一直假设"建标签 = 有 webview",于是第二个标签永远等不到 guest。browser_open 之所以一直正常,是因为**它导航了** —— 那个不对称就是全部原因。

**修法**:ensureSidebar 新增 newTab,发**真实 Ctrl+T**(宿主自己注册的 browser.new;合成 DOM 事件到不了快捷键表,必须走 CDP Input 域)→ 激活最新标签 → 走原有地址栏路线导航它。

**实测**:一个会话、两个页面、全自动、只开两个,各自可操作(标题 / 正文 / 执行 JS / 截图)。

## 三、issue #25(隐藏 input 被当成地址栏)

报告者的诊断准确:**页面同时存在隐藏的 URL 输入框**,而桥取"最后一个匹配项"可能命中它,提交后得到 TYPED_ONLY、guest 从不创建。三处地址栏查找统一改为**可见性过滤 + 精确 placeholder 优先**。

## 四、自动打开(不再需要人工先开面板)

- 启动器卡片的正则**匹配不上真实文本** —— 卡片内容是「浏览器浏览网页Ctrl+T」,而规则要求整串等于「浏览器」。
- 随后改前缀匹配,**又**会命中标签栏上名为「浏览器」的标签(点它只是切标签)。最终判据:同时含标题与副标题、且长度受限。
- 调用方在"已请求打开"后不等待面板构建,立即找地址栏必然失败。改为轮询。

## 五、本轮引入并修掉的两个回归(如实记录)

- **ensureTabs 的每轮重试里放了一次点击** —— 而点击本身就是创建标签,于是 30 轮 = 十几个浏览器。改为**每次调用最多点一次**,循环只等待与重读 DOM。
- **用 PowerShell 改源码引入 BOM**(第二次)与**中文乱码**。源码编辑一律改用 Node 或编辑器工具。

## 六、两端差异清单(结论:只有装载层)

服务侧两端加载**同一个包**(都 link: 到本仓库),工具集不可能不同;桥的 7 个 op 与插件调用面**完全对齐**;dsh-client-modules 两端 md5 相同。**唯一差异在 package.json 的两个缺陷**(BOM 让 JSON.parse 失败、三个 inject 包缺 peer),已修。

---

---

# 第三十七轮(2026-10-04,架构重构 + 一份外部审查的落实)

**未 bump 版本** —— 这些改动随下一次发布生效。

一份独立审查外加一次架构评审,共同得出一个结论:**这个仓库最需要改的不是"大",是同一份事实在四处手抄**。两个已发布的 bug 都出自这个机制 —— `browser_a11y` 的 `selector` 与 `browser_screenshot` 的 `width`/`height`,都是 provider 算了、schema 声明了、而工具层的**手写白名单**把它丢了。两次全套测试都是绿的,因为**没有一个测试真的跑过一个工具**。

## 一、字段集:一处声明,两端同源

- 新增 `src/tool-browser/element-fields.ts`:元素与节点的字段表、由它导出的 item schema、以及 `projectElement`/`projectNode` 投影。schema 与投影从此同源,"漏一个静默丢数据、多一个整包被拒"在结构上不再可能。
- 类型上踩过一个坑并如实记下:`defineTool` 校验的是自己的 `ValueSchemaSpec`,`Record<string, unknown>` 太宽、`as const` 也救不了索引签名。最终**字面量承担类型、测试守护一致性**。
- `browser_snapshot` 的 schema 也切过来了 —— 之前的重构只做了 `browser_open` 那一半。
- `BrowserA11yNode.value` 的契约由 `string | null` 改为 `string?`:provider 产出 `null` 表示"不适用",而投影会丢掉它,两者说的是同一件事。
- 新增 `tests/element-fields.test.mjs`(7 条):schema ⟷ 表**双向相等**、投影携带全部声明字段、投影**丢弃未声明字段**、required 一致,以及**遍历全部 34 个注册工具**断言"schema 要求的字段工具确实产出"。

## 二、页面脚本:安全网从 4/16 变成全覆盖

- 原 `script-syntax.test.mjs` 靠"驱动某个行为"来捕获脚本,**最多覆盖 16 段里的 4 段** —— 虚拟光标、下载、bridge 的脚本从未被解析过。
- 新增 `tests/page-scripts-parse.test.mjs`:直接扫描源码,覆盖 provider、`host-main` 的工具栏与下载、`virtual-cursor`、以及 sidebar bridge 的脚本。
- 写它时一度以为发现了语法错误,实际是**抽取器**没做模板转义解码:源码里 `/recaptcha\\/api|.../i` 的 `\\/` 在模板求值时变成 `\/`,保留双反斜杠会让正则提前结束、把后面的内容读成 flags。这条教训写进了测试注释。

## 三、自托管载体的两个真 bug

- **`materializeOnce` 的"失败即重置"是死代码**:存进去的是**派生 promise**,而 catch 里比较的是**原始 promise**,永远为假。于是子进程活着但不应答这类失败(不是 `HostGoneError`,`withRecovery` 不兜)会**永久毒死该句柄**,注释承诺的"重试"不可达。
- **`fail()` 误清 `kill()` 的 500ms 兜底刀**:socket 死 ≠ 子进程死,而刀存在的唯一理由正是子进程不理会 socket 关闭。清掉它意味着 dispose 后进程/窗口泄漏、继续占着 profile。现在只在观察到的退出与释放路径上清。

## 四、seam 不再说谎

- 四个能力从**结构性强转**提升为接口声明:handle 的 `download`/`flushAuth`/`restoreAuth`/`capture`,以及宿主的 `notifyUserActionError`。强转对编译器什么都不说,照着接口实现的新宿主会得到静默 no-op。
- 顺带把 issue #16 的现场收进契约:那次未绑定调用让 `this` 为 undefined,宿主第一条语句抛错、异常逃出 async catch 变成 unhandled rejection,**整个 DSH 进程退出**。
- `capture` 的契约里补上尺寸 —— 那是 `browser_screenshot` 的 schema 声明过的,而 seam 从来只有 `{base64, mime}`。
- 删掉 8 个只为满足接口而存在的空方法,以及 2 个全仓无调用点的宿主级 `focus()`。接口成员全是 `?` 可选,provider 全部 `?.()` 调用,这是纯减法。

## 五、截图尺寸:native 路径终于也有

审查指出 `2a8e52e`("a scaled screenshot reports its size")**只修了 CDP 载体那一半**:schema 与 execute 都做了,但**原生 `capturePage` 路径没把尺寸传回**,而 `RemoteView.capture` 的契约只有 `{base64, mime}` —— 于是**默认的自托管载体上 `width`/`height` 永远缺席**。现在 child 侧在下采样之后记录尺寸并回报,provider 的 `capture()` 类型、`screenshot()` 返回类型与 native 分支全部接通。

## 六、设置与存储

- **`section()` 不再对"整节手误"fail-open**:`"actions": false`、`null`、一个字符串都会被当成"缺席",于是每个 gate 取**放行的默认值** —— 与它自己"不可读的开关必须解析为 OFF"的教义相反。现在区分"缺席"(取默认)与"存在但非对象"(拒绝)。
- **`history.maxEntries`/`maxAgeDays` 不再是死旋钮**:它们被解析、被持久化,却从不传给 `HistoryStore`,`entry.ts` 也不传。改开关有效、改数字无效。现在读取器把当前值传给 `updateLimits()`。

## 七、系统浏览器载体

- **`'exited'` 的报错不再把任意退出码都解释成"移交给了占着 profile 的实例"** —— 那句解释只对 code 0 成立,而对崩溃码它会把人引向一个不存在的残留进程。
- **轮询同时看 `signalCode`**:被信号杀死的浏览器从不设置 `exitCode`,只查它是让一次秒死拖满 30 秒、最后报成"did not expose CDP"。
- **端口探活的 `fetch` 加上 `AbortSignal`**:环回请求挂住会越过启动 deadline,因为循环只在迭代之间复查。

## 八、RPC 词汇表

- 新增 `src/browser-electron/rpc-ops.ts`:子端 switch 与父端发送的 op 名从此有了一份清单,并有测试**读两侧源码**断言一致。这类"改一处要记得改另一处"的缺口已经咬过一次 —— `noteStartFailure` 里那个恒为真的去重比较,让一个专门让静默失败可见的日志行**从未写过**。
- 该测试当场抓到清单里两个我凭印象写下的 op(`release`/`collapse`)子端并不处理。

## 九、这一轮自己犯的错(如实记下)

- 用脚本把 4 处"成对清空"替换成 `forgetBrowserState()` 时,**把方法自己体内的两行也替换了**,于是它调用自己 → 无限递归 → 两个测试挂起。编译器看不见(递归是合法的),是测试跑不动才暴露的。
- CHANGELOG 的插入脚本把内容放在模板字符串里,而内容含有反引号(`\`browser_a11y\``),导致脚本自身语法错误。
- 这两条都属于同一个模式:**大段自动替换时要确认替换范围,写完立刻跑一遍**。

---

# 第三十六轮(2026-10-04,一轮外部审计的落实)

**随 0.4.2 发布**(第三十二~三十六轮合并)。一份外部审计给了 8 条带行号与证据链的指控,逐条用代码核实
后分三批修完。其中 **3 条我核实后不同意**,另有 1 条定性有误,都写在第五节 —— 审计的价值在于它逼着人
去看代码,不在于它的每一条结论都对。

### 一、存储与设置:读不透的东西不该等于"全部放开"

- **设置读取从 fail-open 改成 fail-closed**:文件**存在但读不懂**(JSON 损坏、写到一半、权限读不到)时,
  四个门控开关(`credentials.allowRead` 与三个动作开关)一律按**关**;其余设置取默认值。"文件不存在"
  (首次运行)仍按默认值 —— 这两件事不是同一个陈述,而原先都落到同一份全开的默认值上。
- **门控字段的类型错误按 OFF**:`bool(value, fallback)` 原先只认真布尔,其余一律回落 fallback(对这些
  开关就是 `true`),于是 `"false"` 字符串、被截断的 `null`、数字 `1` 全都读成**开**。新增 `gate()`
  区分"缺失"(取默认)与"存在但不对"(拒绝)。
- **`history.jsonl` 的整文件重写改用原子写**:原先 `writeFileSync` 先截断,进程被 TerminateProcess
  (而 Windows 上浏览器宿主正是这么被杀的)就留下半截文件;而读取端丢弃的是**半截尾部**,撕裂点之后
  的内容全丢。现在复用设置那套"写临时文件 + rename"的提交点。
- **`contentMaxChars` 重新生效**:它曾是 `?? 100_000` 的单一上限,按格式分档(html/json 50k、其余 20k)
  之后**赋值却无人读取**,连注释都写着 "No longer read"。配置项静默失效比没有这个旋钮更糟 —— 那是一个
  操作者的决定悄悄落空。现在"不设"取分档默认、"设了"就是操作者的意思,而调用方的 `maxChars` 仍然
  优先级最高。

### 二、生命周期:先请它退出,再杀它

`kill()` 的顺序反了。旧注释声称子进程的退出路径 "closes its window and flushes the profile",所以抢先
杀它才是风险 —— 这句**两半都错**:那条路径走的是 `app.exit(0)`,跳过 before-quit/will-quit 且**不**
冲刷 Chromium 的 profile 写入器;而 Windows 上 `child.kill()` 就是 TerminateProcess,子进程连一个
handler 都来不及跑。于是它"保护"的那条优雅路径从未开始,而 profile 在**每一次** dispose 都没落盘 ——
刚登录过的会话尤其如此。

现在先关 socket(那才是子进程真正处理的信号,它的 close 监听器去 quit),给一段 grace 期,仍活着才强杀。
定时器**故意不 unref**:父进程得活到能执行升级动作,否则"兜底"会随进程一起消失;它在 `fail()` 里被清掉,
所以一次普通的退出不会让事件循环白等一个已经没有目标的 kill。子进程侧也不再 `app.exit(0)`,改成
`app.quit()` 加五秒强制退出兜底。

### 三、可用性:看得见、等得到,却点不到

快照与 `waitFor` 会进 shadow root 与同源 iframe,而 click/type/setValue/fill 的目标解析只看顶层
`document`。模型刚拿到引用的元素因此回答 "not found" —— 读起来像页面过期,实际是定位缺口。两个解析
脚本现在都收集页面的全部根(与快照同一套形状),CSS 分支仍先对顶层 `document` 解析一次,好让"选择器
写错了"继续被当作参数错误而不是"还没出现"。脚本是字符串,编译器看不到,所以新增了一个守卫:驱动
provider 捕获它发出的每个脚本并逐个编译。

Windows 上补了 `%LOCALAPPDATA%` 的用户级安装位置(Chrome 的安装器在无法写 Program Files 时就装在那里,
而这是非管理员安装的常见情形),并把 "exited immediately (exit code 0)" 的文案从"路径不是可运行浏览器"
改成它真正的含义:浏览器把请求交给了已占用该 profile 的实例然后退出。

### 四、两处会静默破坏他人工作的地方

- `tools/install-web-plugin.mjs` 会把 registry 版本号直接写进 profile 的依赖,**覆盖 `link:` 钉版** ——
  那等于把开发者的工作树悄悄换成发布版,而这恰好是"我要求装一个发布版"时最不该发生的事。现在拒绝并
  指明要改哪个文件。
- adopt 失败的回滚路径没有 dispose 那个半成品 host(它可能已持有 socket、监听器或子进程)。现在先
  dispose,再注册自托管的兜底。另外侧栏桥的发现从"启动时一次"改成有限重试: `dsh web` 常在外壳之前
  启动,桥一秒后才起来就永远不会被 adopt。

### 五、核实后不同意的三条

- **"`type()` 不聚焦目标视图"**:`type()` 在页面里执行 `el.focus()`,而它用的 `Input.insertText` 正是
  插入到**页面焦点元素**;需要**视图级**聚焦的是 `key()`(`Input.dispatchKeyEvent`),而它**已经**调了
  `focusView`。两者需求不同,不是漏改。
- **"缺 `window-all-closed` / `before-quit`"**:grep 为 0 不等于行为欠缺 —— Electron 的默认行为本来就是
  "所有窗口关闭即退出"。
- **"需要 `requestSingleInstanceLock` 修孤儿"**:那会**破坏**正常重启(旧实例还在时新实例被拒),而孤儿
  本身会自愈 —— 父进程一死 OS 立刻关掉 socket,子进程据此退出。
- 另有报告把 `contentMaxChars` 说成"schema 里承诺却没人读的参数":schema 里的 `maxChars` **是**接上的,
  死的是**插件配置字段**。

### 六、未做的一条(明确搁置)

桌面侧栏桥的 TOCTOU(`guestFor()` 先查后建)与 `releasePage` 按**标题**关标签页(同名标签会被误关)属实,
但桥当前在本机不可用(两个补丁器互相覆盖 `main.js`),改它的 API 无法验证,反而增加风险。搁置,不做。

---
# 第三十五轮(2026-10-03,DSH 0.2.1 适配)

**当时仍未 bump 版本,最终随 `0.4.2` 一起发布**(与第三十二轮同)。宿主升到 **0.2.1-alpha.1**(相对 `0.2.0-rc.2`
有 **266 个提交**),所以把插件依赖的宿主 API 面逐项重核了一遍 —— 版本范围写在 `package.json` 里
只是**声明**,不是证据。

> 第三十三轮(系统浏览器载体的崩溃恢复)与第三十四轮(操作者级动作开关)的明细**当时**只在 README 的
> 更新记录表里。两节此后都已回填进本文件 —— 第三十三轮在下方,第三十四轮紧随其后。

### 一、核对结果:形状全部未变

- **`cordis`**(vendor 4.0.5-alpha.1):`Context` 与 `Service` 都在;插件用的 `ctx.effect`(含 generator
  形式)、`ctx.get(name)`、`ctx.on` 语义未变。
- **`@deepseek-ai/dsh-tools`**:`defineTool` 仍在,`DefineToolOptions` 的字段逐个比对 —— `name` /
  `description` / `parameters` / `output.schema` / `output.render` / `timeoutMs` /
  `isConcurrencySafe` / `execute` 与插件传入的写法**完全一致**;**参数规格的语义也没变**
  ("per-property parameter schema compiled to an implicit open object root")。
- **`@deepseek-ai/dsh-system-prompt`**:`ctx.systemPrompt.section(spec)` 签名未变。
- **`@deepseek-ai/dsh-llm`**:`HarnessError` 仍是可继承的错误类。
- **`@deepseek-ai/schemastery`**(vendor 3.18.5-alpha.1):默认导出仍是 schema 构造器。
- **客户端侧**:`ctx.slots.inject('settings.section', …)` 与 `ctx.slots.register({ name, id, order, label,
  locale, inject }, Component)` 的形状,与 DSH 0.2.1 自带的客户端插件(`ui-agent-preset`、
  `ui-settings-account`)**逐字一致**;`ctx.locale.register(NS, { zh, en })` 与 `ctx.locale.bind(NS)` 同理。
- `ctx.browser` **是插件自己提供的服务**(`dsh-builtin-browser/browser` 那一行),不依赖宿主 —— 这一点
  值得写下来,因为 DSH 0.2.1 新增了自己的 `ctx.browserUse` 具名槽,两者并存、互不干扰。

### 二、真机验证:新增 `scripts/verify-host-compat.mjs`

把这次的一次性核对沉淀成可复跑的探针:它用某个 profile 里**真实安装**的 `@deepseek-ai/*` 包组装一个
宿主(profile 的 `package.json` 作为解析根,因此 link 依赖与运行时一致),加载插件的**编译产物**,
经宿主自己的 `defineTool` 注册工具,再用一个假 provider 真调 `browser_session` 与 `browser_a11y`。

在 `0.2.1-alpha.1` 上实测:**全部通过** —— 34 个工具注册成功、每个工具定义都带合法的 JSON Schema 与
输出契约、`browser_session` 返回会话、`browser_a11y` 渲染出 `{#id}` 引用选择器。它不覆盖浏览器真正
启动(这里没有 Electron),也不覆盖面板在真实会话里渲染。

无法解析到 profile 时,探针明确报告"跑不了"并**以 0 退出**:探不到的宿主不等于"不兼容",为此让 CI
变红是在报告错误的东西。

### 三、两处声明层面的处理

- `dsh.compatibility.dshReleases` 记入 **`0.2.1-alpha.1` = compatible**(这是实测记录,精确版本白名单)。
- **没有**给 `peerDependencies` / `compatibility.dsh` 的范围打补丁。原因值得记下:范围
  `>=0.1.1-rc.2 <0.3.0` 在 **semver 默认语义**下**不匹配任何**带预发布标签的版本 —— 规范如此,
  预发布只被"同一 major.minor.patch 元组"的比较器允许,因此 `0.2.1-alpha.1` 需要一条
  `>=0.2.1-alpha.1` 这样的分支才认。而 DSH 自己判定插件兼容性用的是 `includePrerelease: true`
  (`packages/boot/app-boot/src/plugin-compatibility.ts:77`),在这些宿主上**本来就通过**。加那种分支是
  "按元组打补丁":DSH 每出一条新的预发布线就要再加一段,还会让人以为范围已经覆盖所有预发布。
  实测确认 `0.2.1-alpha.1` 能在这个宿主上加载运行,所以声明保持原样,把语义写进 README 说明。

---
# 第三十二轮(2026-10-03,输出成本审计与一次独立验证)

**当时仍未 bump 版本,最终随 `0.4.2` 一起发布**。前一半来自一轮"每次调用都在付的输出成本"审计
(按实测字符数量化),后一半来自一次独立验证——**验证者把修复改回旧代码后测试仍然全绿**,因此
下面多数条目同时补上了能真正失败的覆盖。

### 一、每次调用的输出成本

- **`browser_a11y`**:默认节点数 **500 → 150**(真实页面一律顶到上限,实测 38 953 字符 = 一次调用
  10k~13k token;要更多请显式传 `maxNodes`);缩进 **两个空格 → 一个空格**每层(占实测输出的
  19.7%);`states=[…]` **省略字面量 `enabled`**(`unchecked`、`collapsed` 等仍会打印)——500 个节点里有 405 个状态本来就是 `enabled`,那 22% 的
  输出零信息量,现在**没有 `states=` 就是 enabled**;结果里每个节点带 `{#id}` / `{[name=x]}` 引用
  选择器(见下条);结尾那句重复工具描述的提示改为短句 `(no coords; pass coords: true)`。
- **`browser_snapshot` 与 `browser_a11y` 现在给出可引用的选择器**:页面脚本一直为每个元素算了稳定
  选择器,工具层却把它丢掉,而三个定位工具只接受 css/text/xpath —— 模型看到 `[7] button: Submit`
  却无从引用,只能猜文本或退回截图坐标。现在元素有 `id` 或 `name` 时打印 `{#id}` / `{[name=x]}`,
  并**在每个输出 schema 里声明该字段**(`additionalProperties: false` 下,字段不在 schema 里会让
  整个结果在校验时被拒 —— 这就是它第一次真实调用时暴露出来的方式)。
- **`browser_content` 按格式设上限**:原先是一个 100 000 字符的平值(HTML 25k~33k token,而同样的
  数字对纯文本根本不构成上限) → 改为 **html 50 000、json 50 000,其余 20 000**,单次调用
  `maxChars` 可覆盖;截断提示同时说明如何收窄(光写 `(truncated)` 只会换来一次更贵的盲目重试)。
  **`json` 不再返回 `{}`**:对 DOM 节点做 `JSON.stringify` 什么也序列化不出来(属性都在原型链上),
  每个元素都得到同一个空对象,调用方读成"这页没有结构化数据"再换选择器重试一轮 → 现在返回
  `{"html": …, "tag": …}`。
- **`browser_scrape` 结果改紧凑 JSON**:两空格缩进对模型没有信息量,却占实测 39 559 字符里的一成
  以上;条目数仍在最前面。
- **`browser_history` 有了便宜用法**:它把调用方自己刚发出的参数原样回显(200 条操作实测 18 162
  字符,且随会话增长)→ 现在默认只展示**最近 20 条**且不含参数,**首行先给总条数**免得把尾部当成
  全部,要细节时传 `verbose: true`(该参数此前**声明了却没人读**,提示也跟着只在有用时才出现)。
- **`browser_execute` 的返回值上限 50 000 字符**:它原先完全没有上限,`document.body.outerHTML`
  实测 157 350 字符(一次调用 39k~52k token);截断时写明"截断于 50 000 / 实际 N 字符",避免调用方
  把截断值当成真实长度。
- **`browser_visited` 每行不再背一个会话 UUID**:30 条实测 5 319 字符里有 1 140 是那个几乎不变的
  36 位 id → 只在**会话变化时**打印一次并取 8 位前缀,时间戳去掉秒与时区(精确到分钟)。

### 二、一次独立验证(它把修复改回去,测试还是绿的)

- **`browser_visited` 曾经输出空行**:会话标记那次改动把 map 回调的 `return` 一起删掉了,
  `join('\n')` 只产出换行——URL、标题、时间戳全没了,而且没有任何测试会发现。`return` 已补回。
- **"连接卡住"必须能被判定**:只在 `!client.isAlive()` 时丢弃客户端的设计有个洞——浏览器只是
  **不再回答**时 socket 仍然是 OPEN 的,于是客户端被永久缓存,`ensureClient()` 认为它可用,之后每次
  调用都各自等满超时直到重启 DSH(这正是原始报告描述的形态)。现在的判定是"**没有应答**"
  (超时、socket 已死)与"socket 已关闭"都丢弃,而**CDP 协议错误仍然保留连接**,因为那时浏览器答了。
  独立验证者用一个"完成握手之后什么都不回"的假 CDP 服务器复现了这一条。
- 同一次验证还证明:改用例之前,H1~H3 的任何一条被改回旧代码,**测试都还是绿的**——所以这一轮
  的测试是重新做的,而不是"相信已经覆盖"。

### 三、其余修复

- **设置写入改为原子替换**:写同目录的**唯一临时文件**再 `rename` 覆盖(rename 是提交点,读者只会
  看到旧文档或新文档,不会是半份);`writeFileSync` 直接写目标会**原地截断**,崩溃/磁盘满/杀毒锁
  都能留下半个 JSON,而读者把解析失败按默认值处理 —— 那会静默把 `credentials.allowRead`、
  `cookies.persist`、`browser.channel` 一起翻回默认。临时文件带 pid + 随机后缀,两个写者不会互相
  覆盖;失败时只清理临时文件,目标文件保持原样,并且**不再把新值发布为缓存**(否则下次读取会静默
  回退成旧值)。
- **设置缓存先返回、再读文件**:`get()` 原先先读完整个设置文件、再比较 mtime,于是缓存什么都没省下
  —— 每次调用都在事件循环上同步读一遍整个文件然后丢掉。现在只有一次 `stat`,mtime 变了才读。
- **浏览历史不再每次导航重写整个文件**:prune 的判据写反了(问的是"文件是否超过上限",而一旦到达
  上限它就永远为真),于是 5001 条之后**每次导航都重写 648 KB 的整个文件**(实测 17.5~20.6ms 一次,
  9.9ms 一次导航,28.6% 的导航在付这个成本)。现在按重写后推进的水位线判断,成本按"余量"付一次而
  不是每次;另加一个"距上次重写追加了多少条"的计数,让"无事可做"的那条路径退化成一次比较而不是
  读 + 解析整个文件。
- **`browser_content` 的页内脚本曾经整体语法错误**:一个裸赋值夹在 `else if` 与 `else` 之间,IIFE
  直接抛 `SyntaxError`,**四种格式全坏**;套件里没人调用 `content()`,`tsc` 也看不进模板字符串。
  `else if (fmt === 'json')` 分支已恢复,并且页内脚本现在会从编译产物里抽出来在 `vm` 里真跑四种
  格式。
- 其他:`click`/`type`/`key` 派发到 `present()` 屏障**返回的那个 view**,view 换了就明确失败
  (`BROWSER_VIEW_CHANGED`)而不是把为 A 页算出的坐标发给 B 页;`fill` 的 `kind` 默认为 null(不做
  过滤),文本类接受 `TEXTAREA` 与 contenteditable;截图的 MIME 跟随实际请求的格式(JPEG 曾被说成
  PNG);`savePath` 的大小写折叠只在 Windows 上做、等于 `downloadDir` 自身时拒绝;`target.index`
  两层都校验;`browser_wait` 钳到工具预算以内(超预算的参数原先会让整个调用中断,连文档承诺的
  `{ready:false}` 判词都拿不到);`browser_fill` 超过 200 个字段直接拒绝并建议分批;
  `bridge-connection` 真正按请求 id 关联应答(此前发的 id 没被回传,超时请求的迟到应答会交给队列里
  的下一个调用 —— 那是"点击报成功、payload 是别人的"这类静默错误);`tools/install-web-plugin.mjs`
  在**先确认修得回来**之前不再动 profile。

**测试**:132 → **134**。

# 第三十三轮(2026-10-03,系统浏览器载体:崩溃之后真的能用)

**当时仍未 bump 版本**:`package.json` 与 tag 当时都还是 `0.4.1`,以下内容最终随 `0.4.2` 发布。

0.4.1 修的是"进程死了要重连",这一轮修的是**重连之后能不能用**,以及**不要把慢页面当成死浏览器**。

### 一、重连之后确实可用(H1~H3 的收尾)

- **一个命令失败不再拆掉整条连接**:CDP 协议错误意味着浏览器**答了并拒绝**这一条命令,连接是健康的。
  以前 `sendCommand` 把 `client.send` 包在同一个 `try` 里,于是"人类关了标签页(`session not found`)、
  导航把执行上下文换掉、选择器没解析成功"这类普通失败都会关掉浏览器级 WebSocket。
- **重启后清掉的是会话映射,不只是缓存里的连接与子进程**:退出监听原先只清 `client`/`child`,
  `views`/`sessions` 留着,于是新的浏览器收到的每条命令都带着**上一个进程发放的 session id** ——
  这正是上报的"重启之后每条调用都失败、永不恢复"的成因。另外,主动 `kill` 旧进程再 spawn 的那条路
  会在旧 child 的 `exit` 触发前就改写 `this.child`,那个监听器因此**提前返回、什么也没清**:现在
  放弃一个 child 时直接清客户端与两个映射表。
- **同一份 `--user-data-dir` 不会再拉起第二个浏览器**:旧子进程先被 kill,spawn 失败（如 `.cmd` 在
  Windows 上被拒）**同步抛出并说明原因**,而不是逃出 `start()`。
- **回归测试不再恒为绿**:上一版那份测试用的桩是 `.cmd`,Node 拒绝 spawn(EINVAL,同步)——
  三个断言恰好都能被一次 spawn 失败满足,CI 一直是绿的而退出处理一次都没跑。换成真能说 CDP 的
  夹具后,测试走完"写端口文件 → 连接 → 发放 session → 浏览器死亡 → 新端口新 session 的替代进程上线"
  全链路,断言是正向的。

### 二、慢页面不是死浏览器

以错误**文本**判断连接死活,两个方向都会错:外层调用常常只有 5s(等待轮询)或 15s(滚动/定位),
而内层 `CdpClient` 是写死的 30s,所以外层先失败、内层计时器 15~25 秒后才在这个 catch 里触发 ——
**一次慢页面就杀掉浏览器**,人打开的标签与填到一半的表单一起消失(比它要修的"连接被丢弃"更糟)。
状态现在是三态:

- **socket 已关闭** → 丢弃(浏览器确实没了);
- **有应答但拒绝** → 保留(一条命令失败,连接健康);
- **没有应答** → 标记为**存疑**,下一次调用先用 `Browser.getVersion` 探一次,答得上就继续用。

另外,失败的 catch 原先关的是 `this.client` **字段**(在判过本地变量之后),并发下这个字段可能已经是
别的调用刚发布的健康连接 —— 现在只动**本次调用实际用的那个客户端**。

### 三、启动链路的两个竞态

- **kill 之后要等它真的死**:`kill()` 只负责发信号,Windows 上是异步的 `TerminateProcess`,进程可能
  还占着这个 profile 的单例锁 —— 立刻 spawn 会让新进程把命令行交给旧实例然后自己退出,而那个退出
  被报成"检查这个路径是不是可运行的浏览器",**把代码自己制造的竞态怪到用户安装上**。现在**最多等
  3 秒**它的退出事件,拒绝死的进程也不会挂住调用。
- **只认本次启动写下的端口**:`DevToolsActivePort` 从不清除也从不判新旧,而**被杀掉的浏览器没有机会
  清理它**,于是第一次重启之后那份文件描述的一直是**上一个**浏览器;如果那个端口现在属于别的
  Chromium、或者一个 `node --inspect`,宿主会连上去、发布一个不属于自己的客户端,`dispose()` 永远
  杀不掉它。现在 spawn 前先删掉该文件,且**只接受写入时间晚于本次 spawn 的**那一份。

### 四、cookie 导出的作用域(两次修复才真正做到)

- 第一次的写法**无效**:它给 `Storage.getCookies` 传 `urls`,而那个方法只认 `browserContextId`,
  浏览器照旧返回整个 jar,注释却声称做了过滤(`urls` 属于 `Network.getCookies`);更糟的是**页面 URL
  取不到时会退化成不过滤的读**,错误路径反而要得比正常路径更多。现在 CDP 走 `Network.getCookies`,
  自托管侧栏按 view 自己的 URL 过滤,**两侧在范围未知时一律拒绝**,而不是放宽。
- **`browser_auth` 不再是只读工具**:它在 `flush` 时读、在 `restore` 时**向任意域写** cookie
  (没有域白名单,正是会话固定攻击的原语),所以它和别的动作一样受 `browser_restrict` 白名单管辖;
  只豁免 `flush` 挡不住 `restore`。
- **恢复的条数反映真的提交了多少**:`Storage.setCookies` 没有返回值,`result.cookies` 永远是
  `undefined`,计数恒为 0 —— 工具报"Restored 0 cookies."并带成功状态,cookie 其实已经写进去了,
  读起来像失败。同时,无法构成有效 URL 的 cookie 会被**过滤掉并报出丢弃条数**,不再让一条坏数据
  使整批失败。
- 自托管侧的 `cookies.get` / `cookies.set`(后者每条 cookie 一次)与下载的 `Runtime.evaluate`
  都套上了同一套 `COMMAND_TIMEOUT_MS`:这些无上限的 await 会让串行操作队列永久停在那一条上——
  窗口活着、进程活着、之后每个 `browser_*` 都超时,直到重启 DSH。这一轮补齐了先前提交声称做完
  却只做了一半的三条。

**测试**:134/134(与 0.4.1 的 132 相比,新增的是"浏览器真的能被替换"那份夹具与重启用例)。

# 第三十四轮(2026-10-03,操作者级动作开关)

**当时仍未 bump 版本,最终随 `0.4.2` 一起发布。**

> 本节按 README 的更新记录表回填,并逐条对照 `src/` 核实。它当时只进了 README 那张表,没有进本文件 ——
> CHANGELOG 是"每轮都记"的地方,缺的这一段现在补上,不假装它一直在。

`browser_restrict` 是**模型自己**的软护栏:它由模型设定,也由模型解除。所以"别让 agent 在页面里执行
脚本""别让它往磁盘写文件"这类要求,此前**没有任何东西能满足** —— 模型可以把自己的白名单撤掉。这一轮
补上真正由**操作者**持有的那一层。

### 一、设置页新增「Agent 能做什么」

三个开关,与设置文档的 `actions` 段一一对应(`src/browser-electron/settings-store.ts`):

- **执行页面脚本** → `actions.allowExecute`,关闭即拒绝 `browser_execute`(`BROWSER_EXECUTE_DISABLED`);
- **下载文件到磁盘** → `actions.allowDownload`,关闭即拒绝 `browser_download`(`BROWSER_DOWNLOAD_DISABLED`);
- **写入登录状态** → `actions.allowCredentialWrite`,关闭即拒绝 `browser_auth` 的 `restore`(`BROWSER_AUTH_WRITE_DISABLED`)。

三个都默认**开**(即出厂行为)。门控在 `ElectronBrowserProvider.assertActionAllowed()` 里,并且**每次
调用现读**设置文档,所以改完即时生效、不需要重启插件。

### 二、与 `browser_restrict` 的区别是"谁能改",不是"谁更强"

- `browser_restrict`:模型可设定、也可解除;防误操作,不是安全边界。
- 这三个开关:写在**设置文档**里,而 `browser_*` 工具**没有一个会写它** —— 模型只能被拒,不能不认。
- 部署级还有第三层:`tool-browser` 行的 `allowedActions` 配置(见 `cordis.patch.yml` 的注释),对该
  部署里的每个任务生效;任务仍可用 `browser_restrict` 在其中再收窄。

### 三、顺带修正一处读/写混淆

恢复登录态(`browser_auth` 的 `restore`)原先查的是**读**开关(`credentials.allowRead`),报错还说
"reading cookies is switched off"。两个后果都不成立:允许读取的操作者**没有任何开关能拒绝写入**,
而关掉读取的人会连带失去 `restore`,理由还是错的。现在 `restore` 归 `actions.allowCredentialWrite`,
`flush` 归 `credentials.allowRead`,读与写可以分别设置。

**测试**:148 → **157**(此数字取自 README 的更新记录表;本节回填时未重跑当年的用例)。

## 0.4.1 发布(2026-10-02)

**修复 issue #21:系统浏览器载体(chrome/edge)进程死亡后不重连、不重启,所有 `browser_*` 调用挂起 30 秒,**
**只能重启 DSH。**

启动阶段的失败上一轮已经处理(加了 `error` 监听、轮询里检查退出码),但**启动成功之后**的死亡完全没有
观察:没有 `exit` 监听,`this.client` 赋值后从不清空,于是 `ensureClient()` **永远返回那条已断开的连接**,
每条命令各自等满自己的超时。自托管载体一直有崩溃自动重启,这一条没有。

按报告里的两种失败形态分别处理:

- **进程死亡** → 子进程现在**全程**被观察,退出即清空缓存的 client 与 child,下一次调用会**重新拉起**浏览器;
- **socket 死亡而进程存活**(浏览器关掉了调试端点、连接被丢弃)→ 使用缓存的 client 前先查其存活状态;
- **进程与 socket 都在、但命令不再回答** —— 报告者看到的第二种形态:Edge 的 `/json/version` 返回 200、
  `/json/list` 正常列出标签,而 socket 上再也不回来任何东西。**这种状态没有任何存活检查能发现**,所以改为:
  **命令失败即丢弃 client**,下一次调用重新开始。

此外,**在已关闭的 socket 上发命令会立刻失败并说明原因**,而不是等满预算再报一条指向不到真正原因的"超时"——
报告者指出,原来那条超时让人以为插件坏了,排查成本极高。

新增两条回归测试(用一个**立即退出**的桩浏览器):断言命令**及时**失败且错误不误导,以及第二次调用**不会**
挂在陈旧 client 上。

**测试**:130 → **132**。

## 0.4.0 发布(2026-10-02)

第二十七~三十一轮合并发布。这一版的主题是**把"限制"分成真限制与实现限制**:两轮独立
代码审查发现,README 里写着的一批"已知限制"其实不是载体做不到,而是实现没走那条路 ——
同时审出并修掉了若干会崩进程、会静默做错事、会永久挂住的缺陷。

**能力放开**(原本被过度保守地限制)

- `browser_auth` **三种载体都可用**:以前只有自托管能导出/恢复 cookie,因为实现直接调用
  只有它才有的原生方法;但 cookie 本来就在 CDP 里(`Storage.getCookies` / `Storage.setCookies`),
  而三种载体全都走 CDP。现在有原生方法时优先用它,否则走 CDP;两侧换算处理了 domain+path
  与 URL 的差异、前导点写法、秒与毫秒,并**丢弃无法构成有效 URL 的 cookie** 而不是导出个恢复
  不了的东西。
- **本机 Chrome / Edge 支持 JPEG**:JPEG 原本对所有 CDP 路径禁用,理由是"CDP JPEG 在
  Electron 上挂起"——对 Electron 成立,对真浏览器无关。view 现在通过 `supportsCdpJpeg` 声明自
  己能否编码,只有本机浏览器声明;侧栏保持 PNG(在那里这句话仍然成立)。
- **降采样三种载体都可用**:工具描述一直承诺 `maxWidth`/`maxHeight`,却只在原生路径实现。
  CDP 路径改用 `clip.scale`(先读 `Page.getLayoutMetrics` 取文档尺寸,读不到就**不缩放地照常
  截图**)。

**修复**(由两轮独立审查发现,其中多条被审查者亲手复现)

- **会崩宿主**:`spawn` 出来的浏览器子进程**没有 `error` 监听**,而启动失败(ENOENT、无执行
  权限、二进制损坏)是**异步事件** —— 无监听即 unhandled,Node 会**把整个 DSH 进程带走**;
  现在改为让该次命令失败并说明原因。
- **取消被吞**:`navigate` 只在开头检查一次 signal,而 `settleDocument` 遇到 abort 是静默
  return,于是被取消的导航**全程无异常** —— 向调用方报成功、记入历史、还把这一页写进持久
  浏览历史。
- **设置写失败静默回退**:写失败后仍把新值发布为缓存并用当前时间戳,读者拿它和文件 mtime
  比对 → 下次读取重新读盘、**静默回退成旧值**;而且 HTTP 路由无论存没存都回 `ok:true`。现在
  失败即清空缓存并抛错,路由随之返回 400。
- **凭据开关是死的**:`credentials.allowRead` 只存在于设置存储与面板,**没有任何代码读它** ——
  用户关掉"允许 agent 读取 cookies"后 `browser_auth` 照常导出全部 cookie。两条 auth 路径现在
  真的受它门控。
- **只读工具被白名单拦**:工具描述与 README 都承诺只读工具永不被拦,实际只豁免
  `browser_restrict` 自己,过窄的白名单会把 agent 的 `browser_history`、`browser_reset_session`、
  `browser_auth` 一起锁死。现在有显式的只读集合。
- **`browser_restrict` 跨任务锁死**:限制写在每 apply 一份的状态上,却与按任务分键的会话映射
  并列,一个任务的限制会锁死所有任务。现在按任务分键,配置级的单独放。
- **`browser_fill` 漏 `value` 会反向取消勾选 / 清空文本,还报成功** —— 现在报错并指明字段。
- **跨会话操作标签**:`locateTab` 在本会话找不到就遍历所有会话,陈旧 id 能关掉**别的任务或
  人类**的标签页还报成功。现在只查本会话。
- **挂死**:`CdpClient.whenReady()` 等待无界的 promise、`focus()` 是全文件唯一没有预算的 await ——
  两者都能让一次工具调用永不返回。
- **泄漏**:`dispose()` 落在启动轮询期间会让已拉起的浏览器无人可杀;`browser_wait` 每轮泄漏一个
  abort 监听器(30s 等待约 150 个);每个无 agent 的 default 会话各注册一个 exit 监听器且从不
  摘除。
- **报错指向错误的方向**:三种不同的失败(子进程退出/被释放/真超时)共用一条"30 秒内没暴露
  CDP",而且**半秒就报出来**;scrape 的外层超时必然先于页内到期,页内已判明的"no elements
  matched"永远传不回来。
- **明确选择被侧栏顶掉**:选了 chrome/edge 仍被桌面侧栏覆盖,这同时让"你选的浏览器没装"那条
  说明永远无法出现。
- 以及:`el` 别名导致 `kind` 定向打到错误元素、历史首条被 BOM 吞掉、`browser_auth` 空列表静默
  "恢复 0 个"、`fill.kind` 页内从不读取、`focus()` 注释与 Windows 实际行为不符、若干死代码,
  和一条 flaky 测试(30ms 窗口配 40ms 等待,约 11 次失败 1 次)。

**测试**:100 → **130**(新增独立审查要求的回归覆盖,含"只读工具不被白名单拦"这条此前零覆盖
的承诺)。

- **第二十七轮 · 释放后的宿主必须保持释放**:`ensureClient` 未检查 `disposed`,于是释放后再调用会**重新拉起一个没人管的浏览器**;`start()` 轮询端口时也未检查,若 `dispose()` 恰好落在启动过程中,进程被 kill 而循环仍会连上它,留下悬空连接。两处都修,并补测试断言"已释放的宿主报告不可用、命令失败、不产生任何进程"。
- **第二十八轮 · 两条"限制"其实是实现限制**(由文档审查引出):`browser_auth` 原本只走自托管才有的原生方法,但 **cookie 本来就在 CDP 里**且三种载体全走 CDP → 现在有原生方法时优先用它、否则走 `Storage.getCookies`/`setCookies`,**三种载体全部可用**;JPEG 被对所有 CDP 路径禁用虽然对 Electron 成立,但**对本机 Chrome/Edge 无关** → 新增 `supportsCdpJpeg` 能力声明,只有本机浏览器声明;降采样在描述里承诺了却只在原生路径实现 → CDP 路径改用 `clip.scale`。文档同时补齐两条从未写过的载体差异。
- **第二十九轮 · 独立代码审查**(另派审查者通读全树并亲手复现):
  - **会崩宿主**:`spawn` 出的子进程**没有 `error` 监听**,而启动失败(ENOENT / 无执行权限 / 二进制损坏)是**异步事件** —— 无监听即 unhandled,Node 会**带走整个 DSH 进程**;现在改为让该次命令失败并说明原因;
  - **资源泄漏**:`dispose()` 落在 `start()` 的 250ms 轮询期间时,已拉起的浏览器**无人可杀**;轮询现在会在退出前 kill 它;
  - **错误信息误导**:三种不同失败(子进程退出 / 被释放 / 真超时)共用一条"30 秒内没暴露 CDP",而且**半秒就报出来**;现在各自说明真实原因;
  - **抵消修复的优先级矛盾**:**明确选择 `chrome`/`edge` 时仍被桌面侧栏顶掉**(发现流程从不检查 channel),这同时让"你选的浏览器没装"那条说明**永远无法出现**;现在明确选择会跳过侧栏发现;
  - **永不返回**:`CdpClient.whenReady()` 等待的 promise 无界,连接被中间层丢弃时那次工具调用永不返回 → 已加界;
  - **事实错误**:`focus()` 用 `kill('SIGCONT')`,在 Windows 上是空操作,而注释承诺"把窗口前置" → 注释改为实情;
  - **死代码**:删除不可达的 `brave` 分支。

## 0.3.0 发布(2026-10-01)

第二十一~二十六轮合并发布。要点:

- **桌面端改由官方侧栏承载**:agent 操作的页面就是人看到的那个页面,不再多开一个窗口(需要 `desktop-bridge/install.mjs`;桌面端升级后重跑一次);
- **可选用本机 Chrome / Edge**:以独立 profile 启动,不碰用户日常的窗口、书签与登录状态,登录态按 `cookies.persist` 决定是否保留;
- **需求表 v2 全部落地**:视觉策略真正生效、快照对无视觉模型更友好、沙箱边界明示、生命周期开关接线、多会话标签隔离、历史可按关键词与来源会话检索、光标带操作气泡;
- **性能**:每条命令 49.1ms → 0.6ms(长连接复用 + 去掉逐次存活检查);
- **修复**:issue #16(错误上报路径致命)、CVE-2026-84961(undici),以及 6 个实测发现的 bug(逐字动画文本被拆散、重启后首次调用必失败、三个设置项是死的、释放会关掉别人的标签、设置文件带 BOM 时全部设置被丢弃)。

> 升级提示:桌面端需重跑一次 `node desktop-bridge/install.mjs`;Web 端无此步骤。详见 README「更新方式(两端不同)」。

---

## 第一轮:安全与健壮性修复

- **日期**:2026-08-18
- **对象仓库**:`wqty123/dsh-browser`(DeepSeek Harness 共享浏览器插件,版本 0.1.15)
- **状态**:修复已完成并通过验证,已作为**单独一次提交**保存在本地 git,**未推送**。

---

## 一、改了什么

共修改 **30 个文件**:`src/` 15 个(源码)+ `lib/` 15 个(随仓库发布的构建产物,已重新编译同步)。

| 文件 | 改动内容 |
| --- | --- |
| `src/browser-electron/remote-host.ts` | RPC 认证(随机 token 握手 + 单连接强制);下载自动创建目标目录 |
| `src/browser-electron/host-main.ts` | 首条消息回传 token(hello);窗口 resize 同步视图;弹窗接管;下载流式限流 + Content-Length 提前拒绝 |
| `src/browser-electron/provider.ts` | 下载准入(仅 http/s、绝对路径、`downloadDir` 限定);CDP 超时后打断(terminateExecution / stopLoading);click/type 超时与松键恢复;closeTab 激活下一个标签;快照 selector 用 `CSS.escape`;replay 保留 number/boolean 参数 |
| `src/browser-electron/entry.ts` | 透传新增的 `downloadDir` 配置 |
| `src/browser/types.ts` | 修正准入注释(与实际行为一致) |
| `src/tool-browser/index.ts` | 会话/白名单状态改为每 context 作用域;会话绑定 agent 生命周期自动关闭;`browser_auth` 凭证敏感提示;`browser_history` 对输入文本脱敏;5 个变更型工具改为串行标记 |
| `src/browser/runtime.ts`、`src/index.ts` | 相对导入后缀 `.ts` → `.js` |
| `src/types/electron-shim.d.ts` | 补充 `setWindowOpenHandler` / `loadURL` 类型 |
| `tsconfig.json` | 移除 `allowImportingTsExtensions` / `rewriteRelativeImportExtensions`(修 .d.ts 产物) |
| `lib/**` | 全部按新源码重新构建 |
| `README.md`、`README.en.md`、`dev-docs/architecture.md`、`docs/tool-reference.md`、`docs/user-guide.md` | 修正过时表述(测试脚本、版本号),补充下载准入、`downloadDir`、弹窗行为、RPC 认证说明 |

---

## 二、每个问题修了什么

### 🔴 安全问题

**1. 自托管 RPC 无认证——本机任意进程可接管浏览器(高)**
- 问题:父进程在 loopback 临时端口起 TCP 服务,协议无 token、无身份校验。本机任意进程可抢先伪冒子进程(读到全部命令,包括注入页面的 JS、下载内容、cookie),或在子进程已连接后再连一个 socket 劫持回复(id 从 1 递增可猜),造成页面任意 JS、cookie 窃取、任意文件写入。
- 修复:每次 spawn 生成随机 token(`--rpc-token` 传入);子进程首条消息必须回传该 token(`hello`),认证前命令一律排队不发;服务端只接受**一个**连接,其余直接断开。
- 涉及:`remote-host.ts`、`host-main.ts`。

**2. `browser_download` 任意文件写入 + 无 URL 准入 + 先全量缓冲再限流(高)**
- 问题:`savePath` 完全由 agent 控制可覆盖任意文件;URL 不校验协议(可打本地服务);整个 body 先拉进内存,之后才检查 256MB 上限,超大文件直接 OOM。
- 修复:URL 仅允许 http(s);`savePath` 必须为绝对路径;新增 `downloadDir` 配置,设置后保存路径必须位于该目录内(防 `..` 逃逸);下载改为流式读取,按 `Content-Length` 提前拒绝、边读边限流;自动创建目标目录。
- 涉及:`provider.ts`、`host-main.ts`、`remote-host.ts`、`entry.ts`。

**3. `browser_auth flush` 将全部会话 cookie(含 HttpOnly)明文返回给模型(中)**
- 问题:导出 cookie 是实时登录凭证,模型可能回显进对话或写入日志。
- 修复:工具描述与输出结果均明确标注"LIVE CREDENTIALS——请存私有文件、勿回显、勿入日志"。
- 涉及:`tool-browser/index.ts`。

### 🟠 健壮性问题

**4. CDP 调用超时后底层命令仍挂起 → 会话永久卡死(高)**
- 问题:`withTimeout` 只在父侧 reject,不取消底层 CDP 命令;`awaitPromise: true` 下页面死循环/永不 settle 会占死该 target 的 debugger 队列,后续所有命令排队挂起。
- 修复:超时/中止时 best-effort 发送 `Runtime.terminateExecution` 打断页面脚本(导航超时发 `Page.stopLoading`)。
- 涉及:`provider.ts`。

**5. 任务会话泄漏 + 模块级全局状态破坏多 context 隔离(中)**
- 问题:会话映射/白名单是模块级变量,多 context 共享串扰(`browser_restrict` 一个任务限制全局生效);任务结束没有任何 hook 关闭会话,窗口/视图只增不减。
- 修复:全部状态改为**每插件 apply(每 context)作用域**;会话生命周期绑定 agent 作用域 ctx(`agent.ctx`),agent(DSH 会话)销毁时自动关闭浏览器会话。
- 涉及:`tool-browser/index.ts`。

**6. 自托管窗口 resize 后视图不跟随(中)**
- 问题:视图只在创建时设置一次 bounds,窗口调整大小后页面尺寸错位。
- 修复:监听窗口 `resize` 事件,同步更新全部视图 bounds。
- 涉及:`host-main.ts`。

**7. 弹窗不受控(中)**
- 问题:页面 `window.open` / `target=_blank` 会打开未跟踪的原生窗口,破坏"标签即会话"模型。
- 修复:`setWindowOpenHandler` 拒绝弹窗,并把 http(s) 弹窗重定向到当前标签页内打开。
- 涉及:`host-main.ts`、`electron-shim.d.ts`。

**8. click/type 无超时 + 状态污染(中)**
- 问题:`click` 的 press/release 是两个独立命令且无超时;中途失败会留下"鼠标按住"状态。
- 修复:两个命令均包 30s 超时;press 成功后 release 失败时 best-effort 补发 release。
- 涉及:`provider.ts`。

### 🟡 正确性 / 小问题

| # | 问题 | 修复 |
| --- | --- | --- |
| 9 | `closeTab` 关闭活动标签后激活**最后一个**标签,文档写"激活下一个" | 改为激活下一个(被关闭的是最后一个时收敛到上一个) |
| 10 | 发布包 `.d.ts` 仍引用 `./types.ts`(TS 的 `rewriteRelativeImportExtensions` 只改 `.js` 不改 `.d.ts`,见 TS#61037) | 源码相对导入改 `.js` 后缀,移除两个不再需要的编译选项,重新构建 `lib/` |
| 11 | 快照 selector 用 `'#' + id`,含特殊字符的 id 生成无效 CSS | 改用 `CSS.escape(id)` |
| 12 | `browser_history` 暴露 `type` 输入文本(可能含密码) | 工具输出脱敏(provider 内部保留原文供 `browser_replay` 使用) |
| 13 | `browser_open` 等 5 个会变更会话状态的工具标记 `isConcurrencySafe: true` | 全部改为 `false`(框架内 exclusive 串行) |
| 14 | 类型注释声称"拒绝凭据/私网目标",实现并未做 | 修正注释为"仅 HTTP(S) 准入",明确不拦 localhost(共享浏览器合法访问本地开发服务) |
| 15 | `browser_replay` 只保留 string 类型的 args | 保留 string/number/boolean |
| 16 | README 声称"见仓库测试脚本"(仓库实际无测试),版本号写 0.1.11(实际 0.1.15) | 修正两处表述,并同步补充新行为说明 |

---

## 三、验证情况

- `tsc --noEmit`:零错误(本地临时安装 TypeScript 5.9.3 + peer 依赖验证,验证后已清理 `node_modules`)。
- 构建产物:重新编译 `lib/`,声明文件 `.d.ts` 的导入后缀已全部为 `.js`。
- 冒烟测试(用假 `ElectronBrowserViewHost` 驱动编译后的 provider,共 15 项断言全部通过):
  - closeTab 激活逻辑(关闭活动/非活动/中间标签);
  - 下载准入:非 http(s) 拦截、相对路径拦截、`..` 逃逸拦截、目录内放行;
  - 挂起的 `Runtime.evaluate` 超时返回 `BROWSER_EXECUTE_TIMEOUT` 且触发 `Runtime.terminateExecution`;
  - click 第一次 release 失败后自动补发 release(不留"按住"状态)。

---

## 四、备注

- 本次提交**未 bump 版本号**(当前仍为 0.1.15);如需发布,按仓库惯例应 bump 到 0.1.16 并重新 `prepack`。
- 改动已提交到本地 git(**未推送**);如需上传请另行告知。

---

# 第二轮:功能补全与体验优化(2026-08-18)

在第一轮修复之后,针对评审列出的剩余不足做了一轮功能补全。同样已作为单独一次提交保存在本地 git,未推送。

## 改了什么

| 文件 | 改动内容 |
| --- | --- |
| `src/browser-electron/host-main.ts` | 窗口标题实时显示当前可见会话(任务)+ 页面标题/URL;重复 showView 跳过 remove/re-add 消除闪烁;下载改为子进程直接落盘(临时文件 + rename,不再经 RPC 传 base64);截图支持 JPEG/缩放 |
| `src/browser-electron/provider.ts` | 新增 `waitFor`/`scroll`/`back`/`forward`/`key`;快照穿透 iframe/Shadow DOM(绝对坐标 + frame 标记);content 的 txt/markdown 穿透;challenge 检测扫同源 iframe/shadow;`available()` 委托 host 探测;`downloadDir` 默认收敛到 `~/Downloads`;快照脚本先 rect 后 style |
| `src/browser-electron/remote-host.ts` | `showView` 携带会话 label;`available()` 探测 Electron 二进制(带缓存);Electron 扫描范围收敛(去掉 cwd/execPath);capture 透传格式/缩放参数 |
| `src/browser/types.ts` | 新增 `BrowserWaitRequest/Result`、`BrowserScrollRequest`、`BrowserKeyRequest`;`open(label?)`;快照元素 `frame` 标记;截图 `format/quality/maxWidth/maxHeight` |
| `src/browser/runtime.ts` | seam 透传 `waitFor`/`scroll`/`back`/`forward`/`key`/`open(label)` |
| `src/tool-browser/index.ts` | 新增 6 个工具:`browser_wait`、`browser_scroll`、`browser_back`、`browser_forward`、`browser_key`;`browser_screenshot` 增加 JPEG/缩放参数;`browser_restrict` 标注为软护栏 |
| `src/types/electron-shim.d.ts` | `setTitle`/`getTitle`/`getURL`/`toJPEG`/`resize` |
| `package.json` | 新增 `test` 脚本 |
| `tests/provider.test.mjs` | 新增 11 项单元测试(假 host,无需 Electron) |
| `.github/workflows/ci.yml` | 新增 CI(安装/构建/测试) |
| `README.md`、`README.en.md`、`docs/*` | 工具表、配置表、已知限制、操作纪律、自托管说明同步更新 |
| `lib/**` | 重新构建 |

## 每个问题怎么解决的

| # | 问题 | 解决 |
| --- | --- | --- |
| 7 | 多任务可见性:多会话抢同一窗口、无归属标识、每次操作视图闪烁 | 窗口标题实时显示当前可见会话(任务)+ 页面标题/URL;重复 showView 跳过 remove/re-add(消除每次操作的闪烁);resize 自动跟随 |
| 1 | 看不到 iframe / Shadow DOM 内容 | 快照穿透同源 iframe 与 shadow root(跨域 iframe 受浏览器安全限制仍不可读),iframe 内元素标注 `frame` 且坐标换算为顶层文档绝对坐标;content 的 txt/markdown、challenge 检测同步穿透 |
| 2 | 没有等待页面就绪原语(白屏快照重试) | 新增 `browser_wait`(等加载完成 + 可选期望 URL/选择器,未就绪返回原因不抛错) |
| 3 | 交互原语太裸 | 新增 `browser_scroll`(增量/选择器/顶底)、`browser_back`/`browser_forward`(历史)、`browser_key`(Enter/Tab/方向键等命名按键) |
| 4 | `available()` 恒为 true,provider 选择逻辑形同虚设 | host 增加可选 `available()` 探测;自托管 host 探测 Electron 二进制(缓存),缺失时返回 `BROWSER_PROVIDER_UNAVAILABLE` |
| 5 | 桌面壳下 download/auth 不可用 | 属宿主层能力缺口(宿主未实现该接缝方法),文档明确标注自托管专用;接缝已就绪 |
| 6 | 平台承诺窄(仅 Windows 实测) | 属实测范围问题,保持文档如实声明(macOS/Linux 未验证) |
| 8 | `browser_restrict` 是软护栏但未说明 | 工具描述与文档明确标注:防误操作软护栏,模型可自行解除,非安全边界 |
| 9 | `downloadDir` 默认未设置,agent 仍可写任意路径 | 默认收敛到 `~/Downloads`(系统下载目录,人类可见),可配置 `downloadDir` 覆盖为沙箱目录 |
| 10 | cookie 明文落盘;下载走 base64 大消息(内存峰值高) | 下载改为**子进程直接写文件**(临时文件 + rename),body 不再经 RPC 传输,彻底消除大消息;cookie 明文属 Electron 默认行为,文档标注需宿主层钥匙串/DPAPI |
| 11 | Electron 二进制扫描范围过广(可能捡到无关项目) | 扫描范围收敛为插件自身安装树 + DSH 锚点,去掉 cwd/execPath |
| 12 | 零测试、零 CI | 新增 `tests/provider.test.mjs`(11 项,假 host 无需 Electron)+ `package.json test` + GitHub Actions CI |
| 13 | 快照性能(O(n) 布局抖动) | 先 `getBoundingClientRect` 后 `getComputedStyle`(只有尺寸通过才强制样式重算) |
| 14 | 截图仅 PNG 且不可缩放 | 自托管原生路径支持 JPEG(`toJPEG`)+ 等比缩放(`maxWidth`/`maxHeight`);桌面壳 CDP 回退仍 PNG(平台缺陷) |

## 验证

- `tsc --noEmit` 零错误;构建通过。
- `node --test tests/*.test.mjs` 11 项全部通过:标签生命周期、`open(label)` 透传、`available()` 委托、下载准入(协议/相对路径/`..` 逃逸/默认目录)、`waitFor` 就绪与超时、挂起 execute 超时并触发 terminate、click 失败补发 release、key 支持/拒绝未知、back/forward 步进与边界空操作、scroll 记录。

## 备注

- 新增工具后共 25 个 `browser_*` 工具(原 20 + wait/scoll/back/forward/key)。
- 未 bump 版本号;未推送。

---

# 第三轮 + 审查修复说明 (commit 87508cc)

- **日期**:2026-08-18
- **状态**:已提交,未推送。22 个文件,+4271/-429 行。

## 一、第三轮新增功能

| 特性 | 文件 |
| --- | --- |
| browser_a11y:无障碍树工具(role/name/value/states/坐标,iframe/shadow 穿透) | provider.ts, types.ts, runtime.ts, index.ts |
| browser_scrape:静态 CSS 结构化提取(不执行任意代码) | provider.ts, types.ts, runtime.ts, index.ts |
| browser_set_value/check/select/clear/get_value:完整表单控件 | provider.ts, types.ts, runtime.ts, index.ts |
| browser_click/type 支持 target {by: css/text/xpath, value} 语义定位 | provider.ts, types.ts, runtime.ts, index.ts |
| browser_refresh:刷新当前页 | provider.ts, types.ts, runtime.ts, index.ts |
| 每个会话独立 BrowserWindow + 真实工具栏(地址栏/后退前进/刷新/标签条) | host-main.ts |
| 用户工具栏操作路由回会话模型(人和 agent 共享标签/导航) | host-main.ts, remote-host.ts, provider.ts |

## 二、审查修复 (5 HIGH + 10 MEDIUM)

| # | 级别 | 问题 | 修复 |
| --- | --- | --- | --- |
| 1 | HIGH | RPC token 通过 --rpc-token argv 暴露给同用户进程 | token 改从 stdin 传入(首行);spawn stdio 改为 pipe |
| 2 | HIGH | browser_replay 的 type 条目绕过脱敏 | 挂载对 replay+type / replay+setValue 同样掩码;execute 脚本/参数/结果全部脱敏 |
| 3 | HIGH | host-main Cookie.domain? 合并 string 类型错误 | `c.domain ?? ''` 兜底 |
| 4 | HIGH | CI pnpm cache 需要 lockfile(仓库无) | 改用 npm + npx tsc + node --test |
| 5 | HIGH | README 声称"无测试套件"但已新增 | 修正 README/README.en |
| 6 | MEDIUM | download() 超时无打断 | 文档化(子进程无 abort 机制,父侧 pending 已清理) |
| 7 | MEDIUM | downloadDir 大小写敏感(Windows 假拒绝合法路径) | 比较前 toLowerCase() |
| 8 | MEDIUM | 默认 ~/Downloads 可能是 OneDrive 重定向 | 注释+文档说明非安全边界 |
| 9 | MEDIUM | terminatePage 无界 fire-and-forget | WeakMap 计数,上限 3 并发 |
| 10 | MEDIUM | 无 agent 的 default 会话永不关闭 | process.on('exit') 清理 |
| 11 | MEDIUM | agent.ctx.effect 抛错后 pendingOpens 永久毒化 | 先 set/delete 再 effect,catch 中 undo |
| 12 | MEDIUM | browser_close_tab 缺 assertAllowed | 补上 |
| 13 | MEDIUM | restrictedTo 跨任务泄漏疑虑 | 注释澄清:per-Cordis-context = per-task |
| 14 | MEDIUM | 窗口销毁后标题残留;OAuth window.open 被拒 | 销毁可见视图后重置标题;非 http(S) popup 放行 |

## 三、验证

- `tsc --noEmit` 零错误。
- `node --test tests/*.test.mjs` 18 项全部通过(含第三轮新增: a11y、form ops、scrape、target、userAction、reload)。
- 版本号未 bump。三轮合计 3 个提交未推送。

---

# 第四轮:DSH 更新对齐 + 复查修复

## 一、DSH 更新对齐

- DSH(Harness)已更新到 **0.1.1-rc.2**(`@deepseek-ai/dsh` latest = next = 0.1.1-rc.2;`dsh-llm`/`dsh-tools`/`dsh-system-prompt` 同版本)。
- 验证:用 0.1.1-rc.2 安装后 `tsc --noEmit` 零错误、18 项既有测试全绿 —— 插件与新版 DSH 完全兼容。
- `package.json` peerDependencies 下限从 `^0.1.0-rc.1` 对齐到 **`^0.1.1-rc.2`**(语义上旧范围已覆盖,显式对齐当前基线)。
- `cordis`(4.0.1)、`schemastery`(3.18.1)无更新。

## 二、复查发现并修复的问题

| # | 级别 | 问题 | 修复 |
|---|---|---|---|
| 1 | **HIGH** | `type()` 带 target 时把文本丢弃(只发空 insertText)——上次审查已点名,本轮确认仍存在 | `'text' in request ? request.text : ''`,保留文本并记录进 history |
| 2 | MEDIUM | `key()` Space 缺 CDP `text` 字段,输入框收不到空格字符 | KEY_SPECS.Space 增加 `text: ' '`,keyDown 参数透传 |
| 3 | MEDIUM | `key()` keyUp 失败无释放恢复(键可能卡住按下) | 仿 click 的 release 恢复:press/release 分离,失败重试 release |
| 4 | MEDIUM | `waitFor` URL 前缀匹配跨域误匹配(https://a.com 匹配 https://a.com.evil.com) | 仅同 origin 内允许前缀匹配,否则要求精确相等 |
| 5 | LOW | hello 竞态:子进程在 stdin token 到达前连接会发空 token(被父进程当伪造连接) | 连接回调等待 stdin 首行/超时兜底后再发 hello;顺带修复 stdin readline 变量名与 socket readline 遮蔽问题 |
| 6 | LOW | `snapshotMaxElements`/`contentMaxChars` 配置未接线(provider 接受但入口不暴露) | entry.ts Config 增加两个字段并透传 |
| 7 | LOW | index.ts 缺第三轮新类型导出(a11y/scrape/target/form ops 等) | 全部补上 |
| 8 | LOW | 下载 `.part` 临时文件 rename 失败时残留 | catch 中 unlinkSync 清理后重抛 |

## 三、验证

- `tsc --noEmit` 零错误;构建通过。
- `node --test tests/*.test.mjs` **20 项**全部通过(新增 3 项回归:type-with-target 不丢文本、Space 带 text、waitFor 同源判定)。
- 版本号未 bump。四轮合计 4 个提交未推送。

---

# 第五轮:修复 electron 44 懒下载导致插件不可用 + 构建回归

## 一、症状与根因

- 症状:安装后用 pnpm 装依赖,插件报不可用/浏览器起不来。
- 根因一:electron 44+ **不再有 postinstall**,改为**首次 `require('electron')` 时懒下载**二进制。pnpm 安装后 `node_modules/electron/` 里没有 `dist/` 与 `path.txt`(二进制缺失)。插件的 `available()` 探测走 `require('electron')`,会在 DSH 启动/provider 选择时**同步阻塞下载**(或离线失败),表现为插件不可用。
- 根因二:装上 electron 44 后其自带类型把 `Cookie.domain` 标为可选,`flushAuth` 里两处裸用 `c.domain` 触发 TS18048,`tsc` 构建必挂(HIGH 3 的修复当时只覆盖了导出对象一处)。

## 二、修复

| # | 问题 | 修复 |
|---|---|---|
| 1 | `available()` 探测触发 electron 懒下载,阻塞/失败 | `resolveElectronPath()` 改为无副作用探测:先检查 `path.txt`/`dist` 是否已下载,已下载才 `require('electron')`;未下载走 ELECTRON_PATH/锚点/自身安装树扫描,全部缺失时抛错(不触发网络下载) |
| 2 | 二进制缺失时错误信息没给指引 | 错误信息补充:Electron 44+ 首次使用自动下载(需网络),可先跑 `npx install-electron` 或设 `ELECTRON_PATH` |
| 3 | `flushAuth` 的 `c.domain` 两处裸用导致构建失败 | `const domain = c.domain ?? ''`,host/hostPart/导出均基于它 |
| 4 | 首次使用无感知 | 懒下载仍保留在真正 spawn 时触发(electron 44 官方机制);首次运行需网络 |

## 三、补充修复:Windows 握手回归(RPC token 收不到)

- 症状:真机端到端验证时子进程日志 `warning: no token received on stdin`,hello 带空 token,认证失败,插件完全不可用。
- 根因:Windows 上 **Electron 是 GUI 子系统进程,收不到 piped stdin**。第一轮把 token 从 argv 改为 stdin 传递(安全修复)在 Windows 上直接断了握手——旧版(argv)能跑,新版(stdin)跑不了。
- 修复:token 双通道传递 —— spawn 时同时写入 stdin **和** `DSH_BROWSER_RPC_TOKEN` 环境变量;子进程 **stdin 优先、env 兜底**(Windows GUI 收不到 stdin 时用 env;env 比 argv 隐蔽,默认进程列表工具不可见)。

## 四、验证

- `tsc --noEmit` 零错误;构建通过。
- `node --test tests/*.test.mjs` 20 项全部通过。
- `RemoteElectronViewHost.available()` 实测 **6ms** 返回(纯文件系统探测,不再触发下载);electron 44 二进制下载后正常定位。
- **真实端到端验证通过**(真机 Windows):spawn electron → stdin/env token 握手 → `navigate` → `snapshot` → `listTabs` → `close` 全链路 E2E PASS。
- 版本号未 bump。五轮合计 5 个提交未推送。

---

# 第六轮:修复自托管模式下 switch_tab/close_tab 按 id 操作失败

## 一、症状

自托管(plain dsh web)模式下:`browser_switch_tab` 对任何 tab id 都报 `tab "<id>" is not open in this session`;`browser_close_tab` 返回 `closed: true` 但标签没关。其余工具全部正常。

## 二、根因

- **closeTab 静默假成功**:tab 找不到时 `index < 0` 直接 resolve(幂等设计),返回 `closed: true` 掩盖了真实错误——这就是"返回 Closed. 但没关闭"。
- **按 id 查找被限定在"调用方 session"内**:工具层 `ensureSession` 解析出的 session 与实际持有该 tab 的 session 可能错位(宿主工具执行上下文差异),导致 findIndex 找不到。tab id 是全局唯一的 UUID,但查找范围错了。

## 三、修复

| # | 问题 | 修复 |
|---|---|---|
| 1 | closeTab 静默假成功 | 找不到时改为抛出 `BROWSER_TAB_UNKNOWN`(与 switchTab 一致),不再返回假成功 |
| 2 | 按 id 查找限定调用方 session | 新增 `locateTab()`:优先调用方 session,找不到则**跨全部 session 按 id 兜底**(tab id 全局唯一,不会误命中其他任务);真的不存在才抛错。**该兜底后来被移除**:跨会话命中意味着陈旧 id 能关掉别的任务(或人)的标签页还报成功,与工具承诺的隔离矛盾 —— 现在只查调用方会话,仅保留"裸 uuid 与 `tab:<uuid>` 两种写法都接受" |
| 3 | 错误无诊断信息 | `BROWSER_TAB_UNKNOWN` 信息附带调用方 session 的现有 tab id 列表,便于线上定位 |

## 四、验证

- `tsc --noEmit` 零错误;构建通过。
- `node --test tests/*.test.mjs` **21 项**全部通过(新增:跨 session 切换/关闭兜底、未知 id 抛错回归测试)。
- 版本号未 bump。六轮合计 6 个提交未推送。

---

## 第七轮:内置浏览器工具栏交互修复(焦点路由)

- **日期**:2026-08-26
- **状态**:修复已完成并通过验证,已作为单独提交保存在本地 git,**未推送**。

### 问题

"让内置浏览器同时可以作为真正浏览器使用"(地址栏导航、工具栏按钮、标签条)在 Windows 上交互不可用:点击按钮无反应、地址栏无法输入。经真机探针(真实系统鼠标/键盘事件)定位:

1. **`before-input-event` 只触发键盘事件**——此前用它检测鼠标点击是探针误判;修正后用 `input-event` + DOM title 变化实测:**真实鼠标点击能到达工具栏 view**,DOM 处理器与 IPC 链路本身正常。
2. **真正的问题在键盘焦点路由**:Windows 上键盘输入只派发给**有焦点的 webContents**,而窗口重新获得焦点(alt-tab、点击)时 Electron **不会自动恢复任何 view 的焦点**(electron#28163)——最后一个 `addChildView` 的 view 抢占焦点。插件里页面 view 抢走焦点后,点击地址栏无法聚焦,键盘输入全部进页面,表现为"UI 不能正常使用"。

### 修复(host-main.ts)

| # | 问题 | 修复 |
|---|---|---|
| 1 | 键盘输入只进有焦点的 view,页面 view 抢占焦点 | 新增 `wireFocusRouting()`:任何 view 收到 `input-event` mouseDown 即 `webContents.focus()`——**点击地址栏 → 焦点切到工具栏 → 可输入网址;点击页面 → 焦点切回页面** |
| 2 | 窗口重新聚焦时不恢复 view 焦点 | `win.on('focus')` 恢复**上次点击的 view**(`lastFocusedViewId`,工具栏用哨兵 key),回退到可见页面 view |
| 3 | 工具栏 view 不在 `win.views` 里 | 定义 `TOOLBAR_FOCUS` 哨兵区分工具栏/页面焦点目标 |

### 验证

- 真机探针(hit2/hit3):真实 OS 点击到达工具栏 view(`input-event mouseDown`)、DOM mousedown 触发;焦点路由生效(点击工具栏 → `toolbar.isFocused()=true`,点击页面 → `page.isFocused()=true`)。
- `tsc --noEmit` 零错误;`node --test tests/*.test.mjs` **21 项**全部通过。
- 版本号未 bump。七轮合计 7 个提交未推送。

---

## 0.1.16 发布(2026-08-26)

bump `0.1.15 → 0.1.16`,将第一至第七轮全部修复随版本发布(本地 11 个提交,origin/master 自 `9ffe5d6` 起):

- **第一轮**:安全与健壮性修复(详见上文)
- **第二轮**:功能补全 + 测试 + CI(详见上文)
- **第三轮**:对标 browser-bridge 的功能 + 审查修复(详见上文)
- **第四轮**:DSH 0.1.1-rc.2 对齐 + 复查修复(详见上文)
- **第五轮**:`available()` 无副作用探测(electron 44 懒下载)+ flushAuth 构建修复
- **第六轮**:Windows RPC 握手 token env 兜底;switch/close_tab 定位(当时的跨 session 兜底后续已收紧为只查本会话)+ closeTab 不再假成功
- **第七轮**:工具栏焦点路由——点击聚焦目标 view,地址栏可输入,窗口 refocus 恢复上次 view

**验证**:`tsc` 构建零错误;`node --test tests/*.test.mjs` 21 项全部通过。tag `v0.1.16`。

---

# 第八轮:DSH Desktop 宿主 Electron 复用(2026-08-27)

## 症状与根因

- **症状**:在 DSH Desktop(基于 Electron 43 宿主,`desktop` profile)装好插件后,调用 `browser_*` 工具直接报 `cannot locate the Electron binary`。安装插件不带来 electron(optional peer,`dependencies` 为空),`ELECTRON_PATH` 未设置,desktop / web / profiles 的 `node_modules` 均无 electron 包——共享浏览器窗口永远起不来。
- **根因**:插件自托管模式需要可启动的 Electron 二进制,而 `resolveElectronPath()` 只查 peer 依赖 / `ELECTRON_PATH` / DSH 锚点与 pnpm store。DSH Desktop 宿主本身基于 Electron 运行,宿主二进制就在本机,却从未被利用;报错示例 `--profile web` 对 DSH Desktop 用户还有误导。

## 修复

| # | 问题 | 修复 |
|---|---|---|
| 1 | 插件运行在 Electron 进程内(DSH Desktop 主进程)时仍去找 peer 依赖 | `resolveElectronPath()` 第一步:检测 `process.versions.electron`,是则直接复用 `process.execPath` 宿主二进制——零额外安装,且不可能缺失(我们正运行在它上面) |
| 2 | DSH Desktop 把插件跑在 Electron 主进程的**子 Node 进程**时,第 1 步不生效,依旧找不到二进制 | 新增进程祖先树回退(最后手段):向上扫描父进程可执行文件,命中 Electron 二进制(名字含 `electron`,或旁有 `resources/electron.asar`/`app.asar`/`default_app.asar`)即复用;POSIX 走 `/proc`,Windows 走 PowerShell CIM,仅在其它路径全部落空时才执行,不影响正常路径 |
| 3 | 报错示例 `--profile web` 对 DSH Desktop 用户有误导 | 报错改为按当前 profile 动态提示(`<your-profile>`,并注明 DSH Desktop 的 profile 是 `desktop`) |
| 4 | 文档未说明"何时需要 electron" | 环境要求 / FAQ / 架构 / README 同步:DSH Desktop 零安装;纯 `dsh web` 自托管才需要 `dsh plugin --profile <profile> add electron` 或 `ELECTRON_PATH`(44+ 懒下载可先 `npx install-electron`) |
| 5 | CI 类型检查失败(electron 是 optional peer,CI 无该包,走 shim 类型;第七轮焦点路由新增的 API 未入 shim) | `electron-shim.d.ts` 补齐:`WebContents.focus()`、`WebContents.on('input-event')`、`BrowserWindow.on('focus')`——无 electron 包环境 `tsc` 同样零错误 |

## 验证

- `tsc --noEmit` 零错误(无 electron 包环境即 CI 环境同样零错误);构建通过。
- `node --test tests/*.test.mjs` 21 项全部通过。

---

## 0.1.17 发布(2026-08-27)

bump `0.1.16 → 0.1.17`,将第八轮 DSH Desktop 宿主 Electron 复用修复随版本发布:

- **第八轮**:插件运行在 Electron 进程内直接复用宿主二进制;插件跑在宿主子 Node 进程时沿进程祖先树找到宿主 Electron 兜底(Windows 用 PowerShell CIM,仅最后手段)——DSH Desktop **零安装开箱可用**;报错按当前 profile 动态提示;补齐 electron shim(`WebContents.focus()` / `on('input-event')` / `BrowserWindow.on('focus')`)修复无 electron 包环境(CI)的类型检查;文档与 CHANGELOG 同步。

**验证**:`tsc` 构建零错误(有无 electron 包两种环境);`node --test tests/*.test.mjs` 21 项全部通过。

---

# 第九轮:electron 改为必装依赖(2026-08-27)

## 动机

issue #4 报告者的核心诉求是「装完插件即可用」:此前 electron 是 optional peer,安装插件不会自动带来 electron 包,DSH Desktop 之外(纯 `dsh web` 自托管)的用户仍需手动 `add electron`。本轮按报告者建议 ① 的 A 分支,把 electron 从 optional peer 改为**真实依赖**。

## 改动

| # | 改动 | 说明 |
|---|---|---|
| 1 | `package.json`:`electron` 从 `peerDependencies`(+ `peerDependenciesMeta.optional`)移入 `dependencies`(`>= 30.0.0`),删除 `peerDependenciesMeta` | 安装插件即自动带上 electron 包;electron 44+ 无 postinstall,二进制首次使用懒下载,安装不增重 |
| 2 | `remote-host.ts` 注释与报错措辞同步 | 定位顺序 ③ 改为「随插件安装的 electron 包」;报错区分新旧安装(新装自带 electron,旧装仍可 `dsh plugin --profile <profile> add electron`) |
| 3 | `electron-shim.d.ts` 注释同步 | electron 现在是运行时依赖,shim 仍保留(供独立 typecheck src/ 时自洽) |
| 4 | 文档同步(README 中英、user-guide、architecture、CHANGELOG) | 「环境要求」改为必装依赖;定位顺序、FAQ、已知限制同步 |

## 说明

- **DSH Desktop 行为不变**:依旧优先复用宿主二进制(步骤 0/②),随包安装的 electron 仅作后备——安装体积变重是换取「装完即可用」的代价,符合报告者建议。
- **CI 影响**:electron 成为 dependencies 后,CI 的 `npm install` 会装上 electron 包(44+ 无 postinstall,不下载二进制),`tsc` 将使用真实 electron 类型(shim 同步保留,双环境仍零错误)。

## 验证

- `tsc --noEmit` 零错误(有/无 electron 包两种环境);构建通过。
- `node --test tests/*.test.mjs` 21 项全部通过。

---

## 0.1.18 发布(2026-08-27)

bump `0.1.17 → 0.1.18`,将第九轮「electron 改为必装依赖」随版本发布:

- **第九轮**:electron 从 optional peer 移入 `dependencies`,安装插件即自动带上 electron 包——纯 `dsh web` 自托管开箱可用,不再需要手动 `add electron`;DSH Desktop 依旧优先复用宿主二进制;文档、报错与 shim 注释同步。

**验证**:`tsc` 构建零错误(有/无 electron 包两种环境);`node --test tests/*.test.mjs` 21 项全部通过。

---

# 第十轮:DSH-Store 兼容性声明(2026-08-27)

## 背景

DSH STORE 自动化(AI-Scarlett/DSH-Store #243)固定 Commit 检查发现:`dsh-builtin-browser` 对官方最新 3 个 DSH 版本(`0.1.0-rc.8` / `0.1.1-rc.1` / `0.1.1-rc.2`)没有任何 compatible 的 `dshReleases` 记录 → 触发 `DSH_LATEST_THREE_COMPATIBILITY_HOLD`,插件被临时下架。仅写宽泛范围不算安装证据,必须逐版本声明。

## 改动

`package.json` 新增 `dsh.compatibility`(参照已收录插件 `dsh-vision` 的 schema):

- `dsh`: `>=0.1.1-rc.1 <0.2.0`(覆盖两条 compatible 声明);
- `profiles`: `["web", "desktop"]`;
- `dshReleases`:
  - `0.1.1-rc.2`: `compatible`(peer 对齐 `^0.1.1-rc.2`、CI 全绿、真实 DSH E2E 验证);
  - `0.1.1-rc.1`: `compatible`(真实 DSH `0.1.1-rc.1` profile-boot E2E 实测通过:open→navigate→snapshot 全链路);
  - `0.1.0-rc.8`: `unknown`(未实测,不宣称兼容)。

目的:恢复 DSH STORE 收录。推送后自动化每 8 小时复检,确定性 blocker 清除后自动更新/关闭 issue #243。

## 验证

- `tsc` 构建零错误;`node --test tests/*.test.mjs` 21 项全部通过。

---

## 0.1.19 发布(2026-08-27)

bump `0.1.18 → 0.1.19`,将第十轮「DSH-Store 兼容性声明」随版本发布(tag `v0.1.19`)。

**验证**:`tsc` 构建零错误;`node --test tests/*.test.mjs` 21 项全部通过。

---

# 第十一轮:自托管浏览器宿主崩溃后的会话自愈(2026-08-27)

## 背景

issue #5 报告:自托管模式下 DSH 重启 / 会话 checkpoint 恢复后,`browser_*` 工具间歇性报 `dsh-builtin-browser: browser host is not running`,且恢复不自动。典型半死态:`browser_session` / `browser_list_tabs` 能返回会话与标签,但 `browser_content` 超时或 `browser_open` 直接拒绝;手动 `browser_reset_session` 或再 `browser_open` 一次才恢复。

## 根因

`DeferredRemoteView.materializeOnce()` 把物化后的 `RemoteView` **永久缓存**,而 `RemoteView` 硬引用创建它的 `ElectronChildClient`。浏览器子进程一死(DSH 重启 → 父进程 socket 关闭 → 子进程 `app.exit(0)`;或崩溃),`onChildExit` 虽然重置了宿主(下次可起新子进程),但**已物化的视图句柄仍指向死掉的 client** → 之后每次调用都命中 `call()` 的 `dead` 检查,永远报 "browser host is not running"。会话元数据(session id / tab)仍在 → 半死态;只有新建会话(新视图句柄)才会重新物化 → 手动 reset/open 后"恢复"。

## 改动

| # | 改动 | 说明 |
|---|---|---|
| 1 | `remote-host.ts` 新增 `HostGoneError` 标记错误 | `fail()` 与 `call()` 的 dead 检查、`ensureView` 的 host 缺失全部标记为 host-gone,与页面级错误区分 |
| 2 | `DeferredRemoteView` 新增 `withRecovery`:宿主已死时丢弃物化缓存 → 对新子进程重建视图 → **重试该操作恰好一次** | 存活会话在宿主死亡后的**第一次调用**即自动拉起新宿主并重试,不再永久报 "browser host is not running";页面级错误不触发重建 |
| 3 | `ElectronChildClient` 支持注入 spawn 可执行文件(测试缝) | 默认行为不变(`resolveElectronPath()`);供无 Electron 环境的集成测试使用 |
| 4 | 子进程意外退出时父侧输出一条日志 | 可观测性:宿主"已死 / 将重启"一目了然 |
| 5 | 新增 `tests/remote-host-recovery.test.mjs` + `tests/fixtures/fake-host-child.mjs` | 用纯 Node 的假子进程(与 host-main.js 同协议)实测:同一视图句柄在子进程崩溃后自动重启并重试成功——旧代码下该句柄会永久失败 |
| 6 | 文档同步(README 中英、user-guide、architecture) | 「崩溃后旧会话失效需 reset 重建」改为「崩溃后会话自动重建,仅页面状态丢失」 |

## 说明

- **未采用**把浏览器子进程改成 DSH 服务受管子进程(生命周期随 DSH 启停)——那是 DSH 宿主层的架构职责,不在插件能力内;插件的等价保障是:父进程断开时子进程自动退出(已有,不留孤儿),宿主死后会话在下次调用自动重建。
- **未加心跳/看门狗**:子进程事件循环被卡死(RPC 无响应)与"进程已死"是两种情形;本次修复覆盖"进程已死"这一明确缺陷。卡死场景由 provider 的 withTimeout + terminateExecution 打断兜底。

## 验证

- `tsc --noEmit` 零错误(有/无 electron 包两种环境);
- `node --test tests/*.test.mjs` **22 项全部通过**(新增 1 项回归测试);
- 回归测试实测日志链路:`__die` → ECONNRESET → "browser host gone; will restart on next use" → 重新拉起 → 重试成功。

**状态**:已提交本地,未 bump 版本、未发布(发布时 bump)。

---

# 第十二轮:resolveElectronPath 排除打包应用(2026-08-27)

## 背景

issue #6 报告:0.1.19 在 DSH Desktop(打包的 Electron 应用)上 `browser_*` 报 `browser host exited (code=0)`。`resolveElectronPath()` 能找到"某个 electron",但选中的是**打包的宿主应用 exe**——spawn 它不会按脚本参数拉起,而是启动第二个 DSH Desktop 实例 → 命中单实例锁 → 秒退 code=0,报错完全不指向根因。

## 根因(三层,报告者已定位)

1. **layer 0 抢跑**:插件运行在 DSH Desktop 主进程内,`process.versions.electron` 已设置 → 直接返回 `process.execPath` = 打包的 DSH Desktop.exe;
2. **layer 1 在 Electron 主进程内失效**:`require('electron')` 解析为内置 API 模块(非 npm 包路径),bundled 探测永不命中;
3. **layer 4 同样选错**:`isElectronBinary()` 把 `resources/app.asar` 存在即判定为 electron → 祖先树里的 DSH Desktop.exe 被当作可复用二进制。

## 改动

| # | 改动 | 说明 |
|---|---|---|
| 1 | 新增 `isBareElectron()`:旁有 `resources/app.asar` 即**打包应用**,不可按脚本参数拉起,一律排除 | 裸 electron(dev 模式 `electron.exe`、`resources/electron.asar`/`default_app.asar` 而无 `app.asar`)才可 spawn |
| 2 | layer 3(当前进程复用)与 layer 4(祖先树)都改为**仅裸 Electron** | DSH Desktop.exe 被正确跳过,不再秒退 |
| 3 | layer 0 改为**bundled 纯文件系统探测**(`bundledElectronBinary()`),置于最优先 | 不依赖 `require` 语义(主进程内解析为内置模块)、不触发 electron 44+ 懒下载(probe 保持无副作用);覆盖普通 node_modules 布局 + pnpm store(`node_modules/.pnpm` 与 `.pnpm` 两种路径) |
| 4 | 定位顺序重排:bundled → `ELECTRON_PATH` → 锚点最新者 → 当前进程裸宿主 → 祖先树裸宿主 | 打包 DSH Desktop 的正确路径是随插件安装的 electron 44 二进制;dist 缺失时给出明确报错(提示 `npx install-electron` / `ELECTRON_PATH`),不再 silent 秒退 |
| 5 | 新增 `internals` 测试钩子(镜像 tool-browser 惯例)+ `tests/electron-resolution.test.mjs` | 打包应用(含名为 electron.exe 但带 app.asar 者)一律 false;裸 electron 为 true |
| 6 | 文档同步(README 中英、user-guide、architecture) | 定位顺序更新 + 「打包应用不参与复用」说明 |

## 说明

- **DSH Desktop 行为变化**:不再复用宿主打包 exe(那是 #4 修复在打包宿主上的漏洞);0.1.18+ 插件自带 electron 包,优先用它的 dist 二进制——首次使用需触发 44+ 懒下载(`npx install-electron` 或首次 require),报错已给出指引。
- **dev 宿主不受影响**:裸 electron 的 dev 宿主(如 `electron .` 的开发环境)仍走 layer 3/4 复用宿主二进制,零安装。

## 验证

- `tsc --noEmit` 零错误(有/无 electron 包两种环境);
- `node --test tests/*.test.mjs` **23 项全部通过**(新增 1 项打包判定回归测试);
- 本机实测:`resolveElectronPath()` 返回 `node_modules/electron/dist/electron.exe`(bundled 优先,非 `process.execPath`);`isBareElectron(node.exe)` = false。

**状态**:已提交本地,未 bump 版本、未发布(发布时 bump)。

---

## 第二次全面复审加固(2026-08-27)

对第十一、十二轮改动换角度重审(并发时序 / 跨平台 / 子进程侧),发现并修复第一轮审查漏掉的问题:

| # | 问题 | 修复 |
|---|---|---|
| 1 | **并发恢复双重建竞态**:child 死时同一句柄上有两个并发 op,两个 catch 各自重建 → 对新 child 发两次 `createView(同 id)` → host-main 覆盖 map 并再挂一个 WebContentsView → 第一个视图泄漏(堆叠、不可销毁) | host-main 的 `createView` 幂等化:同 id 已存在直接回 ok,双重建收敛到同一视图 |
| 2 | **isBareElectron 在 macOS 上失效**:resources 目录检查用 `dirname(exe)/resources`,而 macOS bundle 的资源在 `Contents/Resources` → macOS dev 宿主被误判为非裸 electron,宿主复用失效 | darwin 检查 `Contents/Resources`;打包判定扩展到解包 `app` 目录;「无 resources 目录」排除 portable(全平台一致,测试平台无关) |
| 3 | **anchors 探测在 Electron 主进程内可返回内置名** `require.resolve('electron')` → `'electron'`(非路径),`electronExeBeside` 退化为检查 CWD 相对路径 | 加 `isAbsolute` 守卫,非绝对路径一律跳过 |
| 4 | **dispose 期间 in-flight 重建可 spawn 僵尸 child** | `ensureView` 加 disposed 守卫,disposed 后直接抛 host-gone |
| 5 | 新增测试:解包 `app` 目录的打包应用判定;既有打包/裸/portable 断言保持全平台一致 | |

**验证**:`node --test tests/*.test.mjs` **24 项全部通过**;lib(src+host-main)重建同步;本机实测解析行为不变(bundled 优先、node.exe 非 bare)。

**状态**:已提交本地,未 bump 版本、未发布(发布时 bump)。

---

# 项目整体交叉复审(2026-08-27)

超出两份 issue 的范围,对整个项目做系统性重审:provider.ts 全部 2167 行、tool-browser 工具层(会话/白名单/参数)、browser seam(runtime.ts + types.ts)、provider↔host-main 协议逐字段比对、错误流。结论:协议两端 10 个 op 的消息形状完全匹配(含 hello 认证与 userAction 单行通知),tool 层的会话去重(pendingOpens)与 agent 绑定生命周期正确,seam 的 provider 选择语义与 close() 的容错吞没符合契约。

## 发现并修复

| # | 问题 | 修复 |
|---|---|---|
| 1 | **dispose() vs start() 僵尸 child 竞态**(第二次复审的 disposed 守卫只挡住了 ensureView 入口):恢复路径会在 dispose 清空状态后重新进入 `ready()` → `start()` 从 listen 挂起点恢复,新建 server 并 **spawn 出一个没人会 kill 的 electron child**(`onChildExit` 在 disposed 时提前返回,`dispose()` 又已跑完) | `ready()` 入口 disposed 快速失败;`start()` 在 spawn 完成后复检 disposed 并完整自清理(kill child + close server);`ensureView` 在 `ready()` 之后复检 disposed |
| 2 | **pendingSocket 泄漏**:三处(onChildExit / ready 失败清理 / dispose)都只把 `pendingSocket` 置 undefined,不 destroy | 统一改为 `destroy()` 后再置空 |
| 3 | 新增回归测试:dispose 后的宿主拒绝操作且不再 spawn(旧守卫下第一次调用会真实拉起 child 并留下僵尸窗口) | `tests/remote-host-recovery.test.mjs` 新增 dispose 快速失败用例 |

## 确认无问题(交叉审查覆盖面)

- **协议比对**:客户端 `command/capture/download/flushAuth/restoreAuth/userActionError/groupView/showView/destroyView/createView` 与 host-main 各 case 的字段读取逐一匹配;hello 认证前命令排队、乱序 hello 拒绝、2 秒 token 等待兜底均正确;
- **生命周期**:`ready()` 失败自清理(promise 身份校验防误杀新启动)、`onChildExit` 保留 views map(配合 #5 自愈)、`kill()` 幂等;
- **withRecovery 并发**:双 catch 交错最多产生两次 createView(子进程幂等收敛),重试有界;
- **tool 层**:每 context 状态隔离、`assertAllowed` 白名单、`browser_restrict` 自身始终放行、history 脱敏;
- **seam**:选择语义无注册顺序依赖,`close()` 对四类 provider 缺失错误吞没为 no-op。

**验证**:`node --test tests/*.test.mjs` **25 项全部通过**;`tsc --noEmit` 有/无 electron 包两种环境零错误;lib 重建同步。

**状态**:已提交本地,未 bump 版本、未发布(发布时 bump)。

---

## 0.1.20 发布(2026-08-28)

bump `0.1.19 → 0.1.20`,将第十一轮(issue #5 会话自愈)、第十二轮(issue #6 打包应用排除)与三轮审查加固随版本发布(tag `v0.1.20`)。README 中英同步:更新记录新增三行、Electron 定位顺序与环境要求与修复后的代码对齐(打包宿主不复用、bundled 优先、ELECTRON_PATH 最优先)、验证版本表 bump 0.1.20。

**验证**:`tsc` 构建零错误;`node --test tests/*.test.mjs` **25 项全部通过**。

---

## 第十三轮(2026-08-28,issue #7 macOS 输入框无法键入)

**根因**:0.1.16 引入的 `4a13e20 fix(host): route keyboard focus to the clicked view on Windows` 把 Windows 专属 workaround(`wireFocusRouting` mousedown 焦点引导 + 窗口 `focus` 时恢复上次视图焦点,针对 electron#28163)无平台判断地应用到所有平台。macOS/Linux 原生会把键盘输入路由到被点击的视图,在 mousedown 的 `input-event` 里强制 `webContents.focus()` 反而与原生 click-to-focus 打架,页面输入框收不到键入字符。0.1.15(无此代码)正常、0.1.16+ 异常,与报告者降级 0.1.15 即恢复完全吻合。

**修复**:两处 Windows 专属焦点逻辑加 `process.platform === 'win32'` 门——非 Windows 平台恢复 0.1.15 的原生行为,Windows 保留 workaround(修复 #6 期间引入的工具栏/页面点击聚焦行为不变)。

**验证**:`tsc` 构建零错误;`node --test tests/*.test.mjs` **25 项全部通过**;lib 重建同步。

**状态**:已改未提交,未 bump 版本、未发布(发布时 bump)。

---

## 第十四轮(2026-08-28,issue #8 window.open/target=_blank 覆盖当前视图致 403)

**根因**:`setWindowOpenHandler` 把所有 HTTP(S) 弹窗直接 `loadURL` 到当前视图并 deny——原页面被覆盖、opener 上下文丢失,依赖新窗口携带 token/referer 的页面(门户「工作台」类跳转)被后端判无权限返回 403。报告者定位准确。

**修复**(采纳报告者方案 + 一个防御分支):HTTP(S) 弹窗改为 `sendUserAction({ type: 'newTab', windowId, url })`——父进程 provider 的 newTab 动作在同一会话窗口建新标签、导航并计入会话历史,原页面与 opener 上下文保留;新标签成为活动标签,agent 的 snapshot 自然跟随。未分组的共享窗口视图(无会话归属,防御路径)保留旧的 loadURL 行为避免退化。非 HTTP(S) 弹窗(OAuth/mailto/自定义协议)仍放行系统处理。附带修正:旧 loadURL 路径绕过父进程历史记录,新路径走 `openUrl` 正常记账。

**验证**:`tsc` 构建零错误;`node --test tests/*.test.mjs` **25 项全部通过**(父侧 newTab user-action 已有回归覆盖);lib 重建同步;README 中英弹窗行为描述同步。

**状态**:已改未提交(#7 + #8 两轮),未 bump 版本、未发布(发布时 bump)。

---

## 0.1.21 发布(2026-09-02)

bump `0.1.20 → 0.1.21`,将第十三轮(issue #7 macOS/Linux 输入框无法键入)与第十四轮(issue #8 window.open/target=_blank 覆盖当前视图)随版本发布(tag `v0.1.21`)。README 中英同步:更新记录新增三行、验证版本表 bump 0.1.21、弹窗行为描述与修复后的代码对齐。

**验证**:`tsc` 构建零错误;`node --test tests/*.test.mjs` **25 项全部通过**。

---

## macOS 二进制探测修复(2026-09-09,issue #9 / #14)

**根因**:`electronDistExe()` 只探测 `dist/electron(.exe)`,而 macOS 的 Electron 二进制在 bundle 内部(`dist/Electron.app/Contents/MacOS/Electron`)。bundled 与 profile/anchor 两条解析层共用这个探测函数,于是 macOS 上永远定位不到二进制,任何 `browser_*` 调用都以 "no usable browser provider is registered"(或 "cannot locate the Electron binary")失败。

**修复**:在共用的平台探测里补上 darwin 候选路径,两层同时受益;新增覆盖该路径的回归测试。

**验证**:`tsc` 构建零错误;`node --test tests/*.test.mjs` **26/26 全部通过**(含新增的 macOS 布局用例);lib 重建同步。

**状态**:已提交并推送(`8bef6f8`,upstream master),**尚未随版本发布**(npm 最新仍为 0.1.21)——macOS 用户需等下一次发版,或从 git 安装。

---

## 第十五轮(2026-09-16,issue #11 工具栏脚本解析期 SyntaxError 导致整个工具栏失效)

**根因**:`host-main.ts` 的工具栏内联脚本用 `const bridge = window.bridge` 取 preload 通过 `contextBridge.exposeInMainWorld('bridge', …)` 装上的句柄。`exposeInMainWorld` 装的是**不可配置**的全局属性,而全局作用域再声明同名 `const`(或 `let`/`class`)会命中规范里的 `HasRestrictedGlobalProperty` —— 这是**解析期 early error**,整段 `<script>` 一行都不执行:`tb`/地址栏/回退前进刷新/新标签/标签条/错误条全部失效(报告者的根因分析完全正确)。

**修复**:两件一起做,而不只改名 ——

1. 整段脚本包进 IIFE,所有绑定落进函数作用域:这一类与 `exposeInMainWorld` 全局的冲突从结构上不可能再出现(以后新增 expose 也不会重演);
2. 局部名改为 `tb`,断掉"照抄 `const bridge`"的习惯(报告者建议);
3. 注释写明为什么不能改回顶层 `const`,并注明该段位于 TS 模板字符串内(反引号会触发 TS1005)。

**验证**:新增 `tests/toolbar.test.mjs`(3 用例)—— 从**随包发布的** `lib/browser-electron/host-main.js` 里按 JS 语义解析出 `TOOLBAR_HTML` / `TOOLBAR_PRELOAD`,再在 `vm` 里真执行:全局按 `contextBridge` 的方式装成 non-configurable,配一套 stub DOM。用例 1「脚本在 contextBridge 全局下解析并接线」、用例 2「显式复现 #11 故障模式」(对未修版本抛 `Identifier 'bridge' has already been declared`,与 CDP 抓到的一字不差)、用例 3「全局作用域零声明」是真守卫。顺带审计:全仓只有这一处内联 `<script>`,工具栏 HTML 无内联 `on*=` 与 `javascript:` URL,IIFE 包裹不破坏其它绑定。

---

## 第十六轮(2026-09-16,issue #10 自托管三连:空快照 / 点击静默失效 / 崩溃不自愈)

**缺陷 1 · `browser_open` 返回「有标题、0 个交互元素」的空快照**

- 根因:`Page.navigate` 在导航 commit 时就 resolve,而工具层紧接着取快照,此时新文档已 commit(`location.href`/`document.title` 已是新的)但 DOM 尚未解析 → 标题正确、元素为空。
- 修复:`navigate()` 先读导航前的文档指纹(`performance.timeOrigin`),导航后在有界 5s、best-effort 前提下等新文档 `readyState ∈ interactive/complete`。指纹用于区分「同 URL 重载」与「A→B→A 重定向」,不会把旧文档误判成新文档;commit 期间 `Execution context was destroyed` 继续轮询而非放弃;`reload()` 与 back/forward 同样处理。成本受控:文档看着已 settle 但指纹未变(同文档/锚点跳转)只等 150ms grace,不烧光预算。

**缺陷 2 · 点击静默失效(报成功但页面收不到任何事件)**

- 根因:`showViewInWindow()` 只对**已存在**的视图置可见,而宿主侧 `showActive` 是 fire-and-forget;新标签页里 `newTab()` 的 `showActive()` 与子进程 `createView` 竞争——`showView` 先到时 `windowOfView(viewId)` 查不到视图、静默跳过,视图随后才创建,于是从未被 present。没有显示表面的 `WebContentsView`,Chromium 会静默丢弃合成的 `Input.*` 事件(`Runtime.evaluate` 不受影响,所以快照/执行都正常,只有点击与输入无效),而工具层无从区分"成功"与"无效"。
- 修复:新增**等待式** host seam `presentView?(handle, label)`:先 materialize 视图,再 `showView`,最后发一个 ping 屏障;同时把子进程消息处理改为严格串行(原 `void handle(...)` 会让 op 互相超车)。`click()`/`type()`/`key()` 在派发任何 `Input.*` 前调用它,present 不了就报 `BROWSER_VIEW_NOT_PRESENTED` 并带原因,不再假报 "Clicked."。

**缺陷 3-A · userData 隔离被未闭合的文档注释吞掉**

- 根因:`host-main.ts` 的块注释缺少收尾 `*/`,`try { app.setPath('userData', …) }` 整段被注释吞掉,产出物里根本没有这段代码。
- 修复:闭合注释,`app.setPath('userData', join(base, 'dsh-builtin-browser-host'))` 已是真实代码(已在发布产物中核对)。

**缺陷 3-B · 新建视图无渲染进程时 CDP 永不 settle(「宿主重启后不自愈」卡死的那一步)**

- 根因:新建的空白视图还没有可响应的渲染进程,而宿主重启后的第一个动作就是读 `location.href` → 命令永不 settle,表现为一串 timeout。
- 修复:`createView` 在应答前先有界(3s)加载 `about:blank`,视图一存在就有可响应的渲染进程。

**补充修复**

- 导航后第一次输入被丢:`did-navigate` 给视图打 `needsRepresent` 标记,`showViewInWindow` 对带标记的视图强制走一次 hide/show + remove/add —— 原来「已经可见就跳过」的防闪烁快速路径,恰好把新渲染进程建立显示表面这一步跳掉了。
- 宿主侧 `command` 加 20s 有界超时:渲染进程卡死得到明确错误而不是挂死。
- 子进程 stderr + 退出码/信号落到 `$DSH_HOME/logs/dsh-builtin-browser-host.log`(2MB 自截断):纯 `dsh web` 自托管场景终于能自助排查宿主崩溃循环。
- `locateTab()` 同时接受裸 uuid 与 `tab:<uuid>`,消除自相矛盾的 "is not open in this session"(却把该 tab 列出来)。

**验证**:`tsc -p tsconfig.json` 零错误;由 `src/` 重新编译 `lib/` 与已提交产物**逐字节一致**(本仓库提交 lib 产物);`node --test tests/*.test.mjs` **31/31 全部通过**(未修版本 739ms → 修复后约 993ms,无明显变慢),其中新增 2 条针对缺陷 1/2 的回归测试对未修版本失败、对修复版本通过(真守卫);行为脚本模拟 commit→loading→interactive 时 navigate 轮询 3 次才返回(证明真的等了解析),同文档导航 152ms 返回(证明没卡满预算)。

**边界**:本环境起不了 Electron,未做真机点击冒烟;缺陷 3-A/3-B、导航后首次输入、`locateTab` 按代码 + 产物核对验证,缺陷 1/2 有真测试兜底。Windows 上手动确认一次工具栏与首击行为仍然值得。

**状态**:第十五、十六两轮随一次提交落库(源码 + lib 产物 + 测试);未 bump 版本、未发布(发布时 bump)。宿主侧改动需推送并重装依赖、重启浏览器宿主子进程后才在安装副本上生效。

---

## 第十七轮(2026-09-16,issue #13 截图 savePath 沙盒逃逸 + 下载目录本地化)

**根因**:`browser_screenshot` 的 `savePath` 直接 `writeFileSync`,不走任何准入 —— 可写到 DSH 进程有权限的任意路径(工作区之外、`$HOME`、`/.bashrc` 等),并会静默覆盖已存在文件(报告者实测把一个 13 字节文本文件覆盖成 17KB PNG)。而 `browser_download` 自第一轮就有准入(仅 HTTP(S)、绝对路径、`downloadDir` 限定),两条写盘路径的准入不对称,等于从截图侧绕过了只读沙箱的写保护。

**修复**:抽出唯一的准入门 `admitSavePath(savePath, kind)`,下载与截图共用同一套规则 ——

1. 必须为绝对路径;
2. 解析后必须位于 `downloadDir` 内(大小写不敏感比较,拒绝 `..` 逃逸);
3. 目标不得已存在:绝不静默替换现有文件(原有内容不可恢复,且该目录可能存放用户自己的文件),换一个文件名即可。

截图路径另外补上父目录自动创建(`mkdirSync(dirname(target), { recursive: true })`),与下载"自动建目录"的行为对齐。准入失败按操作分别报 `BROWSER_DOWNLOAD_BLOCKED` / `BROWSER_SCREENSHOT_BLOCKED`(既有错误码保持不变)。

**下载目录本地化**:默认下载目录不再写死 `~/Downloads`,改为按序探测 —— 配置的 `downloadDir` → 存在的 `XDG_DOWNLOAD_DIR`(freedesktop 标准,中文 Linux 桌面写的就是它)→ home 下第一个存在的 `Downloads`/`下载`/`下載` → 回退 `~/Downloads`(首次使用时创建)。中文桌面不再需要手动配置 `downloadDir`。

**文档同步**:`browser_screenshot`/`browser_download` 的 `savePath` 参数描述、README 中英、`docs/tool-reference.md`、`docs/user-guide.md` 均改为"限定在 `downloadDir` 内且不覆盖已有文件";`downloadDir` 配置行的默认值与适用范围(下载 + 截图)一并更新。

**验证**:`tsc` 构建零错误;新增 `tests/save-path-admission.test.mjs` 4 个用例 —— 截图越界/相对路径/`..` 逃逸被拒、截图正常写入且拒绝覆盖、下载同样拒绝覆盖、中文目录(显式配置与 `XDG_DOWNLOAD_DIR` 默认值)可用且仍受限;`node --test tests/*.test.mjs` **35/35 全部通过**(原 31 项保持通过;两条下载准入测试顺带改用临时目录,不再依赖 `~/Downloads`/`C:/dl` 的真实状态)。

**行为变更提示**:下载现在同样拒绝覆盖已存在文件(此前会覆盖)。这是与截图对齐同一准入门时的刻意选择;需要替换同名文件时换一个文件名。

**状态**:已改并随本次提交落库(源码 + lib 产物 + 测试 + 文档);未 bump 版本、未发布(发布时 bump)。

---

## 0.1.22 发布(2026-09-16)

bump `0.1.21 → 0.1.22`,把此前未发版的全部修复随一个版本交付:macOS 二进制探测(issue #9 / #14)、第十五轮(issue #11 工具栏解析期 SyntaxError)、第十六轮(issue #10 自托管三连)、第十七轮(issue #13 截图 savePath 逃逸 + 下载目录本地化)。tag `v0.1.22`。

README 中英同步:更新记录新增五行;`browser_download`/`browser_screenshot` 的 `savePath` 限制与 `downloadDir` 默认值(含本地化目录)说明对齐;崩溃自愈条目补上 `about:blank` 预加载、20s 命令超时与宿主日志路径。

**验证**:`tsc` 构建零错误;`node --test tests/*.test.mjs` **35/35 全部通过**;`lib/` 由 `src/` 重新编译后与提交产物逐字节一致。

---

## 第十八轮(2026-09-20,Windows 真机三连:页面被判定不可见 / 首击丢失 / 首键丢失 + 探测自愈 + 定位失败可读性)

本轮在真实 Windows 11 + Electron 44.0.0 自托管宿主(`dsh web` profile)上实测,缺陷 1–4 都是「CDP 报成功、页面什么都没收到」这一类:快照与脚本执行始终正常,只有输入无效,因此从工具输出完全看不出区别。缺陷 5 是修好之后照真实调用走一遍才撞出来的报错可读性问题。

**缺陷 1 · 页面被 Windows 判定为「不可见」,整站停帧且所有合成输入被丢**

- 根因:Chromium 在 Windows 上的 `CalculateNativeWinOcclusion` 特性会把被其他窗口遮挡的窗口置为 `Visibility::HIDDEN`。插件窗口长期排在人的窗口之后 → 页内 `visibilityState` 恒为 `"hidden"`、`requestAnimationFrame` 一帧都不发,而 `RenderWidgetHostImpl::CanReceiveInput()` 同时返回 false,于是每一条 `Input.dispatchMouseEvent` / `dispatchKeyEvent` 都被渲染端**静默丢弃**,CDP 依旧回 `{}`。
- 修复:子进程在 `app.whenReady()` 之前追加 `disable-features=CalculateNativeWinOcclusion`(仅 `win32`,其他平台行为不变)。验证:窗口仍排在后序时 `visibilityState` 回到 `"visible"`、帧持续产出。

**缺陷 2 · 新视图的第一次点击落空,第二次才生效**

- 根因:`click()` 只发 `mousePressed` + `mouseReleased`,没有前置 `mouseMoved`。Chromium 对合成按下事件是按 widget 当前 hover 目标路由的(未先移动就会路由到旧位置/无目标),首次点击被丢。
- 修复:改为 **move → press → release**(见 `provider.ts` 的 `send()` 辅助与 `CdpMouseParams`);新增回归测试断言派发序列严格为 `['mouseMoved','mousePressed','mouseReleased']`。
- 顺带实测点击投递延迟:6 次采样,`click()` resolve 后效果立即可见(往返 6–110ms),因此**不加** settle 或重试步骤。

**缺陷 3 · 键盘首键丢失(`browser_key` 第一次调用无效)**

- 根因:新建的视图从未持有 web focus,`Input.dispatchKeyEvent` 无处投递,而 CDP 仍回 `{}`。页内 `document.hasFocus()` 两种情况都读 `true`,不能当信号用。
- 修复:宿主新增 `focus` op(`webContents.focus()`,返回是否已聚焦),view handle 接口加可选 `focus?()`(DSH Desktop 宿主与既有测试替身不实现也照常编译),`provider.key()` 在派发前 best-effort 调用 `focusView()`。焦点落地是异步的:同一轮内紧随派发的键仍会被丢,所以**只在焦点确实需要移动时**等 `FOCUS_SETTLE_MS`(80ms)。窗口激活(`win.focus()`)试过,证明多余,已去掉以免抢前台。
- 实测(真实宿主,进程内第一个视图、且键盘是该视图收到的第一个输入):修复前 `[]`,修复后 `["keydown:Escape","keyup:Escape"]`;冷 Escape / 冷 Enter / 先执行脚本再按键等四种组合全部落屏。

**缺陷 4 · Electron 探测的「失败」被永久缓存,provider 再也无法自愈**

- 根因:`available()` 把失败结果按宿主生命周期缓存,而 provider 选择每进程只发生一次。Electron 到位晚于 DSH 启动(懒下载、pnpm 拦下 postinstall 等)时,此后每次 browser 调用都报 `no usable browser provider is registered`,只能重启 DSH。
- 修复:成功仍永久缓存;失败改为冷却窗口(默认 30s,可用 `DSH_BROWSER_PROBE_RETRY_MS` 调整)后重探,晚到的 Electron 自己就能被接上。`resolveProvider()` 的报错同时区分「一个 provider 都没注册」与「注册了但自报不可用」,后者附上可执行处置(`npx install-electron` / `ELECTRON_PATH`)。新增 `tests/electron-probe.test.mjs`:失败不重扫、窗口过后重探并成功、成功后不再扫(构造器第三参为探测 seam)。
- 实测:插件目录布局下探测返回 `available=true`(profile 内 `electron@44.0.0` 带 `dist/electron.exe`)。

**缺陷 5 · 定位失败被外层超时掩盖,报错说不出「查了什么」**

- 根因(两条凑在一起):`buildTargetScript` 生成的页内脚本会把预算**轮询到底**才回答,而 `runTargetScript` 的外层超时用的是**同一个**预算 —— 两边同一刻到期,外层那句 `browser: click timed out after 10000ms` 抢先返回,页内已经写好的判词(哪个选择器、哪种策略没找到)永远发不出来。另一条:css/xpath **解析失败**(选择器根本不合法)被写成 `return null`,也就是「还没找到」,于是对着一个永远不可能变合法的选择器把预算轮完。
- 修复:①解析失败即刻终止 —— 返回 `invalid CSS selector "…" (…)` / `invalid XPath …`,不再重试;②外层预算改为页内预算 + `TARGET_SCRIPT_GRACE_MS`(2s),让页内判词赶得上;③未命中判词补上提供方**实际采用的策略**(`by` 缺省即按 css,判词里就写 `"by":"css"`)与实际耗时;④`scrape` 的 item 选择器同样改成立刻失败并给同样的措辞。
- 实测(真实宿主 + 本地页):同一个漏写 `by` 的调用,修复前 `browser: click timed out after 10000ms`;修复后 `browser: click failed: element not found: {"value":"Learn more","by":"css"} (looked for 10000ms)`;`div[` 这类不可解析选择器 **2ms** 返回 `invalid CSS selector "div[" (… is not a valid selector.)`。
- 说明:**未**改成「页面加载完就只试一次」。合法选择器在 SPA 注水完成后才出现是常态,提前判死会伤掉真正的等待场景 —— 这里只把「说不清原因」修成「说清原因」,不缩短等待。
- 新增 3 条单测跑在**真正执行**页内脚本的小 DOM(`node:vm` + 会解析选择器的 `querySelectorAll`)上:解析错误只试一次且一个鼠标事件都不派发、xpath 解析错误单独命名且不回落到 css、合法但不存在的选择器确实逐轮轮询并给出带策略的判词。

**环境备注(未改代码)**:pnpm v10+ 默认不执行依赖 install 脚本,`electron` 的 postinstall(下载二进制)会被 `allowBuilds` 门拦下 —— 包在但 `dist/electron.exe` 不在,正是缺陷 4 的那类触发场景;`npx install-electron` 或放行构建即可。另外所有宿主实例共用一个 Chromium userData(`$DSH_HOME/dsh-builtin-browser-host`,代码注释本身也点了锁的问题),同时开多个宿主实例会在 profile/GPU cache 锁上互相争用,表现为偶发一次操作不生效、单独运行不复现;建议按宿主实例分目录,本轮未改。

**验证**:`tsc -p tsconfig.json` 零错误;`node --test tests/*.test.mjs` **47/47 全绿**(新增 7 条:3 条键盘聚焦(次序 / 宿主无 `focus` / 聚焦抛错也不影响按键)+ 1 条探测冷却窗口 + 3 条定位判词);真实宿主端到端脚本 **17/17**(新增一步:从未被点击过的页面收到第一个键);真实宿主定位判词脚本 **4/4**(合法但不存在 / 解析错误即刻终止 / 文本目标仍可点击 / 判词抢先于外层超时)。

**边界与状态**:未 bump 版本、未发布(发布时 bump)。缺陷 1 仅影响 Windows,缺陷 2/3/4 与平台无关,但 macOS / Linux 真机未复测。

---

## 第十九轮(2026-10-01,DSH 0.2.0-rc.2 兼容性)

**背景**:DSH 进入 0.2 线(`@deepseek-ai/dsh@0.2.0-rc.2`,peer 包 `dsh-llm` / `dsh-tools` / `dsh-system-prompt` 同步到 `0.2.0-rc.2`),而插件此前的兼容性声明是 `>=0.1.1-rc.1 <0.2.0` —— 声明层面把 0.2 挡在外面(DSH-Store 会据此判定不兼容)。

**核对与实测**:插件的运行时依赖面很窄 —— `@deepseek-ai/cordis`(`Context`/`Service`)、`@deepseek-ai/dsh-tools`(`defineTool`)、`@deepseek-ai/dsh-llm`(`HarnessError`)、`@deepseek-ai/schemastery`。在**真实 0.2.0-rc.2 宿主**上跑通了完整链路:`browser_session` 返回会话与标签;`browser_open https://example.com` 导航成功并返回快照元素;`browser_screenshot` 三态验证 —— 越界路径被 `must be inside downloadDir "C:\Users\<user>\Downloads"` 拒绝、合法路径写入成功、同名文件被 `refusing to overwrite existing file` 拒绝。结论:核心 API 未发生破坏性变更,**无需改代码**。

**改动**:`peerDependencies` 里三个 dsh 包的范围由 `^0.1.1-rc.2` 改为 `>=0.1.1-rc.2 <0.3.0`(`cordis` 的 `^4.0.1`、`schemastery` 的 `^3.18.1` 本已覆盖 0.2 所用的 4.0.4 / 3.18.4);`dsh.compatibility.dsh` 由 `>=0.1.1-rc.1 <0.2.0` 放宽为 `>=0.1.1-rc.1 <0.3.0`;`dshReleases` 增加 `0.2.0-rc.1` / `0.2.0-rc.2` = `compatible`。

**验证**:`tsc` 零错误;`node --test tests/*.test.mjs` **47/47 全绿**;上述真实宿主端到端三态验证。

**状态**:已改未提交,未 bump 版本、未发布(发布时 bump)。

---

## 0.1.23 发布(2026-10-01)

bump `0.1.22 → 0.1.23`,把**第十八轮**(PR #15:Windows 合成输入三连 —— 遮挡导致输入被丢弃 / 首击丢失 / 首键丢失,外加 Electron 探测自愈与定位判词可读性;此前已合入 master 但一直未发版)与**第十九轮**(DSH 0.2 兼容性声明)随版本发布,tag `v0.1.23`。

README 中英同步:更新记录新增两行;兼容性说明从 `<0.2.0` 更新为覆盖 0.2 线。

**验证**:`tsc` 构建零错误;`node --test tests/*.test.mjs` **47/47 全部通过**;真实 `dsh web` 0.2.0-rc.2 宿主上跑通会话 / 导航 / 快照 / 截图三态。

---

## 第二十轮(2026-10-01,浏览历史持久化 / 设置栏 / 可视化鼠标 / 收尾语义)

**背景**:使用反馈集中在四件事 —— 浏览器操作后的收尾不符合预期、访问过的页面事后无从追溯、展示方式打扰、以及看不到 agent 究竟在操作哪里。本轮按"不依赖宿主新接口的先做"落地,并为桌面端侧栏集成留出可降级的位置。

**1. 浏览历史持久化(新增 `browser_visited` 工具)**

- 新模块 `src/browser-electron/history-store.ts`:追加式 JSONL,落在浏览器 profile 旁(`$DSH_HOME/dsh-builtin-browser-host/history.jsonl`),与 cookies 同一套持久化规则 —— 关掉界面、重启 DSH 都还在;截断或损坏的行只丢那一行,不会毁掉整份历史。
- 记录点:`navigate` / 前进 / 后退 / 刷新,在 `settleDocument` 之后读 `location.href` + `document.title` 写入;写入是 fire-and-forget(历史永远不拖慢、也不弄挂一次导航),`about:` / `devtools:` 不计入。保留上限 **5000 条或 90 天**(先到者为准),超限自动裁剪。
- 工具层新增 **`browser_visited`**(可按域名过滤、限量);重开页面沿用现有 `browser_open`。现有 `browser_history`(会话内操作日志,内存态)语义不变,两者分工写进 README。
- 配置:`history: { enabled, maxEntries, maxAgeDays, file }`。

**2. 设置栏(客户端插件 + 设置端点)**

- 新增 `client.js`(手写 ModuleLoader bundle)与 `package.json` 的 `dsh.client` 声明(`platform: web`,inject `dsh-client-locale` / `dsh-client-ui-slots` / `dsh-client-ui-settings`),注册到 `settings.section` 插槽并取 `order: 60` —— 排在宿主自带栏目(最靠后 `order: 40`)的**下面**。
- 服务端:`src/browser-electron/settings-store.ts`(设置文档:字段逐个校验、未知键丢弃、损坏文件按默认值处理、mtime 变化即重读)+ `entry.ts` 中的 `GET/PUT /dsh-builtin-browser/settings`(带**同源防护**与 64 KiB 体积上限)。
- **开关实时生效**:provider 通过 `settings: () => store.get()` 每次读取,不重启即改变行为(实测:关掉历史后新访问不再记录,既有记录保留)。
- 开关清单:保留浏览历史 / 保留 cookies / 侧栏自动展开(每轮一次)/ 会话结束时关闭浏览器 / 显示可视化鼠标 / 视觉策略(Auto 或纯非视觉)/ 允许读取凭据;面板同时显示设置文件路径便于排查。

**3. 可视化鼠标(新增 `src/browser-electron/virtual-cursor.ts`)**

- 页面内叠加层(不动系统鼠标):`position: fixed` + 视口坐标 —— 与元素定位的 `getBoundingClientRect`、`Input.dispatchMouseEvent` 处于同一坐标空间。**全部内联样式 + Web Animations**,不使用 `<style>` 元素,否则页面的 `style-src` CSP 会把它拦掉。
- 落点来源:`buildTargetScript` 统一在脚本返回值上附加元素中心 `__point`,于是 `click`(语义与坐标两种)、`type`、`setValue`、`check`、`select`、`clear` **都有落点** —— DOM 级操作不再"看不见"。已有 x/y 的 click 不受影响(附加键名不覆盖)。
- 语义:**光标出现即表示 agent 已接管该标签页**;点击带涟漪动画。可由设置 `ui.virtualCursor` 关闭。

**4. 收尾语义(关界面 = 结束该会话)**

- `host-main` 在窗口 `closed` 时:①释放该窗口全部视图的 `webContents`(BrowserWindow 不连带销毁子视图,否则每关一个窗口就泄漏一个渲染进程);②向父进程发送 `viewClosed` 通知(复用既有 `id: 0` 通知通道)。
- `remote-host` 新增 `onViewClosed(handler)` 注册(与既有 `onUserAction` 同构);provider 收到后**结束对应会话**。`browser` seam 新增 `exists(session)`,工具层的会话缓存先核验再复用 —— 人关掉窗口后,下一次调用开的是一个**干净的新会话**,而不是继续驱动一个谁也看不见的窗口。
- 浏览历史与登录状态不受影响(它们保存在磁盘上)。

**5. 设置栏一度"隐形"的根因与修复(真机验证后追加)**

- **现象**:安装后浏览器功能全部正常,但设置页里**看不到**「浏览器」栏;`dsh web` 启动日志也没有报任何与插件相关的失败,启动图(`window.__DSH_BOOT__.entries`)里**没有** `dsh-builtin-browser` 条目。
- **根因**:宿主的客户端模块扫描(`client-modules`)从 **Loader 行的 specifier** 解析包根,再读该包的 `dsh.client` 声明;而它只接受**精确包名**——

  ```ts
  function exactPackageSpecifier(specifier) {
    return specifier.length > 0 && !specifier.includes('/') && !specifier.includes(':') ? specifier : undefined
  }
  ```

  本插件的 `cordis.patch.yml` 三行全部使用**子路径名**(`dsh-builtin-browser/browser`、`/browser-electron`、`/tool-browser`),含 `/` 即被判为"不是客户端包"并**静默跳过**——于是这个包没有任何一行能让宿主读到它的 `dsh.client`,`ui-slots` / `locale` / `ui-settings` 三个 inject 目标也就无从解析。对照:同环境里能进启动图的第三方插件(purge、vdesktop)都有一行 `name:` 写着**包名本身**。
- **修复**:①`cordis.patch.yml` 增加一行 `id/name: dsh-builtin-browser`(置于最前,惰性);②`src/index.ts` 补上 `export const name` 与一个空的 `apply()` —— 原先根入口只有 re-export,不足以成为一个合法的 Loader 行。
- **验证(真实 `dsh web` 0.2.0-rc.2 宿主,带 token 打开 GUI 实测)**:启动图条目 67 → **68**,出现 `{ id: 'dsh-builtin-browser', url: 'plugins/??dsh-builtin-browser/client.js&rev=b0ff3e951670' }`;设置页出现「浏览器」栏并排在「规则设定」下方,**6 个开关**全部渲染(保留浏览历史 / 保留 cookies / 侧栏自动展开 / 会话结束时关闭浏览器 / 显示可视化鼠标 / 允许读取凭据)与视觉策略下拉;拨动开关后 `$DSH_HOME/dsh-builtin-browser-host/settings.json` 立即落盘,`history.jsonl` 同步开始记录。
- **附带说明**:界面显示的版本号 `0.1.7-rc.2-<hash>-dirty` 来自 `git describe --tags` 的**最近 tag**,而实际代码是 `package.json` 的 **0.2.0-rc.2**(HEAD 为 "release-dsh-0.2.0-rc.2" 合并提交);本地未拉取 0.2 的 tag,与插件无关。

**验证**:`tsc -p tsconfig.json` 零错误;`node --test tests/*.test.mjs` **68/68 全绿**(新增 21 条:历史 7、设置 5、可视化鼠标 5、关窗口 4)。

**边界与状态**:桌面端"官方侧栏承载 agent 浏览器(人机同页)"需要宿主提供 guest 控制权接口,本轮**未做** —— 接口缺席时插件按现状(自托管弹窗)工作,以上功能均不受影响。

---

## 第二十轮补记(2026-10-01,真机复现后追加)

**6. 宿主日志与崩溃诊断**

- 真机复现(隔离 `DSH_HOME`、带真 TCP 监听的 `repro2.mjs`,7 个用例)把一类崩溃锁到唯一签名:**`code=1` + 零 stderr**,只对应"Electron 加载不了 app 入口脚本";同时否证了"抢 GPU cache/session 锁""信息被吞进没人读的 stdout""父进程未监听"三条假设。
- 由此暴露日志本身的三处缺陷,已修:①**无时间戳** → `hostStamp()` 给每行加 ISO 前缀;②**入口与二进制路径没被记录** → spawn 前写 `spawning: electron=<path> (exists=…) hostMain=<path> (exists=…) port=…`;③**2 MiB 轮转整体清空** → 改为写入带时间戳的轮转标记(就是它把几周历史销毁的)。`exit` 行另加 `pid=` 与 `entryExists=`(退出时复查入口),于是"启动时存在、退出时不存在"这一组合**自己就能命名**"安装被就地替换"这一根因。
- **测试污染修复**:`host-log` / `remote-host-recovery` / `electron-probe` 三个测试会真实 spawn 子进程,而 `dispose()` 是**异步**杀子进程的 —— 它的 exit 行写在测试 `finally` 恢复 `DSH_HOME` **之后**,于是合成记录进了操作者真实的 `$DSH_HOME/logs/dsh-builtin-browser-host.log`(正是崩溃诊断所依赖的那份)。三处改为**模块级**隔离且不再恢复,并以"跑测试前后真实日志行数不变"验证。

**验证**:`tsc` 零错误;`node --test tests/*.test.mjs` **70/70 全绿**(新增 host-log 2 条)。

---

## 0.2.0 发布(2026-10-01)

bump `0.1.23 → 0.2.0`,发布**第二十轮**(浏览历史持久化 / 设置页「浏览器」栏 / 可视化鼠标 / 收尾语义)及其真机补记(客户端设置栏"隐形"的根因修复、宿主日志与崩溃诊断)。这是插件的第一个**行为可见面**发生变化的版本:工具数 **33 → 34**(新增 `browser_visited`),设置页多出一栏。

**验证**:`tsc` 构建零错误;`node --test tests/*.test.mjs` **70/70 全部通过**;真实 `dsh web` 0.2.0-rc.2 宿主上带 token 打开 GUI 实测 —— 启动图条目 67 → 68、设置栏出现并排在「规则设定」下方、6 个开关与视觉策略渲染正常、拨动开关即时落盘、`history.jsonl` 同步开始记录。

**顺手记录**:`git describe` 显示 `0.1.7-rc.2-…` 只是本地 tag 未含 0.2 线;`git fetch --tags` 后为 `dsh-v0.2.0-rc.2`。

---

## 第二十一轮(2026-10-01,桌面端侧栏接管:agent 的页面 = 人看到的页面)

**背景**:需求表 §1/§2 要求桌面端**由官方侧栏承载 agent 的浏览器**(人机同页),而不是插件再开一个平行窗口。此前插件在桌面端的真实表现已实测确认:它 spawn 自己的 Electron,弹出一个与桌面主窗口毫无隶属关系的独立窗口(`dsh-browser — about:blank`)。

**关键调查(全部真机验证,非推断)**

- 桌面端是**两层**:`DeepSeek Harness.exe`(Electron 外壳)+ `--expose-internals` 的 **Node 模式宿主**(`dsh-desktop-host`,插件就跑在这里,**没有 Electron API**);窗口只是加载宿主给出的 `dsh-app://app/`。
- 宿主与外壳之间的事件集(`host-process.ts`)**没有任何与视图/窗口相关的通道**;0.2 又移除了 `electronViewHost` —— 所以"把视图贴进桌面窗口"没有现成机制可复用。
- 桌面端安装目录里的 `app.asar` 已被替换为**解包的 `resources/app/`**(旁边还有 `app.asar.bak` 与 `app.asar.rename-pending`),因此**主进程代码可直接修改**;`lib/main.js` 旁还躺着 `main.js.dshpurge.bak`,说明改这台机器的桌面端是既有做法。
- 侧栏浏览器的 guest **是懒创建的**:未导航时只有一个地址栏,**不存在任何 webContents**;导航后才出现 `type=webview` 的 guest(URL 形如 `about:blank#<leaseId>`,即 `browser-guests` 的租约)。

**实现:一个 loopback bridge + 插件侧换一个宿主**

| 位置 | 改动 |
| --- | --- |
| `apps/desktop/bridge/plugin-browser-bridge.js`(新增) | 主进程内的 bridge:loopback TCP + 随机 token;`list`(列出全部 webContents,标注 sidebar guest)、`cdp`(经 `webContents.debugger` 转发任意 CDP,按 guest 串行)、`ensureSidebar`(按需逼出侧栏 guest);endpoint 写入 `$DSH_HOME/dsh-builtin-browser-bridge.json` 并**每 15 秒刷新** |
| `apps/desktop/bridge/install.mjs`(新增) | 幂等安装/回滚:备份 `main.js.before-bridge`、在 `export {};` 前注入启动片段、`--revert` 还原 |
| `resources/app/lib/main.js`(已安装的桌面端) | 尾部 +8 行:app ready 后启动 bridge;失败不影响外壳 |
| 插件 `src/browser-electron/desktop-bridge-host.ts`(新增) | 实现**同一个** `ElectronBrowserViewHost` seam,但命令走 bridge;缓存 guest 且**每次复用前核对存活** |
| 插件 `src/browser-electron/entry.ts` | 先注册自托管(任何 surface 从第一次调用起就可用),发现 bridge 后**热切换**到侧栏并释放子进程;发现不到则照旧 |

**实测(桌面端 `0.2.0-rc.2`,带 token 的真机)**

- `browser_open https://example.com/` → 返回 `Example Domain`,`browser_content` 直接读到侧栏页面正文;
- bridge 侧:`[webview] id=2 Example Domain https://example.com/` + 主窗口;
- **零 `electron.exe` 进程、本次会话零 spawn、桌面端只有主窗口一个窗口** —— 独立浏览器窗口不再出现。

**过程中被实测纠正的三个想当然**

1. **地址栏那条路不可靠**:React 受控输入忽略合成的 `KeyboardEvent`(字段显示地址而组件状态未变),且字段的 focus 会被重渲染夺走(`document.activeElement` 实测为 `BODY`)。改为优先点侧栏自带的**「恢复页面」**(1 秒内逼出 guest),再用纯 CDP `Page.navigate` 导航 —— 不经过 UI。
2. **endpoint 必须反复刷新**:一次性写入会让读者拿到**已退出实例**的地址(现象是莫名 `ECONNREFUSED`);改为每 15 秒重写并附带 `pid`/`updatedAt`。
3. **认证消息不是命令**:把 token 单独一行发送时,服务端会把它也送进命令处理并回 `unknown op ""`;现在认证后立即 `continue`。

**收尾语义(需求表 §3 按新载体重写)**:插件在此载体上**没有自己的窗口**,故"关界面 = 释放进程"不再适用 —— 改为:人关掉侧栏那个 tab → 插件下次操作前 `guestAlive` 核对失败 → **自动开一页新的**(等价于"这一页结束了"),而浏览历史与登录状态照旧保留在磁盘。

**验证**:`tsc` 零错误;`node --test tests/*.test.mjs` **70/70 全绿**;上述真机端到端。

**状态**:插件侧未 bump 版本、未发布;桌面端改动以 `install.mjs` 形式可重放(桌面端升级后需重跑)。

---

## 第二十二轮(2026-10-01,issue #16:错误上报路径不得致命)

**报告**:`notifyUserActionError detaches the host method, crashing the whole DSH host`。诊断准确,两条路径都成立:

1. `ElectronBrowserProvider.notifyUserActionError` **把宿主方法取出来再非绑定调用**,于是宿主实现第一句 `void this.ready()` 抛出 `Cannot read properties of undefined (reading 'ready')`;该异常位于 async 的 catch 里,变成 unhandled rejection,宿主退出 1。
2. 即便绑定正确,`RemoteElectronViewHost.ready()` 在宿主已 dispose 时**同步抛**,`.catch()` 接不住 —— 同一类 fire-and-forget 方法(`destroyView`/`groupView`/`showView`)形状相同。

**修复**:provider 改为**在属主上调用**(`notify.call(host, …)`)并全程容错(上报失败只记一行 stderr);`ready()` 不再同步抛,改为返回 rejected promise(并标记已处理,忘了挂 catch 也不会变成 unhandled)。**回归测试** 4 条(含用报告里那个会读 `this` 的 stub 驱动的失败工具栏动作)。

## 第二十三轮(2026-10-01,undici CVE + 依赖卫生)

**报告**:issue/PR #18 —— 自动安全修复建议升级 `undici`(CVE-2026-84961,BalancedPool 选项处理)。

**核实**:CVE 真实;**但 PR 的做法在本仓库失效** —— `pnpm.overrides` 写在 `package.json` 里,pnpm 10 起已不再读取该字段(实测打印警告并忽略,lock 里仍是 7.29.0)。

**修复**:新建 `pnpm-workspace.yaml`(pnpm 11 的正确位置),锁 `undici: 7.29.1`(同大版本,不做无收益的 8.x 跳跃)。影响面已说明:undici 只是传递依赖,插件不 import 它,发布物也不含 `node_modules` —— 价值在于保持仓库依赖树干净。

## 第二十四轮(2026-10-01,需求表 v2 逐条落地)

| 需求 | 实现 |
| --- | --- |
| §7 视觉策略 | `nonVisual` 下**拒绝坐标点击**并给出可执行替代;工具描述改为语义优先;设置面板文案与真实行为对齐(**此前该设置项是死的**) |
| 非视觉输出 | 快照用 `depth` 做**层级缩进**、坐标改按需(`coords: true`)、去空 `states`;`content(txt)` 改用浏览器渲染文本 |
| §8 明示 | README 中英 + 设置面板写明沙箱边界变化(三个后果 + 两个开关 + 回退方式) |
| §3 生命周期 | `closeWithSession`(会话结束释放页面)/ `autoExpandOnce`(不抢屏则折叠)真正接线;bridge 新增 `closeSidebarBrowser`、`collapseSidebar` |
| §4 多会话隔离 | 每个 view 独占一个侧栏标签;释放时**只关自己的**(按 guest id 反查标题) |
| §5 历史检索 | 新增 `query`(URL/标题)与 `session`(来源会话)过滤,可组合 |
| §6 可视化鼠标 | 新增**操作气泡**,在指针旁叙述当前动作 |

**顺带修掉的 6 个真 bug**(均为实测发现):`content(txt)` 把逐字动画页面的文字拆成一列字母;`ensureSidebar` 因找不到地址栏而直接抛错,**重启后第一次调用必失败**;`vision.strategy`/`closeWithSession`/`autoExpandOnce` 三个设置项**存了却不被读取**;`releasePage` 会**关掉别人的标签**(多会话时结束一个会带走另一个的页面,自己引入的);**设置文件带 BOM 时全部设置被静默丢弃**(记事本/PowerShell 写入即触发)。

## 第二十五轮(2026-10-01,速度优化 + 结构拆分)

**量化**(真机测量,10 次均值):每次**新建连接** 24.8ms、复用连接 **0.2ms**;每条命令原本要付 `连接 + list 存活检查 + 命令` = **49.1ms**,而一次 `browser_click` 会发多条 CDP,开销成倍。

**优化**:`BridgeConnection` 改为**长连接 + 请求串行**(0.6ms);**去掉每条命令前的 `list` 存活检查**,改为"命令失败才重建 guest"(真实错误照旧上抛)。传输层拆成独立模块 `bridge-connection.ts`(`desktop-bridge-host.ts` 426 → 306 行)。

**鼠标**:位置未变时**不再重绘**(省一次往返,也消除同点重绘造成的顿卡),点击仍强制播放涟漪;缓动改为 `190ms cubic-bezier(.22,.85,.24,1)`;新增 `forgetCursor` —— 文档被替换后必须清缓存,否则导航后**指针再也不会出现**。

## 第二十六轮(2026-10-01,可选用本机 Chrome / Edge)

**新增载体**:设置里可选 `bundled` / `auto` / `chrome` / `edge`(`browser.channel`),做法与 Codex Browser Use 一致 —— `--remote-debugging-port=0` 启动,读浏览器自己写下的 `DevToolsActivePort` 取端口,全程走 CDP(Node 22 内置 `WebSocket`,**零新增依赖**)。

**数据隔离**:使用**独立 profile**(`$DSH_HOME/dsh-builtin-browser-host/<chrome|edge>-profile`),绝不打开、占用或修改用户日常的窗口、书签与登录状态;插件退出也不会关掉用户的浏览器。

**登录态**:`cookies.persist` **开**(默认)→ 固定 profile 保留,重启 DSH 仍是登录状态,`browser_auth` 照常可导出/恢复;`persist` **关** → 临时 profile,释放时整个目录删除。

**优先级与回退**:显式选择的本机浏览器 > 桌面端侧栏 > 自托管。载体缺失分两种:`自动` 找不到 Chrome/Edge 时**记警告并继续用内置**;**明确选了某个浏览器**而它没装时不再只写日志 —— 改挂 `MissingSystemBrowserHost`,**每次命令都向调用方报出找不到的浏览器、查过哪些名字与位置,以及三条出路**(装上它 / 用 `DSH_BROWSER_CHROME_PATH`、`DSH_BROWSER_EDGE_PATH` 指定路径 / 把载体改回内置或自动),不静默替换。

**结构**:bridge 纳入插件仓库(`desktop-bridge/`,`install.mjs` 幂等 + `--revert`),并写进 npm 打包清单 —— 此前它只存在于 DSH 仓库,用户装了插件也拿不到。
