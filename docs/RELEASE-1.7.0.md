# dsh-agent-orchestrator 1.7.0

受控递归自我改进（RSI）：在不改动不可变内核的前提下，让编排器从自身执行结果里积累经验、提出策略与调参建议，并在人工可控的灰度与自动回滚机制下逐步生效。

## 新增

- **0-Token 客观结果采集**：`OutcomeStore` 记录任务终态、独立终审 `passed` / `issues`、执行器中中断、审批拒绝、返工窗口、`worker_handback` 与 Watchdog 静默信号，按 `taskType × modelTier` 统计一次通过率与终审打回率。归因按 `taskId` 幂等差分，同一任务多次事件不会重复计数。
- **L1 策略避坑库**：`PolicyStore` 负责策略准入门禁与生命周期。`prompts/router.md` 仍为不可变内核（`dsh-router`），动态规则写入独立的 `dsh-router-rsi`；Router 规则仅允许 `workspace` / `workspace+taskType` 作用域，必须带 `worker_handback` 或 3 分钟内错派早停证据，且始终需要人工批准。Worker / Reviewer 的避坑与漏检条目按预算裁剪后注入现有提示词。
- **L2 统计调参建议**：`evaluateTuningProposals` 根据统计建议升降 `modelTier`、开关 `autoForTypes`，以运行时覆盖实现，不改 `cordis.patch.yml`，可一键撤销；已撤销提案在新增足够样本前不重复弹出。
- **隔离反思会话（Evolver）**：`EvolverManager` 以单飞只读会话运行反思，共享 `WorkerSlots`（默认 `skip-if-busy`，`queue` 模式在槽位空闲时由 `drain()` 排空，优先级低于用户任务和独立终审），超时自动取消并释放槽位。该会话只能看到 `evolve_propose`（零文件 / Shell 工具），隔离作用域校验失败即 fail-closed。
- **灰度与自动回滚**：策略支持确定性 `canary` 分流（Worker / Reviewer 按 `taskId`，Router 按会话 ID），样本达标后自动晋升；通过率相对基线跌超阈值自动回滚，长期未命中或持续负增益自动淘汰。
- **面板「进化」视图**：显示待审 L1 策略与 L2 调参建议、生效 / 灰度 / 已回滚策略、`taskType × modelTier` 统计、可折叠历史记录，并支持手动「立即反思」。客户端版本标记升级为 `b16`。
- **新配置项 `evolution`**：默认 `enabled: false`（仅收集指标与调参建议），可配置触发阈值、冷却、超时、槽位策略、灰度比例、回滚阈值、返工窗口与各角色注入预算。

## 兼容性

- 需要 DSH `0.4.0-rc.1` 或更新的 `0.4.x`；Node.js 要求不变（`24.22.3+` / `26.13.1+`）。
- 仍在 DSH `0.3.x` 的环境继续使用插件 `1.5.x`。
- 新增的 `evolution` 配置全部可选，旧配置无需修改；未开启时行为与 1.6.0 一致（仅静默采集指标）。

## 验证

```
tsc --noEmit     通过
vitest           53 test files / 647 tests passed
pnpm build       双端构建成功
```
