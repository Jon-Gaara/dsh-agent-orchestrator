# DSH Router/Worker Super Agent 插件 — 设计文档

- 日期：2026-11-13
- 状态：设计已获用户确认，待用户审阅本 spec
- 工作区：`E:\AIWork\Deepseek\SuperAgent`
- 调研证据：[`research/FINDINGS.md`](../../../research/FINDINGS.md)

## 1. 背景与目标

用户要在 DeepSeek Harness（DSH）里开发一个插件，参照 DeepSeek 官方 Super-agent 设计文章与 `deepseek-ai/dsh-superagent-prototype`，实现「一个常驻 Router 处理会话、多个 Worker 干活」的两层架构。

目标：在当前 DSH profile 里，用户打开一个**专用的 Router 会话**，在聊天框里提需求；Router 判断并派工，为每个任务**动态创建**上下文隔离的 Worker 会话；Worker 干完活把结构化报告送回 Router，由 Router 统一回复；一个 Web 面板展示任务、并发槽位与待人工决定的事项。

不做：GitHub/飞书事件驱动、外部账号、独立 DSH profile、Policy 白名单、Watchdog、PR/CI 绑定。

## 2. 依据与约束

### 2.1 一手来源

| 来源 | 结论 |
|---|---|
| [《Super-agent 设计探索：迈向更自主的 Agent 系统》](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg)（DeepSeek Harness 团队 / DeepSeek 产品部，2026-10-31，Yujia Qiao 执笔，微信公众号） | 9 节架构设计文章 + 消融实验，**不是 arXiv 论文、不是产品功能介绍、不是正式产品**。§2 双层架构；§3.2 订阅直通；§7 实验证明「单 Session + Subagent 在中性提示下 5 次 0 次委派」，结论是分工必须结构性而非靠提示词 |
| [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) | 官方 MIT 研究原型，README 明确「Research prototype for reference only, not an official DeepSeek product」，且「为发表做了改写……文中部分设计是未来方向、原型未实现」。无 release、未发 npm |
| 本机 DSH 运行时 inspect（Service / Event / Tool / Slots 目录） | 安装版本 `@deepseek-ai/dsh-base` / `dsh-web-app` = **0.2.2-rc.3**；具备 `agentLoop`、`agents`、`agentTeams`、`subagents`、`agentPresets`、`systemPrompt`、`tools`、`storageDomain`、`webServer` Service，`session/created`、`session/event`、`agent/inbox/inserted`、`agent/pre-step` 等 Event，`main` keyed 主面板与 `sidebar` 导航 Slot |

### 2.2 从文章与原型继承的设计规则

1. **Router 常驻、只交互与分派、不执行具体任务**。文章 §2.1 原句「甚至可以不配备 Bash 工具」，且「常驻」全文 8 次全部修饰 Router。
2. **Worker 上下文隔离、完整工具、专注单一任务、不直接与人类交互**，只向 Router 汇报（文章 §2.2）。
3. **按 Thread 初始事件动态创建 Worker Session**，后续事件由程序直通（文章 §3.2 原句：「全局 Router 层仅负责新任务的冷启动与跨任务协调，而已确定归属关系的后续事件由程序直接发往对应的 Worker 会话，无需经由 Router 层转发」；「在 Router 层根据某个 Thread 的初始事件创建 Worker Session 后，该 Worker 会直接订阅对应的 Thread」）。
4. **「固定角色 / 角色池 / 预定义 / 复用 / 常驻 Worker」全文 0 次**；Sharding 明确针对 Router 层而非 Worker。社区实现的「10 个 Worker + 13 个 Skill」不是官方设计。
5. **Worker 内部可再建 Subagent 或本身是 Agent Team，对 Router 透明**（文章 §2.2），架构上不把 Worker 写死成单个 Session。
6. **不把请求扩写成实施计划**：原型 `prompts/dispatch.md` 硬约束「Do not expand a request's scope, add implementation plans……」，worker 从原始 source 自己推导需求。
7. **报告自己到达，Router 不轮询不 sleep**：原型 `prompts/orchestrator.md`「Worker reports……arrive by themselves as messages: never wait for them with sleep, polling or job waits」。
8. **少打扰**：原型 `docs/000-philosophy.md`「只在人必须行动或结果可用时才发言」，面板「只显示需要人的东西」。
9. **5 秒转后台**：原型两个 preset 都把 shell 命令与 job 等待设 5 秒，避免长命令阻塞下一条入站消息。

