# 侧栏账号密码库与一键填充 MVP 安全设计

## 1. 目标与非目标

### MVP 目标

1. 在设置页管理账号密码：新增、编辑、删除、查看站点与用户名。
2. 密码不以明文落盘；模型上下文、日志、诊断导出和普通设置文件不接触明文密码。
3. 侧栏浏览器提供“一键填充”：用户在当前登录页选择匹配账号后，由浏览器把用户名和密码填入表单。
4. Cookie 优先：有效 Cookie 已让用户保持登录时不弹出密码填充；只有 Cookie 缺失、过期或失效时才需要账号密码。
5. 提供 Cookie 自动登录诊断：能区分“没有 Cookie”“Cookie 已过期”“Cookie 存在但站点不认”“站点不使用 Cookie 登录”“跨 carrier 不共享”。
6. Web 侧栏登录表单提交后提供“保存密码/暂不”提示；只有用户明确点击保存才写入密码库。

### MVP 非目标

- 不做浏览器级同步，不导入 Edge/Chrome 密码库，不读取系统浏览器加密数据库。
- 不让 Agent 直接读取明文密码。
- 不做无确认的自动填充；密码填充必须由用户点击触发。
- 不承诺在钓鱼站、近似域名、iframe 嵌入第三方登录页上自动填充。
- 不把 Web panel、Desktop native sidebar、外部 Chrome/Edge 的 Cookie 强制合并；跨 carrier 登录态迁移是单独能力。
- Desktop native sidebar 的自动保存捕获不在本 MVP 内实现。

## 2. 当前基础与缺口

当前仓库已有：

- `dsh_browser_fill`：通用批量表单填充工具，但需要调用者提供字段值，不是密码管理器。
- `dsh_browser_auth`：导出/恢复 Cookie；导出物本身就是 live credential，不能进入日志或模型上下文。
- 侧栏会话 Cookie 持久化：按 `DSH_HOME` 保存和恢复；同一 home 的工作区共享登录。
- `cookies.persist`：控制外部浏览器/插件 profile 的登录态保留。
- Desktop native sidebar 客户端已经能通过 `DesktopNativeViews.command()` 对当前页面执行受限 CDP `Runtime.evaluate`。
- Web iframe guest 已经有 `postMessage` 命令协议，用于引用、摘要、历史等操作。

缺口：

- 没有账号密码元数据模型。
- 没有加密密码库。
- 没有设置页管理 UI。
- 没有从浏览器 chrome 触发填充的用户入口。
- 没有统一的“当前页面是否已登录/是否可填充”判断。
- Cookie 持久化失败时缺少面向用户的诊断分解。

## 3. 核心安全边界

### 3.1 身份与授权

- 设置页读写密码库必须走宿主认证 route，沿用 settings route 的 same-origin + loopback 规则。
- 浏览器页面本身不能直接读密码库；它只能接收一次填充结果。
- 填充动作必须由浏览器 chrome 中的人类点击触发。网页不能自行请求密码。

### 3.2 明文密码的最小生命周期

明文密码只允许出现在：

1. 用户在设置页输入/编辑密码时的客户端内存。
2. 密码库 route 解密后的极短服务端内存。
3. 用户点击填充后，用于执行填充脚本的一次性 payload。
4. Web guest 提交登录表单时产生的候选密码：只经一次性 guest→chrome message 和 chrome 内存短暂保存，用户确认后写入密码库；忽略、替换或超时后丢弃。

明文密码不得出现在：

- `settings.json`。
- 工具输出、日志、diagnostics、audit event、CompattReport。
- 模型可见上下文。
- URL、postMessage 持久队列、localStorage、sessionStorage、Cookie。

### 3.3 Agent 边界

MVP 不向 `dsh_browser_*` 暴露“读取密码”的工具。后续如果增加 Agent 自动登录，也只能使用 opaque credential handle：

```text
dsh_browser_fill_saved_login({ credentialId, confirm? })
```

输出只能是 `{ filled: true, fields }` 或错误，不能返回用户名/密码。该工具不在本 MVP 内实现。

## 4. 数据模型

### 4.1 密码库条目

