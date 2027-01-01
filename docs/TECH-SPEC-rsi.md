# Technical Spec: SuperAgent 受控递归自我改进（RSI / v1.7）

> 适用范围：`dsh-agent-orchestrator`（分支 `feat/v1.7.0-rsi`，目标 DSH `^0.4.0-rc.1`）
> 产品策略：**L2 自动调参 + L1 Worker/Reviewer 避坑先行，Router 仅放开窄口径纠偏（`worker_handback` / 错派早停）**

---

## 1. 模块边界与文件映射

| 层 | 文件 | 职责 | 副作用 / 依赖 |
|---|---|---|---|
| **Core（纯逻辑）** | `src/core/rsi-outcome.ts` | `OutcomeStore`：0-Token 客观结果采集、返工窗口修订、handback 证据缓冲、`taskType × modelTier` 统计、自动触发判定 | 仅通过 `InjectableKv` 持久化（键 `rsi-outcomes-v1`） |
| **Core（纯逻辑）** | `src/core/rsi-tuner.ts` | `evaluateTuningProposals`：L2 统计调参器（升降 `modelTier`、开关 `autoForTypes`），按既有提案去重 | 无副作用纯函数 |
| **Core（纯逻辑）** | `src/core/rsi-policy-store.ts` | `PolicyStore`：L1 策略准入门禁、不可变内核保护、Router 窄口径门禁、确定性灰度分流、**幂等差分归因**、自动转正/回滚、衰减淘汰、L2 运行时覆盖 | `InjectableKv`（键 `rsi-policies-v1`、`rsi-tuning-v1`） |
| **Host（编排）** | `src/host/evolver-manager.ts` | `EvolverManager`：单飞只读隔离反思会话生命周期、共享 `WorkerSlots`（支持 `skip-if-busy` 与 `queue` + `drain()`）、超时释放、fail-closed 隔离校验 | `SessionBridge`、`WorkerSlots`、`OutcomeStore`、`PolicyStore` |
| **Host（工具）** | `src/host/evolver-tools.ts` | `makeEvolveProposeTool`：Zod 校验 `evolve_propose`（最多 3 addOrUpdate + 3 retire） | 仅注册于 Evolver 会话 scoped `agent.ctx.tools` |
| **Host（提示词）** | `prompts/evolver.md`、`src/host/prompts.ts` | 不可变内核 `dsh-router`（order 10）+ 动态 `dsh-router-rsi`（order 10.5）；Worker `buildAssignment` 与 Reviewer `buildReviewAssignment` 追加预算裁剪后的避坑/漏检条目 | 永不修改 `prompts/router.md` / `worker.md` / `reviewer.md` |
| **Host（分类与路由）** | `src/host/agent-classifier.ts`、`src/host/remote.ts`、`src/host/panel-route.ts`、`src/index.ts` | 第 4 角色 `'evolver'`（严格 `allow: ['evolve_propose']`）；动态刷新 Router RSI section 并记录已注入的 Router 策略归因；Watchdog 沉默接入；Remote + 单端点 HTTP 动作路由 | 复用 `panel-route.ts` `kind: 'exact'` + `auth: 'required'` + GET/POST 分离 |
| **Client（面板）** | `src/client/evolution-view.tsx`、`src/client/panel.tsx`、`src/client/host.tsx`、`src/client/api.ts` | 顶栏「进化 (N)」切换视图：待审 L1 提案、L2 调参建议、生效/灰度/已回滚策略、类型×档位统计、手动「立即反思」 | 纯 `React.createElement`，与既有任务视图互不干扰 |

---

## 2. 持久化与接口契约（与代码 1:1 对齐）

### 2.1 `storageDomain` KV 键（复用 `dsh_agent_orchestrator` 域 `kv` 表）
- `rsi-outcomes-v1`：`{ outcomes: TaskOutcome[] (cap 500), handbacks: HandbackEvidence[] (cap 120), lastEvolutionAt?, outcomesSinceLastEvolution }`
- `rsi-policies-v1`：`{ policies: RsiPolicy[] (cap 200), attributedTasks: Record<string, AttributedTaskRecord> (cap 500) }`（向后兼容旧版裸数组 `RsiPolicy[]`）
- `rsi-tuning-v1`：`{ proposals: TuningProposal[] (cap 100), overrides: TuningOverrides }`