### 2.3 严谨边界

文章**未**写「每任务必新建 Worker」「用完即销毁/不可复用」「固定 N 个并发」「Worker 不常驻」，反而明确留白（§2「每一层在实现上都不必局限于单个 Session」、§8.1「具体的层内结构并无定论……仍有待在更多场景中检验」）。因此本设计把 Worker 的复用策略、常驻性、数量上限明确列为**实现层决定**，不冒充文章设定。原型里的 `dsh-superagent-worker` / `dsh-superagent-router` 是每 Ticket 一个会话的**配置模板**，不是多种固定角色；`maxWorkers` / `WorkerSlots` 是原型实现层的并发上限。

## 3. 术语

| 术语 | 定义 |
|---|---|
| Router 会话 | 用户直接对话的专用 DSH 会话，运行 `dsh-agent-orchestrator-router` preset；常驻，只做交互与分派 |
| Worker 会话 | 为一个 Task 动态创建的 DSH 会话，运行 `dsh-agent-orchestrator-worker` preset；上下文隔离，专注单一任务，不直接对用户说话 |
| Task | 一个被接受的工作单元，状态独立于任何 Session 存活 |
| Assignment | Task 与一个 Worker 会话/执行实例的绑定；第一版恒为 1:1，结构上允许一个 Task 先后有多个 Assignment |
| Thread | 一串相关消息的标识；第一版等于 Task 的追问链，`threadId = taskId` |
| Fast Path | 带显式任务引用的消息由程序直接投递到 Worker 会话 inbox，不经模型判断 |
| Slow Path | 无引用的消息由 Router 用 `router_route` 判断 accept / attach / stop / ignore |
| Report | Worker 的结构化状态汇报（progress / waiting / ready / blocked / failed） |
| Slot | 并发 Worker 槽位，上限 `maxWorkers` |

## 4. 范围

### 4.1 做

- 一个普通 DSH bundle（名 `dsh-agent-orchestrator`），装在当前 profile，不新建 profile、不依赖外部账号。
- Host 插件：TaskStore、WorkerManager、ReportRelay、Router 工具、Worker 工具。
- 两个 agent preset：`dsh-agent-orchestrator-router`、`dsh-agent-orchestrator-worker`。
- 两级追问路由：显式引用优先（Fast Path）+ Router 兜底（Slow Path）。
- `maxWorkers` 并发上限与排队。
- Web 面板：侧栏入口 + keyed 主面板，展示任务、槽位、待人工决定、失败/阻塞、打开 Worker 会话、选中追问目标。
- 任务状态持久化与插件重载后的恢复。
- vitest 单元测试。

### 4.2 不做（YAGNI，第一版）

GitHub/飞书 Source、Policy/Mandate/allow-list、独立 profile、tmux/prepare 命令、PR/CI 绑定与自动合并、Watchdog、Router Sharding、Worker 内 Subagent/Agent Team（架构留口）、多轮 Eval 重放、面板设置向导、实时日志流。

### 4.3 已确认的决定

| 项 | 决定 |
|---|---|
| 实现路径 | **B**：Host 插件 + 工具 + Client 面板（非纯提示词/Skill 层，非移植原型全量领域模型） |
| Worker 创建 | **每个任务动态创建一个会话**；固定角色池被排除 |
| 「角色」 | 降级为**配置而非实体**：`任务类型 → 提示词片段 / 工具白名单 / 模型档位` 映射，派工时给动态 Worker 套一份 |
| 并发 | `maxWorkers` 默认 **3**；人为消息或状态查询可借一个额外槽位 |
| Router 触发 | **方案 1**：专用 DSH 会话，用户在其中发消息；不拦截其他会话、不用 Slash 命令 |
| 追问路由 | **显式引用优先 + Router 兜底** |
| Web 面板 | **需要** |
| bundle 名 | `dsh-agent-orchestrator` |

## 5. 架构

### 5.1 分层

