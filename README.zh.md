<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme-hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme-hero-light.svg">
    <img alt="dsh-builtin-browser：DeepSeek Harness 侧边栏浏览器与 Agent 自动化插件" src="assets/readme-hero-light.svg" width="960">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/wqty123/dsh-browser/stargazers"><img src="https://img.shields.io/github/stars/wqty123/dsh-browser?style=flat-square&amp;label=Stars&amp;color=2563EB" alt="GitHub stars"></a>
  <a href="https://www.npmjs.com/package/dsh-builtin-browser"><img src="https://img.shields.io/npm/v/dsh-builtin-browser?style=flat-square&amp;label=npm&amp;color=CB3837" alt="npm version"></a>
  <a href="https://github.com/wqty123/dsh-browser/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/wqty123/dsh-browser/ci.yml?branch=master&amp;style=flat-square&amp;label=CI" alt="CI status"></a>
  <a href="docs/limitations.md"><img src="https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.3%20%3C0.4.0--alpha.2-47848F?style=flat-square" alt="DSH 兼容范围"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2EA44F?style=flat-square" alt="MIT 许可"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>中文</strong>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#浏览器载体">浏览器载体</a> ·
  <a href="#工具与工作流">工具</a> ·
  <a href="#安全与隐私">安全与隐私</a> ·
  <a href="#文档导航">文档</a>
</p>

---

大多数浏览器 Agent 要么满屏弹窗抢焦点，要么藏在后台盲操、完全看不到进度。**dsh-builtin-browser** 把浏览器直接嵌进 **DeepSeek Harness（DSH）** 侧边栏，让你和 Agent 共看同一块实时页面——标签页与历史记录按任务隔离，网页划选一键转成引用胶囊，本地密码库依托系统钥匙串加密，明文密码与 Cookie 永不进模型上下文。

## 快速开始

Desktop 与 Web 使用独立的 DSH profile，按需执行对应命令即可从 npm 安装最新版：

```sh
# DSH Desktop / DSH Tauri
dsh plugin --profile desktop add dsh-builtin-browser

# DSH Web
dsh plugin --profile web add dsh-builtin-browser
```