```ts
interface CredentialEntryMeta {
  id: string                 // opaque random id
  origin: string             // canonical scheme://host[:port]
  username: string
  createdAt: string
  updatedAt: string
  lastUsedAt?: string
  note?: string              // 不允许写密码
}
```

内部存储条目额外携带 encrypted secret：

```ts
interface StoredCredentialEntry extends CredentialEntryMeta {
  secret: {
    alg: 'A256GCM'
    iv: string                 // base64
    tag: string                // base64
    data: string               // base64 ciphertext of password utf8
  }
}
```

### 4.2 密码库文件

位置：

```text
<DSH_HOME>/dsh-builtin-browser-host/credential-vault.json
```

约束：

- 文件权限尽可能为 `0600`，目录为 `0700`。
- 原子写入：临时文件 + rename；失败时保留旧完整版本。
- schema 版本化：`dsh.browser.credential-vault/v1`。
- 条目独立校验：坏条目跳过并记录诊断，不让整个库不可读。

### 4.3 主密钥与保护后端

密码使用随机 256-bit master key 派生的 AES-GCM 加密。master key 不直接出现在 vault JSON 中。

MVP 后端顺序：

1. **Windows DPAPI**：可用时用 CurrentUser scope 保护 master key。加密/解密通过 PowerShell 标准输入/输出传输 base64，不把 secret 放进命令行。
2. **file-key fallback**：生成随机 master key，存入同目录 `credential-vault.key`，权限 `0600`。这不是 OS keychain；它只保证密码不明文落盘，不能防御已经获得同一 OS 用户文件读取能力的攻击者。
3. 后续扩展：macOS Keychain、Linux Secret Service、Electron safeStorage。

这样划分是刻意的：MVP 先在 Windows 上获得接近系统级保护，同时保持跨平台可运行；fallback 的限制必须在设置页和文档中明示。

## 5. 填充流程

### 5.1 用户触发流程

1. 浏览器 chrome 检测当前 target URL。
2. 前端请求 `GET /dsh-builtin-browser/credentials?origin=<origin>`。
3. 服务端只返回 metadata，不返回密码。
4. 有匹配条目时，工具栏显示“填充登录”按钮/菜单。
5. 用户点击具体账号。
6. 前端请求 `POST /dsh-builtin-browser/credentials/use`。
7. 服务端解密该条密码并更新 `lastUsedAt`。
8. 前端把用户名/密码一次性送入当前 carrier 的填充 executor。
9. executor 找到登录表单并填充；随后丢弃 payload。

### 5.2 严格 origin 匹配

匹配键是 canonical origin：

```text
scheme + host + port
```

规则：

- 默认只匹配完全相同的 origin。
- `https://example.com` 不匹配 `https://login.example.com`。
- `https://example.com` 不匹配 `http://example.com`。
- 非标准端口必须参与匹配。
- 后续可以有用户显式确认的“同站点允许”策略，但 MVP 不做。

### 5.3 页面填充 executor

填充脚本语义：

- 优先寻找 `input[type=password]` 所在的 form。
- 用户名候选：`autocomplete=username/email`、name/id/placeholder 含 user/email/account/login 的 input。
- 密码候选：`type=password`。
- 使用 native setter，并派发 `input`/`change`，兼容 React/Vue。
- 不自动 submit；MVP 的一键填充是填充，不是自动登录提交。
- 返回填充字段数量和失败原因，不返回秘密值。

 carrier 实现：

- **Desktop native sidebar**：复用 `NativeViewPage` 的 `Runtime.evaluate` 通道。
- **Web iframe guest**：扩展 guest `postMessage` 命令协议，新增 `autofill` operation；guest runtime 在页面内执行填充并 ack。
- **外部 Chrome/Edge**：MVP 不实现插件密码库填充；用户应优先使用浏览器自己的密码管理器。

## 6. 设置页管理

设置页新增“账号密码”分节：

- 条目列表：origin、username、updatedAt/lastUsedAt。
- 新增：origin、username、password、note。
- 编辑：username/note；密码留空表示不变，填写表示替换。
- 删除：需要用户确认。
- 不显示明文密码；MVP 不提供“查看密码”。

