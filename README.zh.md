<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme-hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme-hero-light.svg">
    <img alt="dsh-builtin-browser：内置在 DeepSeek Harness 侧边栏里的实时浏览器" src="assets/readme-hero-light.svg" width="960">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/wqty123/dsh-browser/stargazers"><img src="https://img.shields.io/github/stars/wqty123/dsh-browser?style=flat-square&amp;label=Stars&amp;color=2563EB" alt="GitHub stars"></a>
  <a href="https://www.npmjs.com/package/dsh-builtin-browser"><img src="https://img.shields.io/npm/v/dsh-builtin-browser?style=flat-square&amp;label=npm&amp;color=CB3837" alt="npm version"></a>
  <a href="https://github.com/wqty123/dsh-browser/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/wqty123/dsh-browser/ci.yml?branch=master&amp;style=flat-square&amp;label=CI" alt="CI status"></a>
  <a href="docs/compatibility-matrix.md"><img src="https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.3%20%3C0.4.0--rc.2-47848F?style=flat-square" alt="DSH compatibility"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2EA44F?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>中文</strong>
</p>

<p align="center">
  <a href="#它能做什么">它能做什么</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#支持的环境">支持的环境</a> ·
  <a href="#如何配合-dsh-工作">工作原理</a> ·
  <a href="#隐私与安全">隐私与安全</a> ·
  <a href="#文档与链接">文档</a>
</p>

---

**`dsh-builtin-browser`** 把真实浏览器直接装进了 **DeepSeek Harness（DSH）** 的侧边栏。你和 Agent 共用同一个页面——随时看着它操作，遇到登录或验证码顺手接管，密码只加密存在你自己的电脑里。

## 它能做什么

- **和 Agent 并排浏览网页**：在 DSH 侧边栏里直接打开真实页面，导航、点击、填表全程可见。
- **需要时顺手接管**：遇到登录、两步验证或验证码，会自动把控制权交给你；完成后无缝继续。
- **密码留在本地**：账号密码和 TOTP 动态码加密保存在本地保险库中。仅在你确认且域名完全匹配时自动填充，明文密码不会进入对话或模型上下文。
- **连贯、高效的 JS 自动化**：持久化 JavaScript REPL 会在多步操作间保留变量和状态，跑复杂流程更快、更省上下文。
- **把网页内容顺手引用进对话**：在页面上选中段落、表格、链接或数学公式，就能以整洁的引用卡片带进聊天。
- **安心抓页面和下载文件**：直接提取网页或 PDF 正文，带登录态下载文件时自动避开覆盖已有文件。

## 快速开始

桌面版和网页版使用独立的 DSH profile。按你的使用环境安装 **`dsh-builtin-browser@2.0.0`**：

```sh
# DSH 桌面版 / DSH Tauri
dsh plugin --profile desktop add dsh-builtin-browser@2.0.0

# DSH 网页版
dsh plugin --profile web add dsh-builtin-browser@2.0.0
```

> **环境要求**：DeepSeek Harness **`>=0.2.2-rc.3 <0.4.0-rc.2`**，Node.js **`^24.22.3 || >=26.13.1`**。

**之前装过旧版本？** 先卸载再安装 `2.0.0`：

```sh
dsh plugin --profile desktop remove dsh-builtin-browser   # 网页版请换成 --profile web
dsh plugin --profile desktop add dsh-builtin-browser@2.0.0
```

**DSH 桌面版提示**：如果想启用原生侧边栏视图、多标签页和截图功能，保存好当前工作后，在 **设置 → 浏览器 → 卸载并重新安装** 中应用内置的轻量宿主补丁即可（也可以按 [Host Patch 说明](dsh-host-patch/README.md) 用命令行操作）。不想打补丁的话，直接在设置里切换到本地 Chrome 或 Edge 也能正常用。

## 支持的环境

<p align="center">
  <img src="assets/browser-carriers.svg" alt="浏览器运行环境：桌面版侧边栏、Web Electron、Chrome 网页版以及本地 Chrome/Edge" width="960">
</p>

支持 DeepSeek Harness **`>=0.2.2-rc.3 <0.4.0-rc.2`**（已在 `0.4.0-rc.1` 上完成验证）。

| 环境 | 适合场景 | 使用体验 |
| --- | --- | --- |
| **DSH 桌面版** | 日常浏览与复杂任务 | 原生侧边栏浏览器，支持多标签、截图、下载和 Cookie（需应用桌面版宿主补丁）。 |
| **Web Electron** | 网页模式下的完整自动化 | 独立的 Electron 浏览器，同样支持多标签、截图、下载和 Cookie。 |
| **Chrome 网页版（`dsh web`）** | 轻量查资料、读文章 | 轻量的单标签侧边栏视图，支持浏览、阅读、点击、输入和引用；需要截图、下载或多标签时，切到桌面版、Web Electron 或本地 Chrome/Edge 即可。 |

如果某个操作在当前窗口不支持（比如在网页版单标签视图里截图），插件会直接告诉你，不会悄悄跳去操作别的窗口。

## 如何配合 DSH 工作

DeepSeek Harness 提供聊天工作区、侧边栏和插件运行时，`dsh-builtin-browser` 负责把真实浏览器接进来，并按你使用的工具模式自动切换形态：

- **默认模式（Code REPL）**：提供一个持久化的 JavaScript REPL（`dsh_browser_code`），外加 4 个常用快捷工具（打开页面、截图、抓取内容、请求人工接管）。多步操作间能复用变量，也比堆一堆原子工具更省上下文。
- **PTC 模式**：在启用 DSH 程序化工具执行器时，展开为 7 个清晰的原子工具（`open`、`tabs`、`snapshot`、`do`、`web_fetch`、`screenshot`、`request_takeover`），同时保留 `dsh_browser_code` 方便需要底层控制时使用。

表单、Cookie、网页引用等专项工具组只在需要时通过 `dsh_browser_load_tools` 按需加载。

## 隐私与安全

- **遥测仅存本地**：诊断和使用记录只保存在你的设备上，不会自动上传。
- **本地加密保险库**：密码和两步验证码采用本地加密保存（支持接入系统钥匙串），仅在域名完全匹配并经你确认后填充。
- **关键步骤由你掌控**：遇到登录、两步验证和验证码都会交给你处理。任意页面脚本执行和仅含元数据的审计记录默认均处于**关闭**状态。

也可以在本地从 Chromium 或 Firefox 导出的 CSV 预览并导入密码：

```sh
node tools/import-password-csv.mjs <passwords.csv> --dry-run
```

## 文档与链接

| 链接 | 内容 |
| --- | --- |
| [使用指南](docs/user-guide.md) | 安装、升级、设置说明与常见问题 |
| [工具参考](docs/tool-reference.md) | 全部浏览器工具的参数与示例 |
| [兼容性矩阵](docs/compatibility-matrix.md) | 各版本与运行环境的详细支持情况 |
| [已知限制](docs/limitations.md) | 当前边界、注意事项与替代方案 |
| [Host Patch 说明](dsh-host-patch/README.md) | 桌面版补丁的应用、检查与还原方法 |
| [更新日志](CHANGELOG.md) | 版本历史与技术变更细节 |
| [Issues](https://github.com/wqty123/dsh-browser/issues) | 问题反馈与功能建议 |

---

<p align="center">
  为 <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> 与 <a href="https://github.com/cordiverse/cordis">Cordis</a> 打造。<br>
  作者微信：<strong>hui13866591135</strong> · <a href="LICENSE">MIT License</a>
</p>
