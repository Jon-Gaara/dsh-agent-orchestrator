# dsh-agent-orchestrator

在 DeepSeek Harness 里实现 **Router / Worker 超级代理架构**：Router Session 只做路由，把请求分派给独立的 Worker Session 执行，Worker 用结构化报告回传结果。

- Router **不写代码**：看请求、决定接/转/停/忽略，然后交给 Worker
- **多个 Router 可以同时在线**：每个 Router 独立归属自己的任务和追问目标，报告按归属精准回传，`maxWorkers` 并发池全局共享
- Worker 是**隔离会话**：只拿原始请求，不知道计划、不看历史
- 显式复用（Fast Path）：通过 `@task-xxx`、面板「设为追问目标」或直接在未停止的 Worker 会话中追问时，直接追加给该 Worker，不重开（不会仅因提示词内容相同/相似而自动合并任务）
- 报告是唯一回传通道，且**先落库再通知**，崩溃不丢状态

---

## 安装

**从 npm 安装**（推荐）：

```bash
dsh plugin install dsh-agent-orchestrator
```

指定版本：

```bash
dsh plugin install dsh-agent-orchestrator@1.6.0
```

**从本地目录安装**（开发时）：

```bash
pnpm build
dsh plugin install file:/path/to/dsh-agent-orchestrator
```

安装后**完全重启** DeepSeek Harness（插件从 `node_modules` 加载，HMR 不监听它）。

> 需要 DSH `0.4.0-rc.1` 或更新的 `0.4.x`；对应 DSH 自身要求的 Node.js 版本（`24.22.3+` / `26.13.1+`）。仍在 DSH `0.3.x` 上的环境请使用插件 `1.5.x` 版本。

> ⚠️ 用 `file:` 本地安装时，改了 `prompts/*.md` 必须**重新安装**：`file:` 依赖是拷贝，不是软链 —— 只重启不会生效。用 `pnpm build && dsh plugin install .` 重新装一次即可。

> 本机 `npm` 默认走淘宝镜像（`registry.npmmirror.com`），npm 上的包通常几分钟内同步；若 `dsh plugin install` 找不到版本，可加 `--registry=https://registry.npmjs.org/`。

## 使用

1. 新建会话，选择 **`dsh-agent-orchestrator 主 Session`** 预设
2. 直接说需求。Router 会判断并派发给 Worker；要复用已有任务（包括已 `ready`/`blocked`/`failed` 的任务），请在消息中带上 **`@task-xxx`**、先在面板点 **「设为追问目标」**（仅作用于下一条消息），或直接在该任务的 Worker 会话中输入——否则即使提示词一模一样，Router 默认也会新建任务
3. 打开侧栏的 **Super Agent 面板**看任务

面板（每个任务一张卡片）：

**顶栏** —— 右上角是 **「进化 (N)」** 视图切换按钮（有待审 L1 策略或 L2 调参建议时显示待审角标，点开可审批提案、查看生效/灰度策略、类型×档位统计、可折叠历史记录与手动触发「立即反思」）、**专注模式开关**（开启后 P1 常规完成先暂存汇总，关键事件仍即时通知）、当前 Router 有待汇总条目时按需出现的**立即汇总**按钮、**桌面通知开关**（任务结束或需要人介入时弹窗，默认关闭），以及**清理无效任务**按钮（只在存在"已结束且会话打不开"的任务时出现）。副标题末尾有客户端版本标记（如 `· b16`）：重装后刷新浏览器，一眼就能确认加载的是新包，不用开 DevTools。

**指标与槽位** —— `运行中` 下方是并发槽位的图形化展示：`maxWorkers ≤ 8` 时是分段格，一眼数得清占了几个；`> 8` 时退化成连续条看占比。`待人工决定 > 0` 时用琥珀色标出。启用了触发器或 Journal 时，下方会附带一行轻量**状态条**（显示脚本数 / `subprocess` 可用性、Webhook 启用或未配密钥提示、离线待投数，以及 Journal 目录与已记录条数）。

