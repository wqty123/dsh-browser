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

## 测试门禁

- `tests/compat-contracts.test.mjs` 冻结契约 JSON round-trip 和 schema。
- `tests/compat-catalog.test.mjs` 冻结 feature/tool/error 登记关系。
- `tests/no-hardcoding-guard.test.mjs` 继续禁止版本号分支、个人路径和不稳定 DOM class。