设置页只拿 metadata；只有保存新增/修改密码时把明文 POST 给服务端。编辑框清空后立即丢弃本地状态。

## 7. Cookie 自动登录诊断

Cookie 自动登录与密码库是两个机制：

- Cookie 是登录完成后的会话凭证。
- 密码是重新建立会话的凭证。

如果 Cookie 有效，浏览器本应自动进入登录态。诊断必须回答：

| 诊断 | 含义 | 用户动作 |
| --- | --- | --- |
| `cookie-none` | 当前 carrier/profile 没有该站点 Cookie | 使用密码登录或确认是否换过 carrier/profile |
| `cookie-expired` | 有过期时间且已过期 | 重新登录 |
| `cookie-present` | Cookie 存在；是否有效要由站点判断 | 若仍退出，检查站点风控/设备绑定/服务端会话失效 |
| `site-not-cookie` | 站点主要用 localStorage/token 而不是 Cookie | 仅恢复 Cookie 不够，需要站点存储或重新登录 |
| `carrier-mismatch` | Cookie 在另一个 carrier/profile | 切回原 carrier，或显式迁移/重新登录 |
| `restore-error` | Cookie 恢复文件损坏或条目无效 | 查看诊断，必要时重新登录 |

MVP 实现上先做只读诊断 helper：按输入地址的站点主机检查当前可见 Cookie 持久化状态，不导出 Cookie value。它不证明“一定已登录”，只证明“浏览器是否应当向该站点发送 Cookie”。

当前实现的边界：`GET /dsh-builtin-browser/cookie-status?origin=<origin>` 只覆盖 Web 侧栏访客 Cookie（Cookie 按浏览器规则不以端口区分），并只返回状态、计数和最近过期时间；不返回 Cookie 名称或值。`cookie-present` 表示至少有一个站点范围内未过期 Cookie，`matching` 才表示会随被检查的根地址发送的数量。Desktop native sidebar、Chrome、Edge 和 Electron profile 使用各自浏览器存储，因此该结果不能直接证明跨 carrier 状态。

## 8. 失败与滥用防护

- 填充失败不能回退到把密码写进错误消息。
- 对不存在/不可读 vault，表现为空库，但写操作必须显式报错。
- vault JSON 损坏时保留 `.bak`，不覆盖。
- 每次填充都要有用户点击；网页脚本不能触发 route。
- 永远不自动填充跨 origin iframe 里的密码框；MVP 只填充 top document。
- `file-key` fallback 必须在 UI/文档中说明其保护边界。

## 9. 测试要求

### 单元测试

1. vault round-trip：新增后能解密填充；文件中没有明文密码。
2. AES-GCM 篡改任一 ciphertext/tag 后解密失败。
3. 坏 vault 不覆盖旧文件，坏条目单独跳过。
4. origin canonicalization：协议、host 大小写、默认端口、显式端口。
5. 填充脚本：能填 username/password；React-style setter；不 submit。
6. route admission：跨 origin、Origin null、非 loopback 写请求拒绝。
7. metadata list 不包含 secret 字段。

### 集成测试

1. Web iframe guest `autofill` postMessage round-trip。
2. Desktop native `Runtime.evaluate` executor 可被 fake nativeViews 验证。
3. 设置页添加/删除/编辑只发送一次秘密，不在后续 GET 中出现。
4. Cookie 诊断不会输出 cookie value。

## 10. 实施拆解

### PR 1：密码库核心与 route

- `credential-vault.ts`
- `credential-vault-route.ts`
- host route 注册
- vault/路由单元测试

### PR 2：设置页管理 UI

- `CredentialsSettings` React 组件
- locale 文案
- GET/POST/DELETE client 调用
- UI 测试/类型检查

### PR 3：侧栏一键填充

- 浏览器工具栏入口
- native executor
- Web iframe guest autofill operation
- 单元和 fake integration tests

### PR 4：Cookie 自动登录诊断

- origin-scoped cookie status helper
- 设置页或诊断入口展示
- 不输出 cookie value 的测试

这些 PR 可以按依赖顺序合并，但 MVP 也可以先在一个 feature branch 上整体实现再拆分。
