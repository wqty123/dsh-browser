<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme-hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme-hero-light.svg">
    <img alt="dsh-builtin-browser：把 DSH 原生侧栏浏览器变成你和 Agent 共用的真实浏览器" src="assets/readme-hero-light.svg" width="960">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/wqty123/dsh-browser/stargazers"><img src="https://img.shields.io/github/stars/wqty123/dsh-browser?style=flat-square&amp;label=Stars&amp;color=2563EB" alt="GitHub stars"></a>
  <a href="https://www.npmjs.com/package/dsh-builtin-browser"><img src="https://img.shields.io/npm/v/dsh-builtin-browser?style=flat-square&amp;label=npm&amp;color=CB3837" alt="npm version"></a>
  <a href="https://github.com/wqty123/dsh-browser/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/wqty123/dsh-browser/ci.yml?branch=master&amp;style=flat-square&amp;label=CI" alt="CI status"></a>
  <a href="docs/compatibility-matrix.md"><img src="https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.3%20%3C0.4.1--alpha.2-47848F?style=flat-square" alt="DSH compatibility"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2EA44F?style=flat-square" alt="MIT License"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>中文</strong>
</p>

<p align="center">
  <a href="#相比原生侧栏浏览器多做了什么">对比原生</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#支持的环境">支持的环境</a> ·
  <a href="#如何配合-dsh-工作">工作原理</a> ·
  <a href="#隐私与安全">隐私与安全</a> ·
  <a href="#文档与链接">文档</a>
</p>

---

DSH 自带的侧栏浏览器只是让你在聊天旁**看网页**。**`dsh-builtin-browser`** 把它变成了**你和 Agent 共用的真实浏览器**——Agent 能看到、操作、记住状态，遇到登录或验证码时再稳稳交还给你，密码全程不离开你的电脑。

## 相比原生侧栏浏览器，多做了什么？

| | DSH 原生侧栏浏览器 | `dsh-builtin-browser` |
| --- | --- | --- |
| **谁能用这个页面** | 只能你自己手动看、手动点 | **你和 Agent 共用同一个页面**，不同会话互不串标签 |
| **多步自动化** | 不支持 | **持久化 JS REPL（`dsh_browser_code`）** 在多步间保留变量和状态，PTC 模式下也提供简洁的原子工具 |
| **登录与验证码** | 全程靠你自己处理 | **一键人工接管**当前这一页——你登录完，Agent 接着往下跑 |
| **密码与两步验证** | 无面向 Agent 的保险库 | **本地加密保险库 + TOTP**，仅在域名完全匹配并经你确认后自动填充，明文绝不进对话 |
| **引用网页进对话** | 复制粘贴文本或裸链接 | **结构化网页引用**，选中段落、表格、链接或数学公式直接生成带回跳链接的引用卡片 |
| **多标签、截图与下载** | 仅基础页面展示 | 桌面版与 Web Electron 支持**多标签、截图、Cookie 管理与带登录态下载** |
| **遇到环境限制时** | — | 在单标签 Chrome 网页版上**明确告知限制**，不会悄悄跳去操作别的窗口 |

## 快速开始

桌面版和网页版使用独立的 DSH profile。按你的使用环境安装 **`dsh-builtin-browser@2.0.1`**：

```sh
# DSH 桌面版 / DSH Tauri
dsh plugin --profile desktop add dsh-builtin-browser@2.0.1

# DSH 网页版
dsh plugin --profile web add dsh-builtin-browser@2.0.1
```

> **环境要求**：DeepSeek Harness **`>=0.2.2-rc.3 <0.4.1-alpha.2`**，Node.js **`^24.22.3 || >=26.13.1`**。

**之前装过旧版本？** 先卸载再安装 `2.0.1`：

```sh
dsh plugin --profile desktop remove dsh-builtin-browser   # 网页版请换成 --profile web
dsh plugin --profile desktop add dsh-builtin-browser@2.0.1
```

**DSH 桌面版提示**：如果想启用原生侧边栏视图、多标签页和截图功能，保存好当前工作后，在 **设置 → 浏览器 → 卸载并重新安装** 中应用内置的轻量宿主补丁即可（也可以按 [Host Patch 说明](dsh-host-patch/README.md) 用命令行操作）。不想打补丁的话，直接在设置里切换到本地 Chrome 或 Edge 也能正常用。

桌面版初次安装时优先选择本机 Edge，其次是 Chrome。两者都没有时使用侧栏。启用[浏览器扩展](docs/extension-browser.md)即可沿用日常浏览器的登录状态。扩展未连接时，DSH 会提示重连。只有手动选择「用 DSH 自己的浏览器配置」，才会启动独立配置。已有选择保持不变。

## 支持的环境

<p align="center">
  <img src="assets/browser-carriers.svg" alt="浏览器运行环境：桌面版侧边栏、Web Electron、Chrome 网页版以及本地 Chrome/Edge" width="960">
</p>

支持 DeepSeek Harness **`>=0.2.2-rc.3 <0.4.1-alpha.2`**（已在 `0.4.0-rc.2` 与 `0.4.1-alpha.1` 上完成验证）。

| 环境 | 适合场景 | 使用体验 |
| --- | --- | --- |
| **DSH 桌面版** | 日常浏览与复杂任务 | 原生侧边栏浏览器，支持多标签、截图、下载和 Cookie（需应用桌面版宿主补丁）。 |
| **Web Electron** | 网页模式下的完整自动化 | 独立的 Electron 浏览器，同样支持多标签、截图、下载和 Cookie。 |
| **Chrome 网页版（`dsh web`）** | 轻量查资料、读文章 | 轻量的单标签侧边栏视图，支持浏览、阅读、点击、输入和引用；需要截图、下载或多标签时，切到桌面版、Web Electron 或本地 Chrome/Edge 即可。 |

## 如何配合 DSH 工作

DeepSeek Harness 提供聊天工作区、侧边栏和插件运行时，`dsh-builtin-browser` 直接嵌入其中，并按你使用的工具模式自动切换形态：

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