**筛选** —— 四个互斥的 Tab，各自带计数：

| Tab | 包含 |
|---|---|
| 全部 | 所有任务 |
| 待处理 | `waiting` / `blocked` / `failed`、带 `attention` 提问、`ready` 且 `align.actionNeeded.required === true`、或卡在工具审批（**不包含 `stopped`**：停下是你的动作，不是"在等你"） |
| 进行中 | 不需要人、时间会推进的 `running` / `pending` |
| 已结束 | 不需要人、也不会再动的 `ready` / `stopped` |

**卡片** —— 主标题取原始请求首行前 40 字符（与侧栏 Worker 会话名一致）；任务 ID 在次要行，点旁边的图标即可复制；`Worker 会话 ID` 收在「打开 Worker 会话」按钮的悬停提示里。

**操作按当前状态动态呈现** —— 不可执行的操作**直接不显示**，而不是置灰占位：

| 操作 | 何时出现 |
|---|---|
| 设为追问目标 / 取消追问目标 | 未停止的任务；再次点击可取消 |
| 打开 Worker 会话 | 会话存在且可打开时 |
| 查看原始请求 / 完整报告 | 始终；抽屉可再次点击或点右上角「收起」关闭 |
| 批准 / 拒绝 | 当 Worker 卡在工具审批时，每个待审批请求在卡片顶部各自呈现，按 `approvalId` 精确提交（点击后本地立即锁定，防连点） |
| 查看参数 | 待审批请求带有脱敏摘要时；点击后按需加载完整参数预览。预览不进入轮询快照，只保存在当前页面内存 |
| 独立终审 | `ready` 且没有排队中/运行中的终审时（可在 `review` 配置中启用自动终审） |
| 停止 | 未停止的任务 |
| 移除 | 已结束且不占活工作的任务；默认会同步归档关联的 Worker / 终审会话（可逆，由 `archiveOnRemove` 控制） |

审批等待横幅会显示脱敏参数摘要、原因和可折叠的参数预览。Worker 可以通过 `worker_report` 的 `headline` 和 `align`（目标 / 现状 / 做法 / 验证 / 需要人做什么）汇报简短结论，面板会展示这五项；较长的 `summary` 留在卡片正文和完整报告抽屉里。

侧栏的会话行还会显示**任务数徽章**（有任务才出现；琥珀色 = 有人等你处理），点击进入面板。

---

## 架构

```
                     ┌──────────────────────────────┐
   用户消息 ────────►│ Router Session               │
                     │  router_route  →  决策        │
                     └──────────┬───────────────────┘
                                │ accept / attach / stop / ignore
                ┌───────────────┼────────────────┐
                ▼               ▼                ▼
        ┌──────────────┐ ┌──────────────┐ ┌──────────────┐
        │ Worker A     │ │ Worker B     │ │ Worker C     │
        │ worker_ack   │ │              │ │              │
        │ worker_report│ │              │ │              │
        │ worker_hand… │ │              │ │              │
        └──────┬───────┘ └──────────────┘ └──────────────┘
               │ ReportRelay（退避重试）
               ▼
        ┌──────────────────────────────┐
        │ Router Session 收到报告        │──► router_reply ──► 用户
        └──────────────────────────────┘

     TaskCoordinator ── 生命周期的唯一写入口（状态 / 槽位 / 去重 / 通知原子协同）
     RouterRegistry  ── 多 Router 会话注册表，追问目标按会话隔离
     TurnReportWatch ── turn 结束未交终态报告时催报一次，仍无则判 failed 并释放槽位
     ReportRelay     ── P0 即时通知（含退避重试）
     DigestBuffer    ── 专注模式下按 Router 分桶暂存 P1 `ready` 报告，聚合投递后再提交终态去重
     TriggerRouter   ── 脚本轮询/cron 与匿名 Webhook 的统一显式路由、去重冷却与离线排队
     TaskStore       ── storageDomain（持久化）
     Watchdog        ── 无响应 / 静默恢复
     WorkerSlots     ── maxWorkers 并发上限 + 排队（全局共享，所有 Router 共用）
     OutcomeStore    ── RSI 0-Token 客观结果采集、返工窗口修订与 handback 证据缓冲
     PolicyStore     ── RSI L1 策略准入门禁、灰度归因/自动回滚与 L2 运行时调参覆盖
     EvolverManager  ── RSI 单飞只读隔离异步反思会话调度（共享 WorkerSlots）
```