### 2.2 面板 HTTP / Remote 契约（单端点 `/api/dsh-agent-orchestrator/panel`）
| 方法 | Action | 参数 | 返回 |
|---|---|---|---|
| `GET` | `evolutionSnapshot` | 无 | `EvolutionSnapshot` |
| `POST` | `triggerEvolution` | 无 | `{ started, runId?, queued?, reason?, tuningProposalsAdded? }` |
| `POST` | `applyPolicyAction` | `{ policyId, policyAction: 'canary' \| 'activate' \| 'reject' \| 'rollback' \| 'retire' }` | `{ ok, policy?, reason? }` |
| `POST` | `applyTuningAction` | `{ proposalId, tuningAction: 'apply' \| 'dismiss' \| 'revert' }` | `{ ok, proposal?, reason? }` |

> 所有写动作均纳入 `WRITE_ACTIONS`，`GET` 访问一律返回 `405`；路由保持 `auth: 'required'`。

---

## 3. 五大关键工程边界与修正设计

### 3.1 幂等差分归因（修复重复计数 Bug）
同一 `taskId` 可能先后触发多次归因事件：`ready` → `review.issues` → 15 分钟内 `rework`（或 `interrupt`）。
- **不变量**：每个 `taskId` 对同一条策略的 `stats.outcomes` **最多加 1**。
- **实现**：`PolicyStore` 维护 `attributedTasks: Map<string, AttributedTaskRecord>`（容量上限 500，FIFO 淘汰）：
  ```ts
  interface AttributedTaskRecord {
    modes: Record<string, 'canary' | 'active'>
    firstPassSuccess: boolean
    hadReviewIssues: boolean
    hadRework: boolean
  }
  ```
  - 首次结算某 `taskId`：写入记录并执行 `outcomes += 1`，按当前布尔值累加 `firstPassCount` / `reviewIssuesCount` / `reworkCount`。
  - 后续再次结算同一 `taskId`：不增加 `outcomes`，仅按 `next - prev` 施加差分（例如 `firstPassSuccess` 从 `true` → `false` 则 `firstPassCount = Math.max(0, firstPassCount - 1)`，`hadReviewIssues` 从 `false` → `true` 则 `reviewIssuesCount += 1`），并重新检查自动回滚与晋升条件。

### 3.2 `evolution.slotPolicy: 'queue'` 与 `drain()`
- `slotPolicy === 'skip-if-busy'`（默认）：并发池满直接跳过，不阻塞也不排队。
- `slotPolicy === 'queue'`：并发池满时合并记入 `pendingTrigger = { reason, queuedAt }`（最多保留 1 个待跑槽位，不堆叠队列），`status()` 暴露 `queued: true`；
- 在 `workerManager.onSlotFree` 中先调用 `reviewManager.drain()` 再调用 `evolver.drain()`，保证用户任务与独立终审优先级始终高于后台进化。

### 3.3 Watchdog 沉默信号接入
- `WatchdogDeps` 增加可选回调 `onSilenced?: (taskId: string, silentMs: number, at: number) => void`，在 `Watchdog.silence()` 与孤儿任务恢复时触发；
- `src/index.ts` 将其接入 `outcomes.recordWatchdogSilence(taskId, at)`，使 `watchdogSilenceCount` 真实反映无响应/沉默事件。

### 3.4 窄口径 Router 策略归因
- `agent-classifier` 在给 Router 会话注册 `dsh-router-rsi` 时保存该会话实际应用的 `Array<{ id: string; mode: 'canary' | 'active' }>`，并暴露 `routerRsiAttribution(routerSessionId)`；
- `WorkerManager.launch()` 构造任务归因列表时，将 `task.routerSessionId` 当前生效的 Router 策略条目与 Worker 策略条目合并去重写入 `task.appliedPolicies` / `task.appliedPolicyIds`；
- 当该任务结算或因错派早停/handback 失败时，Router 策略同样获得准确归因并支持自动回滚。

### 3.5 前端 `EvolutionView` 控制面验证
- `Panel` 顶栏在 `onToggleEvolution` 存在时渲染 `进化`（有待审提案时显示 `进化 (N)`）；
- 切换到进化视图后，完整呈现待审 L1 提案（带证据任务 ID）、L2 调参建议、生效/灰度/回滚中策略与 `taskType × modelTier` 统计，所有按钮回调与禁用状态可测。

---

## 4. TDD 测试矩阵（Red → Green → Refactor）

