# 兼容契约架构边界

## 依赖方向

唯一允许的方向是：

`contracts -> facts -> decisions -> report/projection -> SessionAuthority/CarrierPort -> tools/UI`

因此：

- `src/compat/contracts.ts` 不导入任何宿主、设置、provider 或 tool 模块。
- tool layer 不直接探测宿主；它只消费 feature decision。
- provider 不直接读取 settings；它只执行已被 PolicySnapshot 授权的动作。
- 版本号只能作为 evidence 展示，不能作为能力分支条件。
- fallback 必须显式记录 `CompatibilityDecision`；不得静默切换 carrier。
- `unknown` 不得当成 `available`。

## 当前过渡状态

现有代码仍有过渡性例外：`tool-browser/index.ts` 使用 `compat/host-features.ts` 的注册/probe helper，settings 也由 tool state 直接读取。这些例外在 L1/L2 完成前保留，但新增代码不得扩大该方向；新的兼容事实、决策和报告必须先进入 `src/compat` 的契约层。

## L1 只读事实层

L1 只产生事实，不做产品决策，也不改变现有运行路径：

- `src/compat/host-profile.ts` 把现有 desktop/Tauri/web/none 分类投影成 `HostProfile`；版本号只保留为 evidence 字段。
- `src/compat/protocol-probes.ts` 把 `host-features.ts` 的协议探测结果序列化为 methods/modes/evidence，不判断功能是否可用。
- `src/compat/settings-facts.ts` 投影 settings gates、settingsHash 和 malformed evidence；文件缺失按 first-run defaults，文件存在但不可读或 JSON 损坏时 capability gates 继续 fail closed。
- `src/compat/carrier-facts.ts` 为 sidebar/webPanel/chrome/edge/electron 记录 capability status、limitations 和 evidence；未探测的 binary/CDP 必须是 `unknown`，只发现 executable 但未验证 CDP 也必须是 `unknown`，不得当成 `available`。
- `src/compat/collect-facts.ts` 是唯一聚合入口。它读取宿主、协议、settings 和二进制发现结果，但不启动浏览器、不写补丁、不创建或修复 settings、不触发 provisioning。

## 测试门禁

- `tests/compat-contracts.test.mjs` 冻结契约 JSON round-trip 和 schema。
- `tests/compat-catalog.test.mjs` 冻结 feature/tool/error 登记关系。
- `tests/compat-tool-capabilities.test.mjs` 冻结工具能力声明：已定义工具、`CORE_TOOLS`、`TOOL_GROUPS`、`dsh_browser_code` 与 `dsh_browser_load_tools` 都必须由 catalog feature 覆盖，双向漂移即失败。
- `tests/compat-tool-projection.test.mjs` 冻结工具投影：webPanel、gate-off、unknown、显式 fallback 与注册集成。
- `tests/compat-facts.test.mjs` 冻结 L1 fixture 矩阵：宿主分类、协议 facts、settings fail-closed、carrier unknown/degraded 与稳定 cacheKey。
- `tests/no-hardcoding-guard.test.mjs` 继续禁止版本号分支、个人路径和不稳定 DOM class。

## L2 决策编译层

L2 仍处在 shadow mode：它把 L1 事实和 settings gates 编译为不可变输入的决策对象，但不注册工具、不选择 provider、不改变运行路径。

- `src/compat/capability-inventory.ts` 将 `CompatibilityFacts` 冻结为 `CapabilityInventory`。刷新规则保持在采集侧：宿主、协议 scope、settings 或二进制输入可能变化时重新 collect；`cacheKey` 只对语义相同输入稳定，probe 失败必须保留 `unknown/unavailable`，不能乐观升级为 `available`。
- `src/compat/policy-snapshot.ts` 将 settings gates 和浏览器选择编译为 `PolicySnapshot`。`revision` 同时覆盖 settings hash 与 capability hash；任一 gate 或能力输入变化都必须改变 revision。
- `src/compat/decision-compiler.ts` 为 feature catalog 中每个 feature 生成 `CompatibilityDecision`。policy gate 优先于 capability；缺失能力按 fail-closed 处理；fallback 只能作为显式 decision 输出，`automatic` 永远保持 catalog 中的 `false`，不得静默切换 carrier。
- `src/compat/report.ts` 输出 JSON-safe `CompatReport`，包含 host/inventory/policy/decisions/settingsHash/pluginVersion 和状态汇总。默认移除 host root，并脱敏裸绝对路径，便于社区用户提交诊断报告。

## L3 工具投影

- `src/compat/tool-capabilities.ts` 从 `BROWSER_FEATURES` 派生每个工具的 feature/gate/capability 声明，不新增第二张映射；`toolCatalogDrift()` 检出注册面与 catalog 的双向漂移。
- `src/compat/tool-projection.ts` 把编译后的 decisions 投影为每个工具的 `register | degrade | refuse | hide`，在注册前生效：
  - `available` 注册；`degraded` 注册并在描述中带兼容提示；`unavailable`、`unknown` 与缺失 decision 一律 `hide`（unknown 永不等于 available）。
  - fallback 只在投影结果与 `dsh_browser_help topic=compatibility` 中报告，`automatic` 恒为 false，不会切换 carrier。
  - `dsh_browser_help`、`dsh_browser_doctor`、`dsh_browser_load_tools` 是逃生/报告通道，永不隐藏；loader 会列出被隐藏的工具及 reasonCode。
- **gate-off 的选择**：execute/download/auth 等 gate 是 settings 运行时可切换的，因此 gate 关闭的工具 `refuse` 而不是在 apply 时移除。调用时按当前 settings 抛出结构化 `BrowserToolError`（`BROWSER_EXECUTE_DISABLED` / `BROWSER_DOWNLOAD_DISABLED` / `BROWSER_AUTH_DISABLED` / `BROWSER_AUTH_WRITE_DISABLED`，消息含 reasonCode 与 userAction）。当 registry 支持 `when` 条件可见性（能力探针 `conditionalToolVisibility()`：非 `setRoot` root registry）时，gate 关闭期间同时隐藏；root registry 不支持，工具保持可见并结构化拒绝。旧 registry 可能忽略 `when`，所以调用时拒绝始终保留。`code` surface 上 `dsh_browser_code` 是唯一入口，只拒绝不隐藏。
- 投影只在 `Config.compatibility.decisions` 提供时启用；未提供时注册行为不变。会话归属（SessionAuthority）不在此层。