多个 Router 在线时，上图的第一层可以有多份：每个 Router 有自己的一套 Worker 归属和追问目标，但它们**共享同一个 `maxWorkers` 并发池**，报告只回传给拥有该任务的 Router。

**六个常驻工具 + 两个隔离会话工具**

| 工具 | 谁用 | 作用 |
|---|---|---|
| `router_route` | Router | 一批路由决策（accept/attach/stop/ignore） |
| `router_read` | Router | 读任务/报告/原始请求 |
| `router_reply` | Router | 对用户回复 |
| `worker_ack` | Worker | 认领任务 |
| `worker_report` | Worker | 结构化报告（progress/waiting/ready/blocked/failed） |
| `worker_handback` | Worker | 交回给 Router（超出范围） |
| `review_report` | Reviewer | 仅独立只读终审会话可见；提交 `verdict` / `summary` / `findings`，`runId`、模型与异构标记由 Host 填入 |
| `evolve_propose` | Evolver | 仅只读隔离 RSI 反思会话可见；提交最多 3 条 `addOrUpdate` 与 3 条 `retire` 策略提案，所有硬门禁由 Host 校验 |

Router 看不到 `worker_*`，Worker 看不到 `router_*`；Reviewer 只能看到只读 allowlist 和 `review_report`，Evolver 只能看到 `evolve_propose`（零文件/Shell 工具），均由 agent scope 的 `tools.restrict` 强制保证（fail-closed）。

---

## 配置

在 profile 的 `cordis.patch.yml` 里改（或用插件管理界面）。

```yaml
- id: dsh-agent-orchestrator
  config:
    maxWorkers: 3
```

### 顶层

| 键 | 默认 | 说明 |
|---|---|---|
| `maxWorkers` | `3` | Worker 与 Reviewer 共享的并发槽位上限（1–16），超出排队 |
| `routerPreset` | `dsh-agent-orchestrator-router` | 路由器使用的预设名 |
| `workerPreset` | `dsh-agent-orchestrator-worker` | Worker 使用的预设名 |
| `routerModelTier` | 未设置 | 可选；首次识别到尚无模型选择记录的 Router 会话时，从 `modelTiers` 中取对应档位应用一次，不覆盖已有选择 |
| `archiveOnRemove` | `true` | 从面板移除/清理任务时，是否自动归档关联的 Worker 与终审会话（可逆，仅收起侧栏列表，不删记录） |

### `roleMap` —— 按任务类型定制

```yaml
roleMap:
  research:
    promptFragment: "只做调研，结论要给出处。"
    toolAllowList: [read, glob, grep]
  general: {}
```

| 键 | 说明 |
|---|---|
| `promptFragment` | 追加到该类型任务的角色说明 |
| `toolAllowList` | 该类型 Worker 能看到的**全局**工具白名单（与预设屏蔽取**交集**，空 = 不额外限制） |
| `modelTier` | 该类型 Worker 选用的模型档位名，可以是任意字符串（默认 `strong`，`light` / `strong` 只是示例）；只有 `modelTiers` 里配置了对应映射才生效，否则用 Worker 预设默认模型 |

`router_route` 的 `type` 字段决定用哪一项，默认 `general`。

### `modelTiers` —— 把模型档位映射到真实的 provider / model

```yaml
modelTiers:
  strong:
    provider: deepseek
    model: deepseek-chat
    reasoningEffort: high   # 可选
  light:
    provider: deepseek
    model: deepseek-chat
```