```
┌─ Client (Web) ──────────────────────────────────────────┐
│  sidebar 入口 "Super Agent"  →  main[key=super-agent] 面板 │
│  通过 @Remote 取 Host 的面板快照，不直接持有状态            │
└───────────────────────┬─────────────────────────────────┘
                        │ Remote（只读快照 + 少量动作）
┌─ Host (Cordis 插件 dsh-agent-orchestrator) ────────────────────┐
│  TaskStore     任务表 / 订阅映射 / 报告（storageDomain 持久化）│
│  WorkerManager 槽位、会话创建、assignment 投递、停止         │
│  ReportRelay   Worker report → TaskStore → Router inbox     │
│  RouterTools   router_route / router_read / router_reply    │
│  WorkerTools   worker_ack / worker_report / worker_handback │
└───────┬──────────────────────────────┬───────────────────┘
        │ 工具调用                       │ 工具调用
┌───────▼──────────────┐      ┌────────▼──────────────────┐
│ Router 会话            │      │ Worker 会话（每 Task 一个） │
│ preset ...-router      │◄─────│ preset ...-worker          │
│ 常驻；只交互/分派      │ inbox│ 隔离；完整工具；不对外说话 │
└───────────────────────┘      └───────────────────────────┘
```

**为什么不用现成的 `agentTeams` / `subagents` 服务**：运行时确实提供 `agentTeams`（任务板）与 `subagents`（子会话与消息），但它们绑定在「发起方 Agent 的树」上，子会话随父会话生命周期管理，且没有本设计需要的 TaskStore 持久化、Fast Path 直通、面板 Remote 快照与跨重载恢复。因此采用自建的轻量状态机 + 直接创建顶级会话；`subagents` 仅作为 Worker 内部再委派的可选实现留口（§2.2），第一版不接。

### 5.2 Bundle 注册（`cordis.patch.yml`，参照原型结构）

- 一行 Host 插件 `dsh-agent-orchestrator`，`name` 指向本包主入口。
- 一行 Client 半（面板），通过 `dsh.client` 注入依赖的 UI 包。
- 两行 `@deepseek-ai/dsh-agent-preset` 定义 `dsh-agent-orchestrator-router` 与 `dsh-agent-orchestrator-worker`。
- `package.json`：`dsh.bundle.patch`、`dsh.client`、`engines.dsh` 与本机版本对齐；`type: module`；`private: true`；构建 `tsdown`，测试 `vitest`。

### 5.3 为什么 Router 与 Worker 是不同 preset 而不只是不同提示词

文章 §7 的核心结论是「分工必须是结构性的，不能靠提示词激励」（单 Session + Subagent 在中性提示下 5 次 0 次委派）。因此 Router 的「不干活」由**工具集裁剪**保证：Router preset 不含 Bash、文件写入、web、todo、present、plan mode、schedule、goal、workflow、subagent、plugin manager，也不含提问与改 profile 的工具；只保留读、任务工具、skill，以及 5 秒转后台的 shell/job。Worker preset 则保留文件、搜索、shell、job、web、skill、todo、subagent，砍掉提问、present、改 profile、调度、跨会话发消息。两者用不同模型档位（Router 可用轻量模型，Worker 用能力更强的模型）。

## 6. 组件

### 6.1 Host 插件入口

Cordis 插件形如原型的 `src/index.ts`：`export const name`、`export const inject`、`export async function apply(ctx, config)`、`export { Config }`，用 `ctx.effect` 注册 dispose。`inject` 至少包含：`agents`、`tools`、`systemPrompt`、`sessionPersistence`、`storageDomain`、`webServer`、`llm`。所有注册都在 `ctx.effect`/`ctx.inject` 作用域内，插件卸载时自动回收。

`Config`（schemastery）字段：`maxWorkers`（默认 3，范围 1–16）、`routerPreset`、`workerPreset`、`roleMap`（任务类型 → 提示词片段/工具白名单/模型档位）、`assessmentTimeoutMs`、`retry`。

### 6.2 TaskStore

持有 Task、Assignment、Input、Report 四类事实，通过 `storageDomain.open(spec)` 持久化。Task 引用原始请求文本与来源引用，不存自由文本的「计划」。写操作提交后发 `domain/changed` 类事件供面板刷新；面板读取走 Host `@Remote` 快照，Client 不直连存储。

### 6.3 WorkerManager