> **升级已有版本：** DSH 不会原地覆盖已安装的插件。请先执行 `dsh plugin --profile desktop remove dsh-builtin-browser`（Web 端把 `desktop` 换成 `web`），再安装新版。详见[升级说明](docs/user-guide.md#remove-before-installing)。

- **桌面端（Windows / macOS）与 DSH Tauri：** 默认使用 **DSH 侧栏**。宿主更新后若桥接需要修复，请先保存手头工作，再到 **设置 → 浏览器** 点击 **卸载并重装**；使用本机 Chrome / Edge 不需要打宿主补丁。
- **Web 端（`dsh web`）：** 提供沙箱隔离的侧栏浏览器，支持浏览、划选引用以及代理页内自动化（导航、观察、点击、输入、滚动与受限脚本）；不含原生 CDP，需要截图、下载或完整 CDP 自动化时请使用桌面侧栏或本机 Chrome / Edge。

## 核心能力

| 能力 | 实际体验 |
| --- | --- |
| **侧边栏人机共视** | 支持 DSH Desktop（`0.2.2-rc.3` ~ `0.4.0-rc.1`）、DSH Tauri `0.37.2` 与 DSH Web，Agent 操作的就是你眼前正在看的页面，标签页与历史按任务隔离。 |
| **富格式网页引用** | 在侧栏划选段落、链接、表格或数学公式，点一下浮条即可带进对话；发送后收拢为简洁引用胶囊，支持悬停预览与一键跳回原页。 |
| **零配置自动填充与密码库** | 本地加密密码库优先接入系统钥匙串，自带 TOTP 两步验证码、弱密码/复用密码审计、回收站恢复与常用表单资料自动填充；明文密码绝不传给模型。 |
| **全新 4-Tab 设置页** | 顶部统一健康状态栏（一切正常时自动收起）、一键切换的权限档位、可搜索密码库与带格式校验的下载交付配置，清晰顺手。 |
| **深层 DOM 与 `web_fetch`** | 完整穿透跨域 iframe（OOPIF）与 closed Shadow DOM，支持 ARIA 下拉选择与可信 CDP 富文本输入；`web_fetch` 自动继承系统代理，支持干净 HTML 与可读 PDF 提取。 |
| **人工接管与下载交付** | 登录、验证码统一交回你亲自操作，不瞎猜乱点；下载复用页面登录态并安全落盘，可自动对接百度网盘、飞书等 MCP 上传工具。 |

## 浏览器载体

<p align="center">
  <img src="assets/browser-carriers.svg" alt="浏览器载体：Desktop 与 Tauri 侧栏、Web 隔离侧栏、本机 Chrome 或 Edge 与独立 Electron 窗口" width="960">
</p>

| 载体 | 适用场景 | 自动化能力 | 说明 |
| --- | --- | --- | --- |
| **DSH 侧栏** *(默认)* | 日常边聊边看网页 | 已打补丁的 Desktop / Tauri 完整支持 CDP | 不额外弹窗；缺少前置条件时直接说明原因。 |
| **本机 Chrome / Edge** | 复用常用登录态或重度站点 | 完整 CDP | 默认使用独立配置目录，也可选装扩展连接个人浏览器；`windowed` 模式下窗口正常可见。 |
| **独立 Electron 窗口** | 需要独立窗口且不碰系统 Chrome | 完整 CDP | 首次选用时自动下载一次 Electron 运行时，进度与重试见设置页。 |
| **DSH Web（`dsh web`）** | 网页端浏览、划选引用与轻量操作 | 沙箱代理页自动化（非 CDP） | 支持导航、观察、点击、输入、滚动、受限脚本与引用捕获；不支持截图、下载与原生标签。 |

## 工具与工作流

核心 `dsh_browser_*` 工具默认加载以节省上下文，其余能力（包括 `fetch`、`auth`、`reference`、`tasks` 等分组）通过 `dsh_browser_load_tools` 按需加载：

- **单步操作与观察**：整合后的导航/标签工具、视口优先快照、OOPIF / Shadow DOM 定位，以及带结果校验的可信输入。
- **多步编排**：固定流程用 `dsh_browser_do`；循环、分支与并发读取在标准模式用 `dsh_browser_code`，DSH PTC 模式用宿主 `run_code`。
- **轻量抓取**：普通搜索和公开页面优先走 DSH 自带能力；需要可审计证据、JSON 提取、批量抓取、断点区间或代理控制时，按需加载 `fetch` 组调用 `dsh_browser_web_fetch`，大体积响应自动落盘保存，不撑爆上下文。

完整参数见 [docs/tool-reference.md](docs/tool-reference.md)，Agent 调用策略见 [skills/dsh-builtin-browser/SKILL.md](skills/dsh-builtin-browser/SKILL.md)。

## 安全与隐私

- **明文零泄露**：密码库采用 AES-GCM 加密（按站点来源与用户名绑定校验），优先由系统钥匙串保管主密钥；自动填充严格校验来源一致并需当场确认，密码直填页面，绝不返回给模型。
- **默认收紧**：任意页面脚本执行默认关闭，需手动开启；Cookie 导出返回短时效句柄，不直接暴露明文 Cookie。
- **人工兜底**：登录、二步验证与验证码均发起明确的接管请求，由你亲自完成。
- **本地 CSV 导入**：支持用 `node tools/import-password-csv.mjs <passwords.csv> --dry-run` 本地迁移 Chrome / Firefox 导出的密码（预览无误后去掉 `--dry-run`，导入完成记得删掉明文 CSV）。
- **可选匿名诊断**：本地诊断日志默认不自动上传，所有敏感字段与凭据均默认严格脱敏。

## 进阶与运维说明

<details>
<summary><strong>下载自动交付（对接 MCP 上传工具）</strong></summary>

在 **设置 → 高级 → 交付** 里填好已接入 DSH 的上传工具名和参数模板即可。下载会复用目标页面的登录态，安全写入本地且不覆盖同名文件，再由 DSH 按当前任务权限调用上传工具。

以官方 [百度网盘 stdio MCP](https://github.com/baidu-netdisk/mcp)（`mcp__<serverName>__upload_file`）为例：

```json
{
  "local_file_path": "{path}",
  "remote_path": "/来自：mcp_server/DSH下载"
}
```

`{path}` 会自动替换成下载文件的本地绝对路径；飞书等其他支持上传的 MCP 工具按同样方式填字段即可。

</details>

<details>
<summary><strong>DSH 宿主补丁与自动维护（Desktop / Tauri）</strong></summary>

受支持的 Desktop（`0.2.2-rc.3` / `rc.5`、`0.2.3-alpha.3` / `alpha.4`、`0.3.0-alpha.1` / `rc.1` / `rc.2` / `rc.3` / `rc.4` / `rc.5`、`0.4.0-alpha.1` / `0.4.0-rc.1`）及 **DSH Tauri `0.37.2`** 可直接在 **设置 → 浏览器 → 卸载并重装** 中安装或修复随包附带的轻量宿主补丁：

- 安装前会核对宿主版本、文件哈希和原始备份；遇到未适配版本或备份冲突会直接拒绝，绝不硬改文件。
- 维护由插件目录外的独立进程执行，按正常流程退出并重启，重启后自动复核桥接状态。
- Web / npm 安装也可以在包目录运行独立命令行工具；完整规格与恢复命令见 [dsh-host-patch/README.md](dsh-host-patch/README.md)。

0.4.0-alpha.2 与 alpha.3 已进入 npm/运行时 CI 通道，但官方 Desktop 安装包尚不可得，因此暂无对应的 Desktop host-patch 规格。0.4.0-rc.1 的精确 host-patch 规格已基于已校验的官方 Windows 安装包补充。

</details>

<details>
<summary><strong>远程只读预览与发版校验</strong></summary>

- **远程只读预览**：在设置里打开 **允许远程观看** 后，可在本机或隔离测试环境以最高 2 fps JPEG 帧率只读查看当前会话画面。
- **发版校验**：打包时会同步生成 `<tarball>.evidence.json`，记录版本号、文件大小、SHA-256、npm 完整性与依赖范围，方便核验安装包。

</details>

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [用户指南](docs/user-guide.md) | 安装、两步升级、设置项说明与常见问题 |
| [工具参数与示例](docs/tool-reference.md) | 全部 `dsh_browser_*` 与 `web_fetch` 参数手册 |
| [Agent Skill](skills/dsh-builtin-browser/SKILL.md) | 工具选择、页面定位与操作规范 |
| [兼容性与限制](docs/limitations.md) | 支持的 DSH 版本（`>=0.2.2-rc.3 <0.4.0-rc.2`）、载体边界与已知限制 |
| [宿主补丁说明](dsh-host-patch/README.md) | Desktop / Tauri 补丁规格与命令行安装、校验、恢复 |
| [更新日志](CHANGELOG.md) | 历次发版记录与变更说明 |
| [架构说明](dev-docs/architecture.md) · [开发与测试](dev-docs/development.md) | 内部架构、构建流程与测试套件 |

---

<p align="center">
  基于 <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> 与 <a href="https://github.com/cordiverse/cordis">Cordis</a> 构建的社区插件。<br>
  作者微信：<strong>hui13866591135</strong> · <a href="LICENSE">MIT 许可</a>
</p>