DSH 本身没有抽象的“模型档位”：会话创建后，插件用 `agent.model.select(...)` 只对该会话应用这里的映射（不修改全局默认模型）。
没有对应映射的档位保持静默（继续用 Worker 预设的默认模型）；映射的模型不可用时
插件记一条日志并继续用默认模型启动，任务不会因此失败。

### `retry` —— Worker 启动失败重试

| 键 | 默认 |
|---|---|
| `baseMs` | `5000` |
| `maxMs` | `300000` |
| `attempts` | `3` |

### `watchdog` —— 卡住的任务自动恢复

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | |
| `sweepMs` | `60000` | 巡检间隔 |
| `silenceMs` | `900000` | **有过活动**后静默多久算卡住（15 分钟） |
| `noResponseMs` | `300000` | **从未产生任何活动**多久算卡住（5 分钟） |
| `queueRemindMs` | `1800000` | 排队任务多久提醒一次 Router |

被判定卡住时：取消 Worker 的 turn、释放槽位、把任务标成 `blocked` 并写明原因。

### `relay` —— 报告通知失败重试

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | `false` 时退回"只尝试一次"的旧行为 |
| `delaysMs` | `[1000, 5000, 30000, 300000]` | 重试间隔 |
| `maxAttempts` | `10` | |

报告本身**先落库**，成功与否都不影响数据；这里重试的只是"通知 Router"。Router 尚未识别时通知会**等待**，识别后立即补投。

### `journal` —— 可选 Markdown 流水

`enabled: true` 且提供 `dir` 后，插件把终态、用户决策和（可选）审批结果追加到独占的每日 Markdown 文件，不碰用户手写的日记。`progress` 永不记录；写入失败只记日志，不影响任务状态。

```yaml
journal:
  enabled: true
  dir: /absolute/path/to/journal
  filePattern: dsh-orchestrator-YYYY-MM-DD.md
  recordEvents: [terminal, decision, approval]
```

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 默认关闭 |
| `dir` | 空 | 开启时必填，建议填绝对路径 |
| `filePattern` | `dsh-orchestrator-YYYY-MM-DD.md` | 支持 `YYYY` / `MM` / `DD` |
| `recordEvents` | `[terminal, decision]` | 可选 `approval`；审批结果按最终结算记录 |

写入内容会折叠换行并转义 HTML、反引号和 Markdown 方括号，按事件键在内存中去重。

### `review` —— 独立只读终审（可选）

为 `ready` 的任务启动独立 Reviewer 会话：强制只读工具 allowlist，审阅结果挂在 `task.review`，不修改主任务状态或主报告。`autoForTypes` 匹配的任务在主 Worker 到达 `ready` 后自动启动终审；面板的「独立终审」按钮可以手动启动。

```yaml
review:
  autoForTypes: [code]
  modelTier: review-tier
  requireHeterogeneous: true
  toolAllowList: [read, glob, grep, read_image]
  slotPolicy: queue
  timeoutMs: 1800000
```

| 键 | 默认 | 说明 |
|---|---|---|
| `autoForTypes` | `[]` | 哪些 task type 在主 Worker `ready` 后自动终审 |
| `modelTier` | 未设置 | 指向 `modelTiers` 中的档位；缺失或应用失败时用 Worker 预设默认模型 |
| `requireHeterogeneous` | `true` | 同构或无法确认异构时打告警并把 `heterogeneous` 标为 `false`，不阻止审阅 |
| `toolAllowList` | `[read, glob, grep, read_image]` | 审阅只读 allowlist；写/执行工具和 `worker_*` 会被过滤，无法施加只读限制时审阅失败 |
| `slotPolicy` | `queue` | `queue` 等空闲槽位；`skip-if-busy` 池满时跳过 |
| `timeoutMs` | `1800000` | 运行超时（毫秒）；超时取消 Reviewer、释放槽位并标记 `failed` |
| `promptFragment` | 空 | 附加到终审系统提示和初始任务说明的审阅重点 |