- `maxWorkers` 槽位计数；槽位满时 accept 的 Task 进入 `pending` 队列，有空位时按创建顺序启动；人为消息或状态查询允许借一个额外槽位。
- 建立 Worker 会话时指定 `dsh-agent-orchestrator-worker` preset，按 `roleMap[task.type]` 套角色配置，投递**原话 + 来源引用 + 任务元信息**，绝不投递实施计划、验收清单或扩写后的需求。
- 会话与目录的绑定：**每个 Task 一个独立子目录**（在当前工作区下按 `taskId` 命名），Worker 会话的工作目录指向它，避免并发写互相覆盖；不做原型的「每 Ticket 一个 git checkout + prepare 命令」。Worker 不切换 Router 会话的工作目录；确需跨任务共享的只读输入由 Host 以 Input 明确投递。
- stop：取消 Worker 当前 turn，Task 转 `stopped`，后续工具调用一律拒绝。

### 6.4 ReportRelay

Worker 调 `worker_report` → 写 TaskStore（最新 Report 覆盖）→ 向 **Router 会话的 inbox** 注入一条结构化 user message。同一份报告只唤醒 Router 一次；重复的 CI/通知类消息不产生第二次终端通知。Router 不调用 `job_output` 等待、不 sleep、不轮询（继承原型约束）。报告在 Router 正在跑的 turn 期间到达时，由 inbox 在下一步一并交付。

### 6.5 两级追问路由

- **Fast Path**：用户消息含 `@<taskId>`，或面板里选中了某个 Task 作为追问目标 → Host 直接把消息作为 Input 投递到该 Task 的 Worker 会话 inbox，记 `disposition: fan-out`，**不调用 `router_route`**。这与论文 §3.2 的「已订阅直通」一致；第一版用 `threadId = taskId` 的映射替代原型的多对多 Subscription 表。
- **Slow Path**：无引用 → Router 用 `router_route` 给出 accept / attach / stop / ignore。attach 仅当消息明确指向某 Task（引用任务号、其结果或刚做的改动，且恰好一个 Task 匹配）；「相似主题的消息是新请求，不是 attach」（原型 `dispatch.md`）。
- **叫停优先**：任何来源的显式 stop（含 `@taskId 停`）优先于一切，直接停 Worker 并结束 Task；Worker 报的 `blocked` **不构成** stop 理由。
- **Handback**：Worker 认为消息超出本 Task 范围时调 `worker_handback` 附理由，该消息回到 Slow Path 由 Router 重新分派，不得再挂回原 Task。

### 6.6 Client 面板

侧栏 `Super Agent` 入口 → `main` keyed 面板（key 用 `super-agent`，inspect 确认 `main` 目前仅 `conversation` 被占用）。数据经 Host `@Remote` 快照获取。第一版视图：

- 顶部：槽位占用 `running / maxWorkers`、排队数、待人工决定数（按下面规则派生）。
- 任务列表：id、类型、状态、耗时、Worker 会话链接、最新报告摘要（截断保留引用指针）。
- **待人工决定**定义为：Task 处于 `waiting` 状态，或 `latestReport.kind = waiting` 且带结构化 `attention` 字段；以及 `blocked` / `failed` 项。这些置顶。`attention` 是 Report 的字段，不是独立的 Task 状态；面板按上述规则派生，不另存一份。Worker 的 `worker_report` 同时设置 `kind: waiting` 与 `attention`，Router 通过 `router_reply(purpose: attention, humanAction)` 把问题呈给用户，两者是同一份结构化问题的两个流向，不重复存储。
- 操作：打开 Worker 会话、选中为追问目标、停止任务、查看原始请求。
- 不做：实时日志流、设置向导、图表、多语言切换之外的本地化深度（提供 zh/en 两份 locale）。

## 7. 数据模型

### 7.1 Task

| 字段 | 说明 |
|---|---|
| `id` | TaskId，形如 `task-<短 id>` |
| `threadId` | 第一版等于 `id` |
| `type` | 任务类型（来自 `roleMap` 的键，缺省 `general`） |
| `source` | 原始请求文本 + Router 会话中的消息引用；不可变 |
| `routingNote` | 可选，≤30 词，仅用于路由背景或显式人工约束，不含实施指令 |
| `state` | `pending \| running \| waiting \| ready \| blocked \| failed \| stopped` |
| `assignments` | Assignment 引用列表（第一版 1 个） |
| `inputs` | 投递到 Worker 的 Input id 列表 |
| `latestReport` | 最新 Report |
| `createdAt` / `updatedAt` / `ended` | 时间；`ended` 记录何时、由谁、为何、结果 |
| `stoppedByHuman` | 布尔；为 true 时任何后续消息都不恢复任务 |