| 编号 | 目标模块 | 测试用例（先红后绿） | 预期 Red 失败原因 |
|---|---|---|---|
| **T1** | `PolicyStore` | 同一 `taskId` 先 `ready` 归因、后 `review.issues` 与 `rework` 二次归因时，`outcomes` 保持为 `1`，`firstPassCount` 从 `1` 降为 `0`，`reviewIssuesCount` 与 `reworkCount` 均变为 `1`，且达标跌破基线时触发自动回滚 | 当前实现未做按 `taskId` 差分去重，`outcomes` 会变成 `2`/`3` 且 `firstPassCount` 残留为 `1` |
| **T2** | `PolicyStore` | `attributedTasks` 经持久化 `restore()` 后二次归因仍保持幂等不重复计数 | 当前未持久化 `attributedTasks` |
| **T3** | `EvolverManager` | `slotPolicy: 'queue'` 在池满时返回 `queued: true` 且 `status().queued === true`；释放槽位触发 `drain()` 后自动启动 Evolver 并清空 `queued` | 当前只实现了 `skip-if-busy`，池满直接跳过且无 `drain()` 方法 |
| **T4** | `Watchdog` + `index.ts` | Worker 沉默超阈值触发 `watchdog.sweep()` 后，`onSilenced` 回调触发且 `outcomes.getOutcome(taskId)` / 后续结算记录 `watchdogSilenceCount >= 1` | `Watchdog` 无 `onSilenced` 钩子，`src/index.ts` 未接线 |
| **T5** | `AgentClassifier` + `WorkerManager` + `index.ts` | 激活窄口径 Router 策略后启动新任务，该任务的 `appliedPolicies` 包含该 Router 策略 ID，结算后对应 Router 策略的 `activeStats.outcomes === 1` | 当前 `appliedPolicies` 仅含 Worker 策略，不含 Router 策略 |
| **T6** | `Panel` + `EvolutionView` | 渲染带 `evolutionSummary` 的 `Panel` 显示 `进化 (2)`；切换进入 `EvolutionView` 渲染 L1 提案、L2 调参、策略状态与统计；点击审批/采纳/撤销/回滚/立即反思分别触发精确回调；运行中按钮禁用 | 新建 `tests/rsi-panel.spec.tsx` 验证前端交互与无障碍状态 |

---

## 5. Code Review 加固契约（v1.7 收口）

- **Router 窄口径作用域与会话分桶**：`target === 'router'` 仅接受 `workspace` / `workspace+taskType`（拒绝 `global`）；所有 `workspace*` 作用域强制校验非空 `workspaceKey`。Router 选择策略时按 `{ sessionId, workspaceKey }` 进行 `bucketKey` 确定性灰度分流，会话级 `router` 选型兼容匹配同工作区的 `workspace+taskType` 规则。
- **客观计数与早停/返工边界**：`recordTaskEnd` 对 `interruptCount` / `approvalRejectionCount` / `handbackCount` / `reworkCount` 采用 `Math.max(existing, task, pending)` 防止重复叠加；`TaskOutcome` 记录 `lastReadyAt` 作为返工窗口基准；`hasRouterNarrowEvidence` 将 `EARLY_STOP_MISROUTE_MS`（默认 3 分钟）内的 `blocked`（含 `interruptCount > 0`）人工打断一并视为错派早停证据。
- **Reviewer 策略归因闭环**：`ReviewManager` 启动终审时将选中的 `reviewerRsi.applied` 合并去重写入 `task.appliedPolicies`，`onReviewCompleted` 同步合并进 `TaskOutcome` 并对 `passed` / `issues` 均执行幂等归因。
- **L2 统计调参稳健性**：`pickUpgradeTier` 仅推荐严格更高 rank 且（若已有 ≥3 样本）通过率高于当前档位的目标；不把 `'default'` 桶误归属到具名 `currentTier`；`reverted` 提案在新增至少 `minUpgrade` 个样本前保持去重。
- **Host 容错与隔离收口**：`TaskCoordinator` 所有 RSI 钩子统一 `try/catch` 隔离；返工计数移至 `store.transition` 成功之后并受 `reworkWindowMs` 门禁控制；`EvolverManager.markEvolutionRun` 延后至 `bridge.inject` 成功后执行；`agent-classifier` 抽取共享 `applyIsolatedRole`（Evolver 工具注册失败即 fail-closed），Router RSI overlay 独立 `try/catch` 且仅注册成功后更新归因。
- **Client 契约与交互健壮性**：`api.snapshot()` 透传并校验 `evolutionSummary`，`api.evolutionSnapshot()` 校验关键数组与结构字段；`PanelContainer` 展示触发/失败反馈并通过同步 in-flight 锁防双击竞态；`EvolutionView` 在 `!data.enabled` 时禁用反思按钮，全量使用 `evo.*` 本地化键，按 `POLICY_ACTIONS_BY_STATUS` 映射操作，并提供可折叠的历史记录区块（客户端版本标记升级为 `b16`）。