每次终审都有独立 `runId`；主任务被新的追问恢复执行时，旧审阅会标成 `stale` 并取消。插件重启时未完成的审阅会标为 `cancelled`，并保留其只读会话身份。

### `quiet` —— 专注模式与 P0/P1 分级汇总（可选）

开启专注模式后，插件把终态报告分成两档：

- **P0（即时打断）**：待工具审批、`waiting` / `blocked` / `failed`、带 `attention` 提问、或 `ready` 且 `align.actionNeeded.required === true` —— 无论是否开启专注模式，都立刻唤醒 Router 并触发桌面通知
- **P1（安静暂存）**：其余常规 `ready` 完成 —— 专注模式开启期间按目标 Router 分桶持久化在 `digest-buffer-v1`，到达 `digestIntervalMs`、点击面板「立即汇总」或关闭专注模式时，以一条 `[Focus Digest]` 聚合推送给对应 Router；投递成功后再写入终态去重，失败自动退避重试

```yaml
quiet:
  defaultEnabled: false
  persistState: true
  digestIntervalMs: 1800000
```

| 键 | 默认 | 说明 |
|---|---|---|
| `defaultEnabled` | `false` | 首次启动时专注模式的初始开关（持久化生效后以存储状态为准） |
| `persistState` | `true` | 是否把用户在面板切换的专注模式状态持久化到 `storageDomain` |
| `digestIntervalMs` | `1800000` | 专注模式开启时自动汇总间隔（毫秒，默认 30 分钟；`0` 关闭定时自动汇总） |

### `evolution` —— 受控自我进化 RSI（可选，默认仅收集指标）

在 Worker 持续迭代中收集客观执行信号（终态、独立终审 `passed/issues`、执行器中断、审批拒绝、短时返工、`worker_handback`、Watchdog 静默），支持：

- **L2 自动调参建议（0 Token）**：按 `taskType × modelTier` 统计一次通过率与终审打回率，在面板「进化」视图建议升降模型档位或开关 `autoForTypes`（运行时覆盖，不篡改 `cordis.patch.yml`，支持一键撤销；已撤销的提案在新增足够样本前不会重复弹出）
- **L1 策略避坑库**：开启 `evolution.enabled: true` 后，失败聚类或周期阈值命中时后台拉起只读隔离的 **Evolver 会话**（仅允许调用 `evolve_propose`，默认 `slotPolicy: 'skip-if-busy'` 不抢占任务槽位，`queue` 模式下在槽位空闲时自动排空），重点提炼 **Worker 避坑经验 / Reviewer 漏检清单**；**Router 仅放开窄口径纠偏**（必须限定在 `workspace` / `workspace+taskType` 作用域、禁止 `global`，必须具备 `worker_handback` 或 3 分钟内错派早停/手动打断证据，且始终需要面板人工批准）
- **L3 灰度与自动回滚**：策略支持 `canary` 确定性分流（Worker / Reviewer 按 `taskId`，Router 按会话 ID）与幂等差分归因（含 Worker / Reviewer / Router 全路径）；通过率相对基线跌超阈值自动回滚，长期未命中或持续负增益自动淘汰；`prompts/router.md` 为不可变内核，动态规则受严格条数与字符预算限制

