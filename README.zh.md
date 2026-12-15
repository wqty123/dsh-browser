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
  <a href="docs/limitations.md"><img src="https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.3%20%3C0.3.0-47848F?style=flat-square" alt="DSH 兼容范围"></a>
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

大多数浏览器 Agent 要么弹出一堆窗口抢焦点，要么在后台盲操不可见。**dsh-builtin-browser** 把浏览器直接嵌进 **DeepSeek Harness（DSH）** 侧边栏，让你和 Agent 共看同一块实时页面——标签与操作历史按任务隔离，网页选区一键变成富格式引用胶囊，本地密码库依托系统钥匙串加密，明文凭据与 Cookie 永不进入模型上下文。

## 快速开始

Desktop 与 Web 使用独立的 DSH profile，按需执行对应命令即可安装 npm 最新版本：

```sh
# DSH Desktop / DSH Tauri
dsh plugin --profile desktop add dsh-builtin-browser

# DSH Web
dsh plugin --profile web add dsh-builtin-browser
```

> **升级已有安装：** DSH 不会原地覆盖已安装的插件包。请先执行 `dsh plugin --profile desktop remove dsh-builtin-browser`（Web 端将 `desktop` 换为 `web`），再安装目标版本。详见[更新步骤](docs/user-guide.md#remove-before-installing)。

- **桌面端（Windows / macOS）与 DSH Tauri：** 默认使用 **DSH 侧栏**。宿主更新后若桥接需要修复，请先保存进行中的工作，再在 **设置 → 浏览器** 点击 **卸载并重装**；使用本机 Chrome / Edge 不需要打宿主补丁。
- **Web 端（`dsh web`）：** 提供隔离侧栏浏览器，支持浏览、划选与发送引用，不含原生 CDP；需要完整自动化时请使用受支持的桌面侧栏或本机 Chrome / Edge。

## 核心能力

| 能力 | 实际体验 |
| --- | --- |
| **侧边栏人机共视** | 支持 DSH Desktop（`0.2.2-rc.3` 至 `0.3.0-rc.2`）、DSH Tauri `0.37.2` 与 DSH Web，Agent 操作的就是你眼前正在看的页面，标签与历史按任务隔离。 |
| **富格式网页引用** | 在侧栏划选段落、链接、表格或数学公式，通过浮条加入对话；发送后收拢为简洁引用胶囊，支持悬停预览与一键定位回原页。 |
| **零配置自动填充与密码库** | 本地加密密码库优先由系统钥匙串保护，内置 TOTP 两步验证码、弱/复用密码审计、回收站恢复与非敏感表单画像；明文永不暴露给模型。 |
| **全新 4-Tab 设置页** | 统一健康状态条（正常时安静收起）、分段式权限预设、可检索密码库与校验联动交付表单，结构清晰不杂乱。 |
| **深层 DOM 与 `web_fetch`** | 完整穿透跨域 iframe（OOPIF）与 closed Shadow DOM，支持 ARIA 下拉与可信 CDP 富文本输入；`web_fetch` 自动继承系统代理并支持 HTML 与可读 PDF 提取。 |
| **人工接管与下载交付** | 登录、验证码交回人工接管不硬猜；下载复用页面登录态并原子落盘，可自动对接百度网盘、飞书等 MCP 上传工具。 |

## 浏览器载体

<p align="center">
  <img src="assets/browser-carriers.svg" alt="浏览器载体：Desktop 与 Tauri 侧栏、Web 隔离侧栏、本机 Chrome 或 Edge 与独立 Electron 窗口" width="960">
</p>

| 载体 | 适用场景 | CDP 自动化 | 说明 |
| --- | --- | --- | --- |
| **DSH 侧栏** *(默认)* | 日常边聊边看网页 | 已打补丁的 Desktop / Tauri 全支持 | 不额外弹窗，缺少能力时明确说明原因。 |
| **本机 Chrome / Edge** | 复用日常登录态或重度站点 | 完整支持 | 默认使用独立配置，可选装扩展复用自有浏览器；安静模式下首个窗口在屏外渲染不抢焦点。 |
| **独立 Electron 窗口** | 需要独立窗口且不碰系统 Chrome | 完整支持 | 首次选用时自动准备一次运行时，进度与重试见设置页。 |
| **DSH Web（`dsh web`）** | 网页端轻量浏览与划选引用 | 隔离页面（无原生 CDP） | 支持导航、富格式选区与引用胶囊。 |

## 工具与工作流

常用 `dsh_browser_*` 工具默认加载以控制提示词体积，其余能力通过 `dsh_browser_load_tools` 按组按需加载：

- **单步交互与观测**：收口后的导航/标签工具、视口优先快照、OOPIF/Shadow 定位与带校验回执的可信输入。
- **多步编排**：固定步骤用 `dsh_browser_do`；循环、条件分支与并发读取在标准模式用 `dsh_browser_code`，DSH PTC 模式用宿主 `run_code`。
- **轻量抓取**：`web_fetch` 继承系统代理，支持干净 HTML 与可读 PDF 提取，大体积结果自动落盘为产物避免撑爆上下文。

完整参数见 [docs/tool-reference.md](docs/tool-reference.md)，Agent 选用策略见 [skills/dsh-builtin-browser/SKILL.md](skills/dsh-builtin-browser/SKILL.md)。

## 安全与隐私

- **明文零泄露**：密码库采用 AES-GCM 加密（AAD 绑定站点来源与用户名）并优先接入 OS 钥匙串；一键填充要求来源完全一致且当场确认，密码直填页面、绝不返回给模型。
- **默认收紧**：任意页面脚本执行默认关闭，需显式开启；Cookie 导出采用短时效不透明句柄，不暴露原始 Cookie。
- **人工兜底**：登录、二步验证与验证码均发起明确接管请求，由你亲自完成。
- **本地 CSV 导入**：支持 `node tools/import-password-csv.mjs <passwords.csv> --dry-run` 本地迁移 Chromium/Firefox 导出文件（校验后再去掉 `--dry-run` 并删除明文 CSV）。
- **可选诊断**：本地匿名诊断日志默认不自动上传，所有敏感字段与凭据均按 fail-closed 脱敏。

## 进阶与运维说明

<details>
<summary><strong>下载自动交付（对接 MCP 上传工具）</strong></summary>

在 **设置 → 高级 → 交付** 中填写已接入 DSH 的上传工具名与参数模板即可。下载复用目标页面登录态、分段写入并保留同名文件，再由 DSH 原生执行器按当前任务权限调用上传工具。

以官方 [百度网盘 stdio MCP](https://github.com/baidu-netdisk/mcp)（`mcp__<serverName>__upload_file`）为例：

```json
{
  "local_file_path": "{path}",
  "remote_path": "/来自：mcp_server/DSH下载"
}
```

`{path}` 会自动替换为本地下载文件的绝对路径；飞书等其他具备上传能力的 MCP 工具同理填写对应字段即可。

</details>

<details>
<summary><strong>DSH 宿主补丁与自动维护（Desktop / Tauri）</strong></summary>

受支持的 Desktop（`0.2.2-rc.3` / `rc.5`、`0.2.3-alpha.3` / `alpha.4`、`0.3.0-alpha.1` / `rc.1` / `rc.2`）及 **DSH Tauri `0.37.2`** 可通过 **设置 → 浏览器 → 卸载并重装** 应用或修复随包附带的薄宿主补丁：

- 预检校验宿主身份、精确文件哈希与原始恢复基线，未识别版本或备份冲突会安全拒绝，不强改文件。
- 维护由插件目录外的独立进程执行，沿用正常退出与任务确认，重启后自动校验桥接健康与实时代码摘要。
- Web/npm 安装也可在包目录运行独立 CLI；完整规格与恢复命令见 [dsh-host-patch/README.md](dsh-host-patch/README.md)。

</details>

<details>
<summary><strong>远程只读观战与发版校验</strong></summary>

- **远程观战**：在设置中开启 **允许远程观看** 后，可在本机或隔离测试环境以最高 2 fps JPEG 帧率只读查看会话画面。
- **发版校验**：打包产物会同步生成 `<tarball>.evidence.json`，记录版本号、字节数、SHA-256、npm 完整性与依赖范围，便于校验分发包。

</details>

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [用户指南](docs/user-guide.md) | 安装、两步升级、设置项详解与常见问题 |
| [工具参数与示例](docs/tool-reference.md) | 全部 `dsh_browser_*` 与 `web_fetch` 参数手册 |
| [Agent Skill](skills/dsh-builtin-browser/SKILL.md) | 工具选择、页面定位与操作范式 |
| [兼容性与限制](docs/limitations.md) | 支持的 DSH 版本（`>=0.2.2-rc.3 <0.3.0`）、载体边界与已知限制 |
| [宿主补丁说明](dsh-host-patch/README.md) | Desktop / Tauri 补丁规格与命令行安装/校验/恢复 |
| [更新日志](CHANGELOG.md) | 历次发版记录与变更说明 |
| [架构说明](dev-docs/architecture.md) · [开发与测试](dev-docs/development.md) | 内部架构、构建流程与测试套件 |

---

<p align="center">
  基于 <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> 与 <a href="https://github.com/cordiverse/cordis">Cordis</a> 构建的社区插件。<br>
  作者微信：<strong>hui13866591135</strong> · <a href="LICENSE">MIT 许可</a>
</p>