### 7.2 Assignment

`id`、`taskId`、`workerSessionId`、`state: pending | running | ended`、`startedAt`、`endedAt`。与 Task 分离，使「Worker 会话重建 / 断点续跑」在结构上成为可能（第一版不实现，但不把 Worker 写死成只能一个 Session）。

### 7.3 Input

`id`、`taskId`、`kind: trigger | fan-out | resume | note`、`content`、`deliveredAt`、`readAt`。`readAt` 以 Worker 的一次 Report 或 turn 结束为准，避免把已投递但未消费的消息重复投递。

### 7.4 Report

`kind: progress | waiting | ready | blocked | failed`、`summary`（≤600 字符）、`attention`（待人工决定的结构化问题，可选）、`producedAt`。分类依赖结构化字段，不从自由文本推断「等待人」（原型明确拒绝这种做法）。

## 8. 数据流

1. 用户在 Router 会话发消息。
2. **Fast Path**：含任务引用 → Host 直接把该消息作为 Input 投递到目标 Worker 会话 inbox，记 `disposition: fan-out`；**该消息不再进入 Router 的模型推理（不产生一次 `router_route` 调用），Router 会话本轮只记一条简短的内部回执，不调用任何工具、不回复用户**。Router 不会因此「自己处理」这条消息；后续仍由该 Worker 的 Report 唤醒 Router（第 6 步）。若目标 Task 已结束且是被人工停止的，则不投递，向用户说明该任务已停止并转为 Slow Path 由 Router 判断是否新开任务。
3. **Slow Path**：无引用 → Router 调 `router_route`：
   - `accept`：TaskStore 原子创建 Task + Assignment + 确认消息；WorkerManager 申请槽位、建 Worker 会话、投递 assignment。接受对同一来源消息幂等。
   - `attach`：把消息作为 Input 投递到既有 Task 的 Worker；已结束且非人工停止的 Task 恢复为 `running`。
   - `stop`：停 Worker，Task `stopped`。
   - `ignore`：只记 disposition 与理由，不建 Task。
4. Worker 执行；期间可 `worker_report(kind=progress)`，进度保持内部、不打扰用户。
5. Worker 结束前必须给出一次终态 Report（ready/blocked/failed）或 `waiting` + 结构化 `attention`。
6. ReportRelay 写 TaskStore 并向 Router inbox 注入消息。
7. Router 决定：有结果或需要人决定时回复用户；普通进度保持内部；**不重复已通知过的里程碑**。
8. 面板通过 Remote 快照刷新，不参与控制路径。

## 9. 工具契约

### 9.1 Router 侧（`RouterTools`）

| 工具 | 入参 | 出参 |
|---|---|---|
| `router_route` | 1–20 条决策 `{sourceRef, kind: accept\|attach\|stop\|ignore, title?, type?, targetTaskId?, routingNote?, reason?}` | `{results:[{sourceRef, kind, decision?, ticket?, reason}], ...}`；单条非法或拒绝返回 `refused` 不中断整批 |
| `router_read` | `{resource, id?, range?}` | 任务/报告/原始请求的只读视图；Worker 侧复用同一工具但只能读自己 Task 可见的资源 |
| `router_reply` | `{taskId, purpose: acknowledgement\|answer\|result\|attention, text, humanAction?}` | 在 **Router 会话内**生成一条面向用户的回复（本场景没有 GitHub/飞书等外部 Channel）；`humanAction` 为待人工决定的结构化问题 |

### 9.2 Worker 侧（`WorkerTools`）

| 工具 | 入参 | 出参 |
|---|---|---|
| `worker_ack` | `{taskId}` | 确认收到 assignment |
| `worker_report` | `{taskId, kind, summary, attention?}` | 写 Report 并唤醒 Router；Task 结束后调用被拒 |
| `worker_handback` | `{taskId, inputId, reason}` | 把输入交回 Slow Path；同一输入只能交回一次 |

所有工具参数用 zod/schemastery 校验；越权访问（Worker 读别的 Task）返回结构化拒绝，不抛异常。

### 9.3 系统提示词注入

用 `systemPrompt.section` 为两个 preset 注入角色提示词：Router 侧强调「只评估与路由、不扩写需求、不调查技术细节、报告自己到达不要等待」；Worker 侧强调「从原始请求自行推导需求、结构化汇报、不直接与用户对话、超出范围交回」。提示词片段按 `roleMap[type]` 追加。