```yaml
evolution:
  enabled: true
  collectMetrics: true
  approvalMode: human-approve   # human-approve | auto-canary（router 规则始终需人工批准）
  modelTier: strong
  failureTriggerCount: 2
  periodicTriggerTasks: 10
  cooldownMs: 3600000
  timeoutMs: 300000
  slotPolicy: skip-if-busy      # skip-if-busy | queue
  canaryPercent: 25
  minCanarySamples: 6
  rollbackDropThreshold: 0.15
  reworkWindowMs: 900000
  budgets:
    routerMaxRules: 5
    routerMaxChars: 600
    workerMaxRules: 3
    workerMaxChars: 500
    reviewerMaxRules: 3
    reviewerMaxChars: 400
```

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 是否开启异步 Evolver 反思与 L1 策略注入（关闭时仍运行 0-Token 指标收集与 L2 调参建议） |
| `collectMetrics` | `true` | 是否采集任务客观结果与 `taskType × modelTier` 统计（0 Token） |
| `approvalMode` | `human-approve` | `human-approve` 全部需人工审批；`auto-canary` 仅允许 Worker / Reviewer 规则自动进灰度，**Router 规则始终需人工审批** |
| `modelTier` | 未设置 | Evolver 反思会话选用的 `modelTiers` 档位（缺省使用 Worker 预设默认模型） |
| `failureTriggerCount` | `2` | 同工作区+同任务类型失败聚类或 `worker_handback` 聚类触发反思的阈值（1–20） |
| `periodicTriggerTasks` | `10` | 距上次反思累计完成多少个新任务后触发周期反思（`0` 关闭周期触发） |
| `cooldownMs` | `3600000` | 两次异步反思之间的最短冷却时间（毫秒，默认 1 小时；启动失败不消耗冷却） |
| `timeoutMs` | `300000` | 单次 Evolver 反思会话超时（毫秒，默认 5 分钟；超时自动取消并释放槽位） |
| `slotPolicy` | `skip-if-busy` | `skip-if-busy` 池满直接跳过；`queue` 池满合并排队，待槽位空闲时自动排空（优先级低于用户任务和独立终审） |
| `canaryPercent` | `25` | 灰度策略确定性分流比例（1–100） |
| `minCanarySamples` | `6` | 触发自动晋升或自动回滚前所需的最少归因样本数 |
| `rollbackDropThreshold` | `0.15` | 策略一次通过率相对基线下降超过该值时自动回滚（0.01–1） |
| `reworkWindowMs` | `900000` | 任务最近一次 `ready` 交付后，多长时间内的追问复活计为返工（毫秒，默认 15 分钟） |
| `budgets.*` | `5/600`、`3/500`、`3/400` | Router / Worker / Reviewer 各自注入的动态策略条数与总字符预算上限 |

### `triggers` —— 定时脚本与匿名 Webhook 触发器（可选）

支持把外部检测（本地脚本）与外部推入（CI / 监控 Webhook）按显式路由目标注入活跃的 Router 会话（同一工作区有多个 Router 时拒绝猜测，要求显式配置 `routerSessionId`）；Router 离线且 `queueWhenOffline: true` 时暂存队列（24 小时 TTL），Router 上线后自动补投。

```yaml
triggers:
  scripts:
    - id: git-watch
      intervalMs: 60000
      command: git
      args: [status, --short]
      workspace: /path/to/repo
      cooldownMs: 30000
      queueWhenOffline: true
      prompt: "如有重要变更，请评估后决定是否派发 Worker。"
  webhook:
    enabled: true
    secret: "${WEBHOOK_SECRET}"
    rateLimitPerMin: 60
    triggers:
      - id: ci-alert
        routerSessionId: "<router-session-id>"
        cooldownMs: 10000
```

- **`triggers.scripts[]`（通过 DSH `ctx.subprocess` 执行，绝不经过 shell 解释）**：

| 键 | 默认 | 说明 |
|---|---|---|
| `id` | 必填 | 触发器唯一标识 |
| `intervalMs` / `cron` | 无 | 二选一互斥：`intervalMs` 为毫秒间隔（`>= 1000`），`cron` 为本地时区 5 段表达式 |
| `command` / `args` / `cwd` | `args: []` | 静态可执行文件名及参数数组、工作目录（默认回退到 `workspace`） |
| `timeoutMs` | `30000` | 子进程超时（毫秒） |
| `cooldownMs` | `0` | 成功投递给 Router 后的冷却时间（毫秒） |
| `workspace` / `routerSessionId` | 无 | 显式目标路由（优先 `routerSessionId`；按 `workspace` 时须唯一匹配 1 个活跃 Router） |
| `queueWhenOffline` | `true` | Router 不在线时是否持久化排队等待补投 |
| `prompt` | 无 | 注入 Router 时附带在不可信载荷之前的引导指令 |

