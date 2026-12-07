# 对齐矩阵（详细版）

来源：`E:\AIWork\Deepseek\SuperAgent\research\`（官方文章要点 + 官方原型源码/文档摘录）
对照：`E:\AIWork\Deepseek\SuperAgent\src\`、`prompts/`、`cordis.patch.yml`、`docs/`

| 设计点 | 文章 / 官方原型 | 本实现 | 结论 |
|---|---|---|---|
| Router 常驻 + Worker 按需创建 | `FINDINGS.md:75`（§2.2「底层可以为每个话题分别分派 Worker」）；`docs__003-execution.md:25` | 首个 router-preset Agent 即 Router（`src/index.ts:643-652`）；每 Task 动态建顶级会话、绝不复用（`src/host/worker-manager.ts:219-243,310-330`） | 完整对齐 |
| 上下文隔离 | `FINDINGS.md:77`；`docs__001-domain.md:35` | 每 Task 一个会话 + 独立目录 `<workspace>/tasks/<id>`（`worker-manager.ts:534-546`）；相对路径强制落到任务目录（`src/host/tool-path-guard.ts:45-59`） | 完整对齐（强于原型：目录由工具包装强制，非仅提示） |
| Worker 不与人类交互 | `FINDINGS.md:77`；`docs__003-execution.md:27-29` | Worker preset 无 ask-user/present/schedule/跨会话消息（`cordis.patch.yml:86-183`）；`prompts/worker.md:8` | 完整对齐 |
| Router 统一回复 | `docs__007-architecture.md:60`（Replies）、`:77` | `router_reply` 只注入 Router 自己的会话，无外部 Channel（`src/host/router-tools.ts:276-318`） | 部分对齐（Channel 折叠进 Router 会话，v1 合理） |
| **Fast Path 订阅直通** | `FINDINGS.md:79`（§3.2）；`docs__001-domain.md:37`（Subscription 多对多、人的消息不经 Eval） | 仅「显式 `@task-id` 或面板选中」才直通（`src/core/routing.ts:5-8,21-38`；`src/host/router-tools.ts:341-382`）；`threadId = taskId`（`src/core/store.ts:143`），**无订阅表** | **部分对齐**（寻址靠人显式标注） |
| Slow Path 语义评估 | `docs__007-architecture.md:57,209-215`；`prompts__dispatch.md:6-14` | Router 模型产出 accept/attach/stop/ignore（`routing.ts:71-148`；`router-tools.ts:81-98`）；`router_read` 供查任务（`:245-274`） | 完整对齐（无 `unavailable` 决策、无 Eval 重放） |
| **两级过滤（程序 gate + 语义层）** | `FINDINGS.md:78`（§3）；`docs__001-domain.md:33` | 只有语义层；`routing.ts` 全文无确定性准入判断 | **缺失** |
| **Trigger 批处理 + deadline** | `docs__001-domain.md:43`（Thread 串行 Eval、期间到达的 Trigger 并入下一批）；`docs__007-architecture.md:93`（`evaluateDue` 一次一批 + deadline） | 无 Eval 实体、无 deadline；只靠 DSH inbox 自然积压 + `router_route` 允许 1..20 条（`router-tools.ts:122,193`）。`assessmentTimeoutMs` 只写在 `README.md:90` / `docs/DETAIL.md:53`，`src/config.ts:73-107` **无此键** | **部分对齐**（隐式批处理；配置项是死文档） |
| Mandate / 授权边界 | `docs__001-domain.md:34`；`docs__007-architecture.md:127-133`；`src__core__tickets.ts:37-56` | 全仓 `grep mandate|Mandate|授权` = 0 命中；Task 无授权字段（`src/types.ts:19-34`） | 缺失（spec 明确排除：`docs/superpowers/specs/2026-11-13-router-worker-design.md:14,71`） |
| 结构性工具裁剪 | `FINDINGS.md:19-20,81`（§7「分工必须结构性」）；`docs__003-execution.md:27-29` | Router preset `tool-fs write:false/edit:false`、无 subagent（`cordis.patch.yml:51-55,13-81`）；运行时 `tools.restrict({deny})` 打在 agent 自己的 ctx（`src/index.ts:667-718`）；worker 工具按 task type allow-list 二次收窄（`:610-617,679-684`） | 完整对齐（**超出原型**；但 README:109-111 仍称 toolAllowList 未强制，已过时） |
| **Watchdog 外部 Control Loop** | `FINDINGS.md:80`（§6：主系统外部独立 Watchdog Session、定时消息驱动、模型判断进展与偏离） | 机械定时器：60s 巡检、`session/event` 心跳、15min 静默即 cancel + 记 blocked + 释槽（`src/host/watchdog.ts:140-240`；`src/index.ts:763-790`） | **偏离**（无独立 Session、无模型判断、只判"沉默"不判"方向偏离"）；且因双实例 bug，实际走的是 5 分钟 `noResponseMs` 分支（见 REVIEW.md P0-1）。README:116-117 称"未实现"，也已过时 |
| Worker 内部可再开 Subagent / Agent Team | `FINDINGS.md:77`（§2.2）；`docs__003-execution.md:47` | Worker preset 含 `delegation` 组 + `tool-subagent`（`cordis.patch.yml:160-175`），无 agentTeams / team_task | 部分对齐（Subagent 有，Agent Team 无） |
| 记忆 / 全局序点 | `FINDINGS.md:76`（§2.1 Sequence Point / 记忆） | Router 会话本身即序点；跨会话记忆只有 TaskStore 快照（`src/core/store-domain.ts:13`；`src/core/store.ts:90-95`）与面板（`src/host/remote.ts:107-139`） | 部分对齐（无独立记忆层） |
| 少打扰原则 | `docs__000-philosophy.md:5-15`；`prompts__orchestrator.md:12` | `prompts/router.md:12`「只在有结果或需要人决定时回复用户」；面板先显示 needsHuman（`remote.ts:63-67,136`） | 部分对齐（**但 `progress` 报告也会注入 Router inbox 唤醒模型**，`report-relay.ts:147-173`，与原型「普通进度留在 Ticket 上」相反，`docs__007-architecture.md:42`） |
| Ticket 状态机 | `docs__001-domain.md:35,112`；`src__core__stage.ts:9-21`；`docs__003-execution.md:9-17` | 7 态 + 显式 `ALLOWED` 表（`src/core/store.ts:30-38`）、report 决定状态（`:49-54,211-225`）、唯一终态 stopped、ready/failed 可复活（`routing.ts:115-129`） | 完整对齐（缺 `dropped` 报告类型，`src/types.ts:7`） |
| Report 结构化 | `docs__001-domain.md:60`（拒绝从自由文本推断"等人"）；`docs__007-architecture.md:88` | `worker_report` 枚举 5 类 + `waiting` 必须带 `attention.question`（`src/host/worker-tools.ts:97-137`）；先落库再注入一条结构化消息（`report-relay.ts:147-173`） | 完整对齐 |
| Source（GitHub/飞书）与 Channel 抽象 | `docs__001-domain.md:27-31`；`docs__007-architecture.md:183-195` | 无 Source/Channel；`SourceRef` 只是 `{text, ref}`（`src/types.ts:10`） | 有意简化（v1 明确不做） |
| Policy / 准入控制 | `docs__007-architecture.md:136-147`；`prompts__admission.md:1-3,36-39`；`community__vicfei_dsh-super-agent.md:24-38`（社区公认最被忽略的一块） | 无 Policy、无 allow-list、无 explicit/inferred 强度、无 observe/auto | 缺失 |
| Handback | `docs__007-architecture.md:91`；`prompts__dispatch.md:2` | `worker_handback` 一次性交回 + `handback-origin` 硬拒再挂回原任务（`routing.ts:192-222`；`router-tools.ts:212-226`；`index.ts:353-383`） | 完整对齐 |
| 并发槽位 + 人类额外槽 | `docs__003-execution.md:57-61`；`docs__007-architecture.md:203` | `WorkerSlots` 人类消息可越 maxWorkers 1 槽、wake 优先于 launch（`src/core/slots.ts:22-82`） | 完整对齐（但 release 归属错配，见 REVIEW.md P1-3） |

## 偏离评价

**合理简化**（不会让论文要解决的问题重新出现）：
Source/Channel/Policy/Mandate/GitHub 账号/独立 profile 的裁剪是自洽的——本实现唯一"来源"是用户在 Router 会话里打字，
不存在"谁有权发起工作"的问题（`specs/2026-11-13-router-worker-design.md:14,71` 与 `FINDINGS.md:64` 一致）。
单终态 `stopped` + ready/failed 可复活的简化也比原型 Ticket/Assignment 双层状态更不容易死锁。

**可能让论文问题重新出现**：

1. **订阅直通退化为人工寻址**（最重）。`FINDINGS.md:81` 的消融数据：去掉订阅直通后耗时基本不变，但
   **Router 决策量 +30%、读缓存 token +37%（2323 万 → 3177 万）**。本实现要求人写 `@task-xxxx` 或先在面板点选，
   否则每条后续消息都进 Slow Path 由 Router 重新判断（`routing.ts:26-27`）。这正是那 +30%/+37% 的来源，
   且用户负担被转移成"记住任务号"。
2. **无批处理窗口/无 deadline**：Router 逐条推理，积压只靠 DSH inbox 排队；`assessmentTimeoutMs` 文档有、代码无。
   `FINDINGS.md:76` 明确「上一轮推理期间到达的 Trigger 积压、下一轮批处理」是 Router 层的设计要点。
3. **Watchdog 不是外部控制回路**：机械静默检测能救"卡死"，救不了 §6 关心的"有进展但方向偏了"
   （`FINDINGS.md:80`）。社区 fork 正是把 Watchdog 当作补齐项
   （`community__Check-mj_dsh-superagent-windows.md:7,30-32`）。
4. **`progress` 报告唤醒 Router**：原型把普通进度留在 Ticket 上（`docs__007-architecture.md:42`），
   本实现每条 progress 都注入 Router inbox（`report-relay.ts:147-173`），直接推高 Router 决策量，与 §7 结论相悖。
5. **无准入层 = 无注入防御**：Worker 读到的仓库文本、网页内容都能影响 Router 决策；vicfei 的核心论点正是
   "文本不能改权限"（`community__vicfei_dsh-super-agent.md:36`）。当前部署下风险有限，
   但一旦接入外部 Source 就会成为结构性缺口。**本次审核实测已发现一条具体的注入通道**：
   Worker 的 summary 里出现 `@task-xxxx` 会把报告投递给另一个任务（见 REVIEW.md P0-3 场景 I）。

## 最值得补的 6 项（按价值/成本排序）

1. **Thread 自动订阅直通**（高价值 / 中成本）：在 `src/core/routing.ts:21-38` 增加"最近活跃 Task 粘性路由"——
   若消息无 `@` 引用且存在 `running`/`waiting` 状态的 Task（尤其刚汇报过的那一个），直接 `fan-out`，
   靠已有的 `worker_handback` 兜底误投。`threadId` 已在 `store.ts:143` 备好。这条直接回收 §7 的 +30%/+37%。
2. **Router 侧批处理 + 评估超时**（高 / 低）：在 `src/index.ts:473-515` 的 inbox 监听里加一个去抖窗口
   （2–5s）把消息合成一批再交给 Router，并在 `src/config.ts:73-107` 真正实现 `assessmentTimeoutMs`
   （超时的批次降级为 `ignore` + 通知）。
3. **Watchdog 升级为模型判断**（高 / 中）：`src/host/watchdog.ts:140-157` 的 sweep 里，对"有事件但长时间无 report"
   的 Task 额外开一个独立 Watchdog 会话（用 `sessionController.create` + 定时 inject，
   `src/host/session-bridge.ts:119-155` 已有全部原语），让它读最近报告判断方向是否偏离。
   **前提是先修好双实例 bug（REVIEW.md P0-1）**，否则新逻辑会建在错误的心跳之上。
4. **`progress` 不再唤醒 Router**（中 / 极低）：`src/host/report-relay.ts:147-173` 对非终态 kind 只落库不 inject，
   或仅在 Router 空闲时合并投递。
5. **最小准入/强度标记**（中 / 低）：`src/types.ts:19-34` 的 Task 加 `strength: 'explicit' | 'inferred'` 与
   `mandate`（记录原始请求人、scope），`routing.ts` 的 accept 只允许 explicit；为将来接 Source 留门。
6. **文档纠偏**（低 / 极低）：`README.md:109-119` 与 `docs/DETAIL.md:58-62` 已过时（Watchdog、toolAllowList、
   面板计数均已实现）；`README.md:90` 的 `assessmentTimeoutMs` 在代码里不存在。
   `README.md:65-66` 称 preset「marked as internal」，`cordis.patch.yml` 全文无此标记——**未确认**。

## 本实现超出原型的部分

- **Fast Path 消息去重**：`agent/inbox/inserted` 抢先判定 + `agent/pre-step` 把已投递消息从 Router 的 step 里
  剔除/整步 reject（`src/index.ts:126-132,473-515,851-875`）。原型靠 Engine 的 disposition 在领域层避免重复 Eval，
  本实现在 Host 层做到了等价效果，且是唯一能真正"不产生 Router 推理"的做法。
  （**但它同时引入了 P0-3：没有区分"人类消息"与"插件自己注入的消息"**。）
- **审批通道**：`approval/request` waterfall 前置监听，让面板可以直接批准/拒绝 Worker 的工具请求，
  并与原生 UI 竞速（`src/index.ts:305-349`）。原型没有对应机制。
- **路径强制**：Worker 会话 cwd 必须是 workspace root（否则 GUI 归组与审批 UI 不可达），隔离改由包装文件工具强制
  （`tool-path-guard.ts:1-16`；`index.ts:691-708`）。**本次审核实测该守卫在真实启动顺序下不生效**（REVIEW.md P1-1）。
- **崩溃自愈**：从 session 表按 cwd 反推 Task↔Session 关联并修复（`index.ts:890-932`）；
  重启后无法确认存活的 running Task 降级 blocked（`:938-958`）。
- **投递韧性**：报告先落库再投递，Router 未识别时排队、识别后 flush，终态按 `taskId:kind` 去重
  （`report-relay.ts:147-236`；`index.ts:350-363,646-651`）。
- **面板可用性**：`workerSessionOpenable` 依据存储的会话索引而非活跃 Agent（`remote.ts:69-104,110-121`），
  避免空闲 Worker 行被误禁用。