## 10. Preset 配置

两个 preset 用 `cordis.patch.yml` 中的 `@deepseek-ai/dsh-agent-preset` 行定义，结构对齐原型：

- **router**：`agent-instructions`、`time-context`、`shell`（5s 转后台，Windows 用 `pwsh-sandbox`）、`tool-fs`（`write: false, edit: false`）、`tool-jobs`（5s）、`skill-filesystem`、`tool-skill`、compaction（`tool-result-pruner` 8K/4K/1K）、本插件的 RouterTools。**不含** persona、subagent、web、file-search、todo、提问、present、plan、plugin manager、schedule、goal、workflow。
- **worker**：`persona`、`agent-instructions`、`time-context`、`shell`（5s）、`tool-fs`、`tool-fs-search`、`tool-jobs`（5s）、`skill-filesystem`、`tool-skill`、compaction、delegation（`tool-subagent-control` + `tool-subagent`，`agentPreset: standard`）、`tool-todo`（`allowParallelInProgress: true`）、`tool-web`（`fetch: false`）、本插件的 WorkerTools。**不含**提问、present、改 profile、调度、跨会话发消息。

原型已验证这套裁剪可用；`order` 设为 90/91 避免出现在普通 preset 选择器的显眼位置，名称与描述写明「专用，不供手动选择」。

## 11. 错误处理与恢复

| 情况 | 处理 |
|---|---|
| 槽位满 | accept 的 Task 进 `pending` 队列，按创建顺序启动；人为消息/状态查询允许 +1 槽位 |
| 建 Worker 会话失败 | 模型/网络类瞬时失败按 5s 起、翻倍至 300s、最多 3 次重试；其他失败直接 Task `failed` 并在面板可见 |
| turn 结束无终态 Report | 向该 Worker 请求一次状态；仍无则 Task `failed` |
| 插件重载 / 进程重启 | 从 `storageDomain` 恢复 Task 与订阅映射；运行中但无法确认存活的 Worker 标 `blocked`，在面板等人处理（第一版不做原型的完整断点续跑） |
| Task 结束后工具调用 | 一律拒绝 |
| Router 会话被归档 | TaskStore 状态独立于 Session，不受影响；面板仍可读 |
| 面板 Remote 失败 | 只读降级，控制路径不受影响 |
| 重复通知 | 同一里程碑只对外通知一次；CI/通知类重复到达不产生第二次终端通知 |

## 12. Config

| 键 | 默认 | 说明 |
|---|---|---|
| `maxWorkers` | 3 | 并发 Worker 上限，范围 1–16 |
| `routerPreset` | `dsh-agent-orchestrator-router` | Router 会话 preset |
| `workerPreset` | `dsh-agent-orchestrator-worker` | Worker 会话 preset |
| `roleMap` | `{ general: {...} }` | 任务类型 → 提示词片段 / 工具白名单 / 模型档位；只作为属性，不创建常驻实例 |
| `assessmentTimeoutMs` | 与原型一致的保守值 | 未决候选的过期时间 |
| `retry` | `{ baseMs: 5000, maxMs: 300000, attempts: 3 }` | 建会话重试 |

不引入 `stateDir` 之类必须手工配置的设置：存储位置由 `storageDomain` 自行管理，插件缺配置也能启动（与原型「缺 stateDir 拒绝启动」不同）。

## 13. 测试策略

`vitest`，与原型 `pnpm check = typecheck + test + build` 一致。

| 测试 | 断言 |
|---|---|
| 状态机 | Task/Assignment 合法转移；`stoppedByHuman` 拒绝恢复；Task 结束后工具调用被拒 |
| 幂等 | 同一来源消息重复 `accept` 只建一个 Task；`worker_handback` 同一输入只一次 |
| 槽位 | 上限内并发、满时排队顺序、人为消息 +1 槽位、唤醒优先于新启动 |
| 订阅直通 | 带 `@taskId` 的消息直达目标 Worker inbox，**不产生 `router_route` 调用**；未带引用的消息走 Slow Path |
| 报告 | 一份终态 Report 只向 Router inbox 注入一次；重复通知不产生第二次终端消息；Router 不调用 `job_output` 等待 |
| handback | 交回后消息进入 Slow Path 且不再挂回原 Task |
| 重启恢复 | 持久化后重建插件，Task/订阅映射可恢复，无法确认存活的 Worker 标 `blocked` |
| 面板快照 | Remote 快照形状、截断字段保留引用指针、待人工决定置顶 |
| bundle-patch | 两个 preset 的工具集与裁剪符合第 10 节；`engines.dsh` 与本机版本兼容 |
| 越权 | Worker 读别的 Task 返回结构化拒绝 |