> 脚本返回非 0 退出码、超时、空输出或非有损 stdout 的 SHA-256 指纹未变化时均不会唤醒 LLM（0 token）。

- **`triggers.webhook`（匿名端点 `POST /api/dsh-agent-orchestrator/trigger`）**：

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 是否启用匿名 Webhook 端点 |
| `secret` | `""` | 签名共享密钥；**未配置时 fail-closed 返回 `503`** |
| `allowBearer` | `false` | 是否额外允许 `Authorization: Bearer <secret>`（默认只认 HMAC-SHA256 签名） |
| `maxBodyBytes` | `65536` | 请求体字节上限（超限返回 `413`） |
| `timestampToleranceMs` | `300000` | `X-Timestamp` 防重放窗口（毫秒，默认 ±5 分钟） |
| `rateLimitPerMin` | `60` | 鉴权通过后的每分钟请求上限（另有粗粒度预鉴权限流防未授权洪泛） |
| `triggers` | `[]` | 允许触发的白名单条目（`id`、`enabled`、`workspace`、`routerSessionId`、`queueWhenOffline`、`cooldownMs`、`prompt`） |

请求必须携带 `X-Timestamp`（Unix 秒或毫秒）、`X-Idempotency-Key`（同 key 并发在途返回 `409`，已处理重放返回 `200` 去重结果）与 `X-Signature-256`（`sha256=<hex>`，使用 `secret` 对 `${timestamp}\n${idempotencyKey}\n${rawBody}` 计算 HMAC-SHA256）。

---

## ⚠️ 三条 DSH 契约限制（重要）

这些不是实现选择，是 DSH 的硬约束 —— **改代码前请先读这一节**。

### 1. 会话只有在 cwd == workspace 根时才进分组

DSH 按 workspace 给会话分组，子目录的会话显示为「未分组」。

但 **`attachSession` 会明确拒绝子目录会话**：

```
cannot attach session … : its cwd resolves to …/tasks/task-xxx
```

所以 Worker 会话的 cwd 是 **workspace 根**（和 Router 同组），任务目录通过交接声明。

### 2. 因此"目录隔离"只能分层实现

会话 cwd 相同 ⇒ 相对路径会落到工作区根目录，多个 Worker 会撞。分三层：

1. **fs 工具强制**：Worker 看到的 `write`/`edit`/`read`/`read_image`/… 被重新注册，相对路径自动解析到任务目录（`src/host/tool-path-guard.ts`）。`apply_patch` 的路径在 patch 文本里，守卫无法改写，因此 Worker 预设显式关闭它（`applyPatch: false`）
2. **提示词约束**：明确禁止用 shell 写文件（`prompts/worker.md`）
3. **交接声明**：`## 工作目录（必须遵守）` 放在最前面

> **已知缺口**：shell 类工具（`bash`/`pwsh`）不受路径保护。包装它需要改写命令文本（引号、heredoc、管道），风险高于收益，所以选择用约束而非拦截。要**强制**隔离，唯一办法是把 Worker cwd 改回任务目录——代价是会话不再进分组。

### 3. 审批 UI 在会话输入框里，必须能被接管

`approval/request` 是 **waterfall**：监听器链式执行，**前面的不调用 `next()`，后面就永远收不到**。原生审批 UI 正是如此。

所以本插件用 `{ global: true, prepend: true }` 注册，排到链首：先记录请求、再 `next()` 启动原生路径、同时 `race` 面板的回答。`unavailable`（无人处理）**不算答案**，会继续等面板。

---

## 已知限制

> 有意留到后续迭代的项（含具体位置、原因与验收标准）见 [docs/BACKLOG.md](docs/BACKLOG.md)。

