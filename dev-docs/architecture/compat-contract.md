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

## 执行期策略边界

原始 settings 文件只能由 composition root、`SettingsStore` 和 `src/compat` 的事实/运行时适配层读取。tool layer 不直接读取 settings、不直接 probe 宿主，也不直接编译 facts；它只消费 `src/compat/tool-runtime.ts` 提供的 projection、`ExecutionAuthority` 和注册适配结果。

provider 也不直接读取 raw settings。执行期权限与行为偏好通过 `ExecutionAuthority` 以 `ExecutionSnapshot` 注入：工具调用在开始处捕获一个 `current()` 快照，保证同一次调用中的普通交互 preferences 不混合两个 revision；provider 的最后防线、operator UI 开关和持久数据保留策略使用 `live()` 重新读取编译后的 policy/preferences，因此 operator 关闭权限会影响下一次敏感提交。provider 仍然看不到 settings 文件、storage 实现或原始 JSON。`ExecutionSnapshot.revision` 同时覆盖 policy revision 与 runtime-preferences revision，并进入 receipt/audit 元数据。

工具注册生命周期仍是显式的 `startup-static`：projection 不把启动后重新打开的 gate 动态加回模型工具面；live execution policy 仍会约束每一次实际调用。恢复已隐藏工具需要重启 DSH 或宿主提供的插件重载。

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
- `tests/compat-facts.test.mjs` 冻结 L1 fixture 矩阵：宿主分类、协议 facts、settings fail-closed、carrier unknown/degraded 与稳定 cacheKey。
- `tests/no-hardcoding-guard.test.mjs` 继续禁止版本号分支、个人路径和不稳定 DOM class。

## L2 决策编译层

L2 仍处在 shadow mode：它把 L1 事实和 settings gates 编译为不可变输入的决策对象，但不注册工具、不选择 provider、不改变运行路径。

- `src/compat/capability-inventory.ts` 将 `CompatibilityFacts` 冻结为 `CapabilityInventory`。刷新规则保持在采集侧：宿主、协议 scope、settings 或二进制输入可能变化时重新 collect；`cacheKey` 只对语义相同输入稳定，probe 失败必须保留 `unknown/unavailable`，不能乐观升级为 `available`。
- `src/compat/policy-snapshot.ts` 将 settings gates 和浏览器选择编译为 `PolicySnapshot`。`revision` 同时覆盖 settings hash 与 capability hash；任一 gate 或能力输入变化都必须改变 revision。
- `src/compat/decision-compiler.ts` 为 feature catalog 中每个 feature 生成 `CompatibilityDecision`。policy gate 优先于 capability；缺失能力按 fail-closed 处理；fallback 只能作为显式 decision 输出，`automatic` 永远保持 catalog 中的 `false`，不得静默切换 carrier。
- `src/compat/report.ts` 输出 JSON-safe `CompatReport`，包含 host/inventory/policy/decisions/settingsHash/pluginVersion 和状态汇总。默认移除 host root，并脱敏裸绝对路径，便于社区用户提交诊断报告。
- 工具注册生命周期是显式的 `startup-static`：settings gates、载体选择或探测结果变化后，重新检测只刷新报告，不把已隐藏工具动态加回模型工具面。恢复工具面需要重启 DSH 或宿主提供的插件重载；报告中的 `toolRegistration` 字段机器可读地声明这一点。

## 维护编排层

`src/browser-electron/maintenance-orchestrator.ts` 把 Desktop bridge、DSH Tauri host patch 和 Web client patch 统一成同一个 plan/result 流程，但不复制任何写入逻辑：

- `planMaintenance(HostProfile, intent)` 是纯函数：不读文件、不探测宿主、不写状态。只有 `official-supported`（desktop-bridge）、`tauri`（tauri-host）和 `web`（web-client）得到 `planned` 决策；`third-party-shell`、`official-unsupported`、`none` 以及 profile 拒绝补丁的宿主一律 `refused`，没有 steps 也没有 entry points。
- 每个 planned 决策按 `precheck → backup → apply → verify → restore(on-failure)` 排列，并在 `owners` 中指向现有实现（`host-patch-maintenance.ts`、`bridge-maintenance.ts`、`maintenance-broker.ts`、`bridge-install.ts`、`dsh-host-patch/apply.mjs`）。backup 与 host patch 的 restore 标记为 `delegated`：它们发生在 patcher/installer 自己的事务里。
- `runMaintenancePlan(decision, adapters)` 只调用现有显式入口提供的 adapters：refused 决策不调用任何 adapter；precheck 失败不写也不 restore；backup/apply/verify 失败时只调用一次 owner 的 restore，host patch 的 restore 只报告 patcher 事务回滚的结果，不再写第二次。
- 写入仍然只发生在原有显式入口（`HOST_PATCH_ROUTE`、`BRIDGE_ACTION_ROUTE`、`AUTOMATIC_MAINTENANCE_ROUTE`）。`tests/maintenance-orchestrator.test.mjs` 冻结第三方零写入、阶段顺序与失败回滚行为。
## Web iframe manual-navigation degradation

The Web sidebar iframe is a manual-navigation carrier, not an automation carrier. When no controllable sidebar/CDP bridge exists on a Web host, `dsh_browser_open` may place an HTTP(S) page in the iframe and report `carrier: "web-panel-manual"`; it must not fabricate a session, snapshot, or automation success. Tools that need CDP then fail closed with an explicit decision pointing to `surface: "builtin"` or a CDP-backed Chrome/Edge/Desktop sidebar.

This degradation does not relax the guest proxy boundary: loopback, private/link-local addresses, credentials in URLs, non-HTTP(S) schemes, DNS-rebinding resolution changes, and DSH-host targets remain refused by the proxy. Manual means human-visible navigation only, never a network or automation bypass.