## 14. 实现前验证清单

以下为**实现期必须先核实的 API 事实**，不是设计未决项；用 `cordis_inspect_query` 与 `dsh-doc` 参考文档（`plugin-development.md`、`host-plugin.md`、`ui-plugin.md`、`practices.md`、`compositions.md`、`configuration.md`、`tool-design.md`）确认：

1. `sessionController` / `agentLoop.create` / `agents.create` 精确签名：如何创建一个指定 preset 的顶级 Worker 会话，以及如何向任意会话的 **inbox 注入 user message**（原型用「DeepSeek Harness inbox」实现报告回流，`docs/007-architecture.md:42` 已验证该机制存在）。这是最高风险点，先做一次 spike 验证再写 WorkerManager。
2. `storageDomain.open(spec)` 的 DomainSpec 形状与事务提交语义。
3. `@Remote` 方法暴露给 Client 的声明方式，以及 Client 半如何调用 Host Remote 取面板快照。
4. Client 面板注册：`main` keyed Slot 的 key 与 `sidebar` 导航位的注册契约、`dsh.client.inject` 依赖列表、client half 的 export 形状。
5. `agentPresets.register` 与 `cordis.patch.yml` 定义 preset 的取舍（本设计选 patch 定义，与原型一致）。
6. `systemPrompt.section` 与 `tools.register` 的作用域：确保 Router 工具只对 Router preset 可见、Worker 工具只对 Worker preset 可见（用 scope 或 tool restriction）。
7. `engines.dsh` 与本机 `0.2.2-rc.3` 的匹配；如不满足，`plugin_manager` 会阻止安装与激活，需如实告知用户而不要擅自加版本豁免。
8. `dsh-doc` 参考文档位于 `app.asar` 内，本机原生文件工具读不到（PATH_RESTRICTED）；按 `references/locate-docs.md` 指明的运行时读取，或复制进工作区后读。

## 15. 交付与安装

- 源码在 `E:\AIWork\Deepseek\SuperAgent`，`pnpm check` 通过（typecheck + test + build）后，用 `plugin_manager install_bundle` 从本地路径或注册表安装到当前 profile 并启用。
- Client 面板改动：若 `pnpm run dev:web` 正在从同一 checkout 运行，client 插件可 HMR 免刷新；否则需重建 Web artifacts 并**刷新现有 GUI**（`http://127.0.0.1:54842`）验证。不启动替代服务器。
- 安装后用一条真实请求走通：在 Router 会话提一个任务 → 面板出现 Task → Worker 会话可打开 → 报告回流 → Router 回复 → 带 `@taskId` 的追问直达 Worker。
- 本工作区**不是 git 仓库**，设计文档无法按 brainstorming 流程 commit；如需版本化，先由用户决定是否 `git init`。

## 16. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 向非 subagent 的独立会话注入消息 API 不确定 | 列为实现前验证清单第 1 项，spike 先行；若不通，退路是把 Worker 建成 subagent 以使用 `subagents.sendMessage`，并在 spec 变更记录中说明 |
| 多 Worker 并发打爆模型额度 | `maxWorkers` 默认 3 + 排队 + 人为消息例外 |
| Router 被诱导自己干活 | 工具集结构性裁剪 + 系统提示词 + 「不扩写需求」硬约束 |
| 原型声明「非生产可用、部分设计未实现」 | 只借鉴设计与领域概念，**不引入原型代码作为运行时依赖**，不把原型实现细节反推为文章设定 |
| 微信原文静态抓取需过验证码 | 已由只读调研用 Node fetch + Edge CDP 取得全文，结论记录在 `research/FINDINGS.md`，实现期无需再抓 |
| Hindsight 记忆后端 401（未配 API key） | 不影响本设计；不依赖历史记忆做决策 |
| 面板 Slot key 冲突 | 运行时 inspect 已确认 `main` 仅 `conversation` 被占用，使用 `super-agent` 不冲突 |
