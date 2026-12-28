# dsh-builtin-browser

[![npm version](https://img.shields.io/npm/v/dsh-builtin-browser)](https://www.npmjs.com/package/dsh-builtin-browser)
[![DSH Compatibility](https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.3%20%3C0.4.0--rc.2-blue)](docs/compatibility-matrix.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

面向 **DeepSeek Harness (`@deepseek-ai/dsh`)** 的内置侧边栏浏览器插件（当前版本：`dsh-builtin-browser@2.0.0`）。在 Chrome Web、Web Electron 与 Desktop 三个端上提供可控的网页浏览、结构化交互、持久化 JS REPL（`dsh_browser_code`）、人工接管与本地凭据保险库能力。

[English](README.md) · [兼容性矩阵](docs/compatibility-matrix.md) · [已知限制](docs/limitations.md) · [使用指南](docs/user-guide.md) · [Host Patch 说明](dsh-host-patch/README.md) · [更新日志](CHANGELOG.md)

---

## 与上游 `@deepseek-ai/dsh` 的能力对比

上游 `@deepseek-ai/dsh`（`0.2.2-rc.3` 至 `0.4.0-rc.1`）提供宿主运行时、侧边栏框架与插件/工具执行机制；`dsh-builtin-browser@2.0.0` 在此基础上补充并桥接浏览器侧的具体能力：

| 能力维度 | 上游 `@deepseek-ai/dsh` | `dsh-builtin-browser@2.0.0` |
| --- | --- | --- |
| 宿主框架与侧边栏 | 提供 `dsh web`、Electron/Desktop 宿主、右侧栏容器（`sidebar-right`）及插件加载机制 | 注入内置浏览器面板（WebPanel / Electron Native Guest），并将宿主差异收敛到统一的 carrier 契约 |
| 浏览器工具面 | 提供工具注册与执行器（含 Standard 与 PTC 两种模式） | 提供双模式工具面：默认 `dsh_browser_code` 持久化 REPL + 4 个快捷工具；PTC 模式下展开 7 个扁平原子工具并保留 `dsh_browser_code` 作为 raw CDP escape hatch |
| 载体差异与错误语义 | 不内置跨载体浏览器能力声明 | 显式声明载体能力矩阵；在单标签 WebPanel 上对不支持的能力返回 `carrier-capability-unavailable`（`BROWSER_CARRIER_CAPABILITY_UNAVAILABLE` / `web-panel-carrier-limit`） |
| 稳定性与超时恢复 | 提供通用宿主 IPC/HTTP 通道 | 原生 CDP 命令按调用方 `deadline` 透传（不再使用固定 15s 定时器），引入 provider quarantine 恢复机制（[PR #537](https://github.com/wqty123/dsh-browser/pull/537)）及 Gzip `drain` 监听器泄漏修复（[PR #542](https://github.com/wqty123/dsh-browser/pull/542)） |
| 人工接管与凭据 | 不内置浏览器登录接管与凭据保险库 | 支持 `dsh_browser_request_takeover`、本地 AES-GCM 加密凭据保险库（AAD 绑定 origin 与用户名、可选系统钥匙串）、TOTP 与精确来源确认后的自动填充 |
| 隐私与遥测 | 宿主侧默认行为 | 插件侧遥测/诊断存储严格仅本地保存（默认不自动上传，仅显式开启后按 fail-closed 脱敏规则导出） |

---

## 版本兼容性矩阵

- **支持范围（`engines.dsh` / `HOST_PEER_RANGE`）**：`>=0.2.2-rc.3 <0.4.0-rc.2`
- **Node.js**：`^24.22.3 || >=26.13.1`
- **包管理器**：`pnpm@11.7.0`
- **独立 peer 依赖范围**：
  - `@deepseek-ai/cordis`: `>=4.1.0 <5.0.0`
  - `@deepseek-ai/schemastery`: `>=3.19.0 <4.0.0`

**14 条 CI 兼容通道**：`0.2.2-rc.3`、`0.2.2-rc.5`、`0.2.3-alpha.3`、`0.2.3-alpha.4`、`0.3.0-alpha.1`、`0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4`、`0.3.0-rc.5`、`0.4.0-alpha.1`、`0.4.0-alpha.2`、`0.4.0-alpha.3`、`0.4.0-rc.1`。

> 注意：`0.4.0-alpha.2` 与 `0.4.0-alpha.3` 仅由 npm/runtime CI 通道覆盖，因官方安装包不可用，暂未提供对应的 Desktop host-patch 规格。

---

## 三端载体能力矩阵

| 能力 | Chrome Web（`dsh web` WebPanel） | Web Electron（44.10.0） | Desktop（`0.4.0-rc.1`） |
| --- | --- | --- | --- |
| 底层载体 | 受鉴权的 iframe guest proxy（非 CDP） | Native Guest + 完整 CDP | Native Guest + 完整 CDP（需 3-target host patch） |
| 输入语义 | 合成 DOM 输入 | Trusted 输入 | Trusted 输入 |
| 导航 / 快照 / 交互 / 引用抓取 | 支持（经 guest 命令通道） | 支持 | 支持 |
| 多标签管理（`tabs`） | `unavailable`（单标签限制） | 支持 | 支持 |
| 页面截图（`screenshot`） | `unavailable` | 支持 | 支持 |
| 文件下载（`download`） | `unavailable` | 支持（上限 256 MB，原子非覆盖写入） | 支持（上限 256 MB，原子非覆盖写入） |
| Cookie 导入导出（`cookies`） | `unavailable` | 支持 | 支持 |

在 WebPanel 上调用不可用能力时，插件不会静默降级或伪造成功，而是显式返回 `BROWSER_CARRIER_CAPABILITY_UNAVAILABLE`（reason: `carrier-capability-unavailable`，limit: `web-panel-carrier-limit`）。

### `0.4.0-rc.1` 三端隔离验证结果

在 `dsh-builtin-browser@2.0.0` 发布验证（Turn 30）中，对 **Chrome Web**、**Web Electron `44.10.0`** 与 **Desktop `0.4.0-rc.1`** 三个独立端完成了端到端验证：共执行 **132** 次顶层 `dsh_browser_code` 调用，顶层错误数为 **0**。

---

## 安装与 Host Patch

### 1. 安装插件

```bash
dsh plugins install dsh-builtin-browser@2.0.0
```

如需固定在特定项目或通过 pnpm 安装：

```bash
pnpm add dsh-builtin-browser@2.0.0
```

### 2. Desktop Host Patch（仅 Desktop 端需要）

针对 `0.4.0-rc.1`，仓库内置了精确哈希校验的 3-target patch 规格（`dsh-host-patch/v040-rc1.json`，revision `10`），基于官方签名安装包 `deepseek-harness-0.4.0-rc.1-win-x64.exe`（SHA-256: `7c958eaca7f116af43b3a22cfefa0f432dbddcbb7db39c7ac277cfe906792a24`，杭州深度求索人工智能基础技术研究有限公司 Authenticode 签名）生成：

- `client`：`@deepseek-ai/dsh-client-ui-sidebar-right` `lib/client.js`（原始 SHA-256：`eaf1ddc32746848d404eee7d7ffd37523b046ccdf880f3ff96e651c24d226b36`）
- `main`：`@deepseek-ai/dsh-desktop` `lib/main.js`（原始 SHA-256：`980a9c33a88355ff92a39787dbd85f7c89676ff7abdc1d49887c732527ff5fd6`）
- `preload`：`@deepseek-ai/dsh-desktop` `lib/preload-app.cjs`（原始 SHA-256：`e5e5ac2916ff556ad53de4eb0000d82b58a3af85f0368c6b2585187d56f05ff0`）

请按 [dsh-host-patch/README.md](dsh-host-patch/README.md) 的步骤应用并校验 patch。针对 `0.2.2-rc.3`/`rc.5`、`0.2.3-alpha.3`/`alpha.4`、`0.3.0-alpha.1`/`rc.1`/`rc.2`/`rc.3`/`rc.4`/`rc.5`、`0.4.0-alpha.1` 以及 DSH Tauri（`tauri.json`）的历史精确规格均保留在 `dsh-host-patch/` 中。

---

## 双模式工具面

工具投影逻辑位于 `src/tool-browser/surface-projection.ts`：

- **Standard 模式（默认）**：
  - `dsh_browser_code`：任务级持久化 JS REPL，保留跨调用变量，在超时或中止时仍返回已打印输出与调用 `trace`。
  - 4 个常用壳工具：`dsh_browser_open`、`dsh_browser_screenshot`、`dsh_browser_web_fetch`、`dsh_browser_request_takeover`。
- **PTC 模式**（当宿主启用 `tool-executor-ptc` / `ptcRuntimeActive` 时）：
  - 展开为 7 个扁平原子工具：`dsh_browser_open`、`dsh_browser_tabs`、`dsh_browser_snapshot`、`dsh_browser_do`、`dsh_browser_web_fetch`、`dsh_browser_screenshot`、`dsh_browser_request_takeover`。
  - 保留 `dsh_browser_code` 作为 raw CDP escape hatch。
- **按需加载**：其他专项工具组通过 `dsh_browser_load_tools` 按需载入，减少默认上下文占用。

---

## 稳定性与近期关键修复

- **CDP 超时/截止时间透传与 Quarantine 恢复（[PR #537](https://github.com/wqty123/dsh-browser/pull/537)）**：
  - 原生 CDP 命令将调用方 `deadline` 经 `native-guests` 透传至 `DesktopNativeViews`，移除固定 15s 定时器。
  - 由 provider quarantine 负责故障隔离与恢复（`BROWSER_GUEST_QUARANTINED.userAction = 'retry'`）。
  - 使用不会卡死的只读 `Page.getFrameTree` 探针，并在 `Runtime.terminateExecution` 后重置队列。
  - 对超大 DOM 观测增加扫描预算截断；句柄失效按单标签粒度清理，避免误伤其他标签页。
  - 修复 Chrome Web 下 `waitForPage` 的 visibility/focus 唤醒与监听器清理；插件自身返回的 401 JSON 显式设置 `Content-Type: application/json; charset=utf-8`。
- **Gzip `drain` 监听器泄漏修复（[PR #542](https://github.com/wqty123/dsh-browser/pull/542)）**：
  - 通过按 `ServerResponse` 维度的 `WeakMap` 共享单次挂起的 `drain` 等待，并在完成后从 `response.on('drain', ...)` 返回的 emitter 上正确移除转发监听器，修复 `compression` 中间件下的 `[Gzip] MaxListenersExceededWarning`。

---

## 隐私与安全设计

- **仅本地遥测存储**：诊断与遥测数据仅保存在本地，不自动上传；仅在显式开启时按 fail-closed 脱敏规则导出。
- **本地加密凭据保险库**：采用 AES-GCM 加密，AAD 绑定 origin 与用户名，支持接入系统钥匙串；明文凭据绝不进入 prompt 或工具输出。
- **精确来源填充与 CSV 导入**：支持 TOTP 与精确来源确认后的自动填充，提供本地导入脚本：
  ```bash
  node tools/import-password-csv.mjs <passwords.csv> --dry-run
  ```
- **高风险能力默认关闭**：任意页面脚本执行（`execute`）默认关闭；审计日志 `audit-receipts.jsonl` 默认关闭（开启后也仅记录元数据）。
- **下载交付约束**：单文件上限 256 MB，采用原子非覆盖写入，支持可选的 MCP 上传交接。

---

## 已知限制

完整说明见 [docs/limitations.md](docs/limitations.md)：

1. **WebPanel 单标签/非 CDP 限制**：`dsh web` 下的 Chrome WebPanel 通过 iframe guest proxy 通信，不支持 `tabs`、`screenshot`、`download` 与 `cookies`，调用时会返回 `carrier-capability-unavailable`。
2. **宿主 `dsh-host-webserver` 401 `Content-Type`**：插件自身拥有的 401 响应已显式返回 `application/json; charset=utf-8`；宿主内核 `dsh-host-webserver` 直接返回的 401 响应不在插件修改范围内。
3. **`0.4.0-alpha.2` / `alpha.3` 缺少 Desktop host-patch 规格**：官方安装包不可用，当前仅覆盖 npm/runtime CI 通道。
4. **软护栏与本地设置端点边界**：`dsh_browser_restrict` 属于软护栏（guardrail），本地 HTTP 设置端点不是独立凭据系统。
5. **渲染进程内存问题（`#148` / `#216`）**：相关渲染进程内存问题仍未宣称彻底解决。

---

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