| 限制 | 原因 |
|---|---|
| shell 可绕过路径保护 | 见上方 §2 |
| 多工作区任务目录归属 | 同时打开两个不同目录的工作区时，`tasks/<taskId>/` 按**任务所属 Router** 的工作区根目录创建；更早创建、没有 `routerSessionId` 的历史任务回退到最近活跃的 Router |
| 历史任务不进分组 | 旧会话 cwd 在 `tasks/` 下，无法移动 |
| 徽章不统计旧任务 | 旧任务无 `routerSessionId` 字段 |
| 面板 2s 轮询 | 单一 feed，但未改用 SSE |
| 普通报告通知重试队列在内存 | `ReportRelay` 重试队在内存，重启后未发出的普通 P0 通知不再重发（报告已落库）；专注模式的 `DigestBuffer` 与触发器离线队列/幂等键已持久化 |
| 脚本触发器依赖 `ctx.subprocess` | 宿主未提供 `subprocess` 服务时脚本触发器处于未激活状态（Webhook 不受影响） |
| 执行器预设无法从下拉隐藏 | DSH 不支持隐藏预设或禁用原生输入框；插件在 `agent/pre-step` 拦截直连输入——未停止任务自动纳管并同步 Router，无主执行器/已停止任务/只读终审会话/只读 Evolver 反思会话直接拒绝并通知 Router |

## 故障排查

日志：`~/.dsh/orchestrator-debug.log`（1 MiB 滚动上限；`DSH_HOME` 存在时用它）。设置环境变量 `DSH_ORCHESTRATOR_DEBUG=0` 关闭，或设成一个路径来改位置。

常见日志行：

| 日志 | 含义 |
|---|---|
| `classify: router registered` | 一个 Router 会话已登记（多 Router 时每个都会打一条） |
| `classify: router session disposed; unregistered` | Router 会话离开或被换掉预设 |
| `watchdog: worker silent` | 静默判定，任务被恢复 |
| `watchdog: orphaned running task` | 任务 running 但没有 Worker 会话 |
| `approval: waiting on a human` | 正在等审批（面板会出现按钮） |
| `turn-report: giving up` | turn 结束没有终态报告，催过一次仍无，判 `failed` |
| `relay: delivery failed` / `relay: flushed for the router` | 报告通知重试 / 向某个 Router 补投 |
| `workspace: session attached` | Worker 会话已加入分组 |
| `recovery: relinked worker sessions` | 启动时修复了丢失的会话关联 |

## 数据

| 位置 | 内容 |
|---|---|
| `~/.dsh/storages/dsh_agent_orchestrator.json` | `storageDomain` 持久化数据：任务 `tasks-v1`、Router 选模标记 `applied-router-model-sessions-v1`、专注模式汇总桶 `digest-buffer-v1`、触发器队列/指纹/幂等键 `trigger-*-v1`、RSI 指标/策略/调参 `rsi-outcomes-v1` / `rsi-policies-v1` / `rsi-tuning-v1` |
| `<workspace>/tasks/<taskId>/` | 任务工作目录 |
| `~/.dsh/sessions/…` | 会话记录（DSH 管理） |

恢复误删的任务：

```bash
node scripts/restore-tasks.mjs          # 预览
node scripts/restore-tasks.mjs --write  # 关闭应用后写入
```

## 发布

见 [RELEASING.md](RELEASING.md)：版本规则、打包检查、npm 发布，以及本机访问 GitHub 受限时的应对（SSH over 443 / API 建 tag）。

## 开发

```bash
pnpm typecheck        # tsc --noEmit
node node_modules/vitest/vitest.mjs run   # 测试
node scripts/build.mjs                    # 构建（plain `pnpm build` 在本机 exit 126）
```

**约定**：每个真机发现的契约问题都要补一条回归测试；测试只能用 fake ctx，不碰真实 DSH 服务。

## 许可

MIT © Jon-Gaara — 见 [LICENSE](LICENSE)。

## 链接

- npm：https://www.npmjs.com/package/dsh-agent-orchestrator
- 仓库：https://github.com/Jon-Gaara/dsh-agent-orchestrator
