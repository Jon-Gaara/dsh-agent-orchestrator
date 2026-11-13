# 可行性调研笔记：DSH 上的 Router / Worker Super Agent 插件

调研时间：2026-11-13。只读调研，未修改 DSH profile，未编写插件实现代码。

## 1. 一手来源核实结果

### 1.1 `deepseek-ai/dsh-superagent-prototype`（官方研究原型，GitHub）
- URL: https://github.com/deepseek-ai/dsh-superagent-prototype
- API 元信息：`description: "Towards a More Autonomous Agent System"`，public，非 fork，236 个文件，main 分支。
- README 原文要点：
  - "**Research prototype for reference only, not an official DeepSeek product.**" 研究代码，非生产可用，可能有 bug，编码风格不一致，使用前需 review/改造。
  - "It is not identical to our internal version or the implementation described in *Exploring Super-agent Design: Towards a More Autonomous Agent System*. **Some designs discussed in the article are directions for future development and are not implemented in this prototype.**" —— 论文/文章里的部分设计只是方向，原型没实现。
  - 定位：一个 GitHub 仓库的主动式 coding agent，打包成 DSH bundle；监听 GitHub（可选飞书），被允许的人提出请求后开工单（Ticket），在自己的 agent session 和目录里工作，并回到原对话里答复（如 PR）。带 Web 面板展示需要人工处理的事。
  - 哲学："take as little human attention as possible, and give as much value as possible"；只在被请求或团队写的规则允许时行动，只在人必须行动或结果可用时才发言。
- 未发布：GitHub releases = 0；npm registry `dsh-superagent` = 404。只能从源码 clone + `pnpm build` 自行打包，不是可直接安装的插件。

### 1.2 Router / Worker 确实存在于原型中（用户描述的官方出处）
`cordis.patch.yml` 明确定义了两个 agent preset：
- `dsh-superagent-router-preset`（id: `dsh-superagent-router`，代码中 `ROUTER_PRESET`）：Main Session / 主 Session，负责评估 Trigger、接受/派工 Ticket、回复。工具被裁剪到路由所需（无 subagent、web、文件写入、todo、提问、present、plan mode、plugin manager、schedule、goal、workflow 等）；shell 命令与 job 等待 5 秒转后台（`noWait` 守卫）。
- `dsh-superagent-worker-preset`（id: `dsh-superagent-worker`，`WORKER_PRESET`）：每个 Ticket 一个 Executor Session，负责实际调查与实现。保留文件、搜索、shell、job、web、skill、todo、subagent 工具；不给人提问/present/改 profile/调度/给别的 Session 发消息等工具；Ticket 结束后工具调用被拒。

`docs/001-domain.md` 术语表：
- Main Session 主 Session = DSH Session that evaluates Triggers, accepts and dispatches Tickets, and replies; `orchestrator` in code and prompts.
- Executor Session 执行器 Session = DSH Session an Executor runs for one Ticket; `worker` in code and prompts.

`docs/007-architecture.md`：
- 主 Session 有 14 个应用工具：`orchestrator_read` / `orchestrator_route`（读取与路由）、Ticket 管理、re-evaluate、proactive 评估、回复/退订、配置类；另有 DSH 自带 skill/bash/read/read_image/job_*。
- 每个 Executor 有 6 个应用工具：`orchestrator_read` / `orchestrator_ack` / `orchestrator_report` / `orchestrator_thread_unrelated` / `orchestrator_thread_follow` / `orchestrator_trigger_handback`。
- `prompts/orchestrator.md`："You are the orchestrator: assess and route requests ... Workers investigate and implement; never add implementation plans."
- `prompts/dispatch.md`：路由决策 accept / attach / stop / ignore，强调不要把请求扩展成实施计划，worker 从原始 source 自己推导需求。
- 领域流：Source → Trigger → Thread → Eval(gate+assessment) → Decision(accept 时创建 Ticket + Mandate) → Assignment → Executor(Session + 目录) → 经 Channel 回到 Source。Subscription 扇出让人在同一 Thread 的后续消息直达 worker，不再经 Eval。

`src/index.ts`（插件入口模板）：Cordis 插件 `export const name/inject/apply(ctx, config)`，`inject` 列出依赖的 Service（agents, sessionController, sessionPersistence, workspaceRegistry, permissionPresets, tools, systemPrompt, skills, webServer, llm, subprocess）；用 `Context.effect` 注册 dispose；`Config` 走 schemastery。

### 1.3 部署门槛（SETUP.md / package.json）
- `engines`: node ^22.19.0 || >=24.0.0，**dsh ^0.2.1-alpha.2**；pnpm 11.7.0。
- 前置：Node 22.19+/24+、pnpm、git 2.32+、tmux、Python 3.8+、GitHub CLI 2.48+、DSH 模型 provider；一个独立的 GitHub agent 账号（不能用操作者自己的）、本地仓库 clone、一个**单独的 DSH profile**（默认 `superagent`，端口 3082，stateDir 绝对路径）、stateDir 配置（缺了插件拒绝启动）、飞书 bot CLI（可选）。
- 需要 9 个逐条确认的问题 + 一份 <300 字的完整计划 + 人工登录步骤；setup 由 agent 陪着做。
- 试跑方式：在允许的 GitHub 账号下，在仓库 issue 里 `@<agent login> <request>` 评论，约 1 分钟内出现 Ticket。
- 结论：这是一个「为一个 GitHub 仓库服务的、常驻在独立 profile 里的主动式 Agent 系统」，不是「装到当前会话里的路由器」。

### 1.4 当前安装的 DSH（本机运行版本）
- `plugin_manager list_bundles`：`@deepseek-ai/dsh-base` 与 `@deepseek-ai/dsh-web-app` 版本 **0.2.2-rc.3**，满足 `^0.2.1-alpha.2` 的版本要求（rc 语义上高于 alpha；但安装时仍需以 DSH 的 engines/peer 校验为准）。
- 当前 profile 已装社区 bundle：dshmarket、dsh-guizang-design、dsh-preview-media、hindsight、dsh-ops、dsh-connect-workbuddy、dsh-context、skills-manager。
- 内置能力（Service 目录 / Event 目录 / Tool 目录，运行时 inspect 可见）：
  - Service：`agentLoop`（create/resume/createAgent）、`agents`（create/resume/register/list/announce/withInitiator）、`agentTeams`（isEnabled/setEnabled/createTask/getTask/listTasks/updateTask）、`subagents`（startActivation/sendMessage/interrupt/listDescendants/registerProvider）、`agentPresets`（register/resolve/mount/recompose/select）、`systemPrompt`、`tools`、`sessionController`、`workspaceRegistry` 等。
  - Event：`session/created`、`session/event`、`agent/created`、`agent/disposed`、`agent/inbox/inserted`、`agent/pre-step`（waterfall，可替换进入下一步的消息）、`agent/turn-stopping`、`api-session/*`、`subagent/start`、`subagent/end`、`tools/pre-execute` / `post-execute` 等。
  - Tool（本 Agent 可见）：`subagent` / `subagent_fork` / `workflow` / `send_message` / `wait_agent` / `list_agents` / `team_task_create|list|get|update` / `schedule_*` / `create_goal` 等。
  - 即：DSH 原生已提供「主 Agent 派发子 Agent、给子 Agent 发消息、任务板、会话生命周期事件」的全部原语，不需要外部账号。

## 2. 结论（可行性）

**能实现，但要先明确你想要哪一种「router/worker」**，两者工作量差一个数量级：

- 路线 A（推荐先做）：**会话内 Router + Worker 插件**。一个普通 DSH bundle，在当前会话里注册若干 agent preset（router/worker）、若干工具和一个可选面板；router 用 `subagent` / `agentLoop` / `agentTeams` / `session/event` 等原生能力把用户请求分派到 worker 子会话，worker 结果回流。不依赖 GitHub/飞书账号，不要求独立 profile。DSH 0.2.2-rc.3 已具备全部原语。
- 路线 B：**复刻 `dsh-superagent-prototype`**。它本身就已经是「router 主 Session + worker Executor Session」的实现，但它是研究原型、未发版、需从源码构建 + 独立 profile + 专用 GitHub 账号 + 一堆 CLI/服务，且明确声明「非官方产品、非生产可用、论文里部分设计未实现」。可以理解为「直接改造/移植官方原型」，而不是「写一个轻量插件」。
- 关键澄清：用户说的「router 处理会话、worker 工作」与原型一致（router=主 Session=orchestrator，worker=每 Ticket 一个 Executor Session），但原型里的 router 是**接收外部 Trigger 并派发工单**，不是「在 DSH 聊天窗口里把用户消息路由到不同会话」。若用户想要的是后者，那是路线 A，原型只能当设计参考（领域模型、订阅扇出、mandate/授权、少打扰原则），不能直接用。

## 3. 落地建议（路线 A 的粗略分层，待设计阶段细化）
- Bundle：`package.json` 带 `dsh.bundle.patch` + `dsh.client`（如需面板），`cordis.patch.yml` 注册插件行 + 两个 agent preset。
- Host 插件：注册 router 工具（读取任务、路由、派工、收报告）、worker 工具（ack/report/handback）、状态存储（`storageDomain` / JSON storage）、监听 `session/created`、`session/event`、`agent/turn-stopping` 等事件维护任务表；用 `agentPresets.register` 或 patch 提供 router/worker preset。
- 复用 DSH 原语：`subagents` / `agentLoop.create` 建 worker 会话、`sendMessage` 送 follow-up、`agentTeams` 做任务板、`systemPrompt.section` 注入 router/worker 提示词、`tools.register` 注册工具。
- 借鉴原型：Trigger→Eval→Ticket→Assignment→Report 的状态机、Subscription 扇出、Mandate 授权边界、「不把请求扩写成计划」的提示词约束、5 秒转后台避免阻塞、worker 结构化 report 而非自由文本分类。
- 明确要砍掉的原型复杂度：GitHub/飞书 Source、Policy/allow-list、独立 profile、tmux/prepare 命令、Web 管理面板、PR 绑定与 CI 反馈（第一版）。

## 4. 官方设计文章（已核实一手原文）

- **唯一官方出处**：微信公众号文章《Super-agent 设计探索：迈向更自主的 Agent 系统》
  https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg
  公众号显示名「DeepSeek Harness 团队」，meta author「DeepSeek 产品部」，发布 2026-10-31 20:29 (UTC+8)，Yujia Qiao 执笔，文末「阅读原文」指向本项目原型仓库。英文标题 *Exploring Super-agent Design: Towards a More Autonomous Agent System*（原型 README 中写法）。
- **性质**：9 节架构设计文章 + 消融/压力实验，**不是 arXiv 论文、不是产品功能介绍、不是正式产品**。原文 meta description：「本文是一篇面向工程实践的架构思路探讨，并非对 DeepSeek Harness 现有产品功能的介绍」。arxiv 全文检索该英文标题 0 结果；官网/知乎无镜像；4 个社区仓库引用全部一致指向上述同一微信 URL。
- 抓取方式：内置 `web_fetch` 命中微信验证码，改用 Node 原生 fetch 直取原始 HTML（HTTP 200）取正文 + 已就绪的 Edge CDP Proxy 渲染确认标题/公众号/时间。静态抓取正文需过验证码，正式引用时用社区二手转述亦可，但子代理已拿到一手全文。

### 与「router 处理会话、worker 工作」直接相关的原文要点
- **§2 双层架构**：连续性与吞吐量的 trade-off → 常驻 **Router 层**统一承接人类交互与全局协调，上下文隔离的 **Worker 层**并发执行具体任务；"Session 应当是系统的实现细节，而不应是用户的认知负担"。四特征：连续、高效、主动、持久。
- **§2.1 Router**：全局序点（Sequence Point）/ 协调点 / 记忆；**不直接执行具体任务，甚至可以不配 Bash 工具**；可用更轻量模型；上一轮推理期间到达的 Trigger 积压、下一轮批处理（Batching）；规模扩大才水平切分（Sharding）。
- **§2.2 Worker**：上下文隔离、完整执行工具、最强模型、专注单一任务；**不直接与人类交互**，只向 Router 汇报，由 Router 统一回复；Worker 内部可再建 Subagent / Agent Team，对 Router 透明。
- **§3 事件驱动**：环境事件统称 Trigger；两级过滤：程序层确定性策略 = Fast Path，语义层 LLM 判断 = Slow Path。
- **§3.2 会话路由 / 订阅直通（最关键）**：全局 Router 只负责**新任务冷启动与跨任务协调**；**已确定归属的后续事件由程序直接发往对应 Worker 会话，无需经 Router 转发**。同一 PR / IM 话题 / 邮件串构成 Thread，Router 据初始事件创建 Worker 后 Worker 直接订阅该 Thread；已订阅走 Fast Path 直通，未订阅走 Slow Path。Thread 与 Worker 多对多订阅；输出侧仍由 Router 统一回复并同步全局记忆。
- **§6 Watchdog**：主系统**外部**的独立 Watchdog Session，定时消息驱动构成外部 Control Loop，由模型判断各 Worker 是否有实质进展、方向是否偏离，异常时介入。
- **§7 实验（定量）**：Super-agent p50 12.4 分钟 / p95 15.7 分钟；单 Session + Subagent 在中性提示下 **5 次运行 0 次委派**、p95 29.5 分钟；改「提示优先委派」仅 4/5 且留下不稳定长尾。结论：**分工必须是结构性的，不能靠提示词激励**。去掉订阅直通后耗时基本不变，但 Router 决策量 +30%、读缓存 token +37%（2323 万→3177 万）。
- 社区实现佐证：LofiSu/deepseek-super-agent（独立 TS harness，Router/Worker + Trigger + Eval + Ticket + Watchdog，非官方）、thefullgc/opensuperagent（10 Worker + 13 Skill，Router/Worker 模型路由）、vicfei/dsh-super-agent（逐节概念对照，强调 host-enforced admission control）、Check-mj/dsh-superagent-windows（补了官方文章里描述、上游未实现的 Watchdog 与 Router 分片）。

## 5. 设计决定（用户已确认，2026-11-13）

- **路线**：A —— 会话内 Router/Worker 插件（普通 DSH bundle，不换 profile、不依赖外部账号）。
- **Worker 创建方式**：**每个任务动态创建一个会话**，用户倾向此方案；理由：固定角色会造成「有的空闲、有的忙」，且复用会话会污染上下文、与多对多订阅模型冲突。
  - 论文核实结论（子代理逐字检索 16147 字原文）：官方明确的是「常驻 Router + 按 Thread 初始事件动态创建、上下文隔离的 Worker Session」；「固定角色 / 角色池 / 预定义 / 复用 / 常驻 Worker / 槽位 / 池 / 类型」全文 0 次，「常驻」8 次全部修饰 Router；Sharding 明确针对 Router 层而非 Worker。关键原文 §3.2：「在 Router 层根据某个 Thread 的初始事件创建 Worker Session 后，该 Worker 会直接订阅对应的 Thread」；「Thread 与 Worker 之间的订阅是多对多的关系」；§2.2：「底层可以为每个话题分别分派 Worker」；「每个 Worker Session 在内部也不必局限于单个会话：在执行复杂单任务时，Worker 内部可以再创建 Subagent，也可以本身就是一个 Agent Team，这些对上层的 Router 层保持透明」。
  - 严谨边界：文章**未**写「每任务必新建」「用完即销毁/不可复用」「固定 N 个并发」，明确留白（§2「每一层在实现上都不必局限于单个 Session」、§8.1「具体的层内结构并无定论……仍有待在更多场景中检验」）。Worker 复用策略/常驻性/数量上限属于实现层开放问题。
  - 原型里的 `dsh-superagent-worker` / `dsh-superagent-router` 是**配置模板**（每 Ticket 一个会话），不是固定角色；`maxWorkers` / `WorkerSlots` 是原型实现层的并发上限，README 已声明原型与文章不完全一致，不可反推为文章设定。
- **补充设计判断（待用户确认）**：
  1. 加 `maxWorkers` 并发上限（每个 Worker 是真实 Session + 模型调用），人为消息/状态查询可借一个额外槽位；面板显示槽位占用。
  2. 「角色」降级为**配置而非实体**：保留「任务类型 → 提示词片段 / 工具白名单 / 模型档位」映射，派工时给动态 Worker 套一份；角色是 Worker 的属性不是身份。
  3. 架构上不要把 Worker 写死成「只能一个 Session」，为 §2.2 的 Worker 内 Subagent / Agent Team 留口子（第一版不实现）。
- **Web 面板**：用户明确**需要**。运行时 inspect 确认客户端 `main`（keyed 主面板，按 sidebar entry id 选）+ `sidebar` 导航位可用，原型也是这么挂的（Superagent 侧栏入口 + 管理面板）。第一版只显示需要人关注的东西：任务列表（状态/类型/Worker/耗时）、待人工决定、并发槽位占用、失败/阻塞项、点进 Worker 会话的入口；不做实时日志流。
- **待用户回答的架构问题**：Router 如何被触发？方案 1 专用 DSH 会话（推荐）/ 方案 2 拦截当前会话用户消息（`agent/pre-step` waterfall）/ 方案 3 自定义 Slash 命令。此问题决定数据入口与「会话路由」落点。

## 6. 未核实 / 待补
- `dsh-doc` 技能里的 plugin-development / practices / compositions 参考文档位于 app.asar 内，本机原生文件工具读不到（PATH_RESTRICTED），正式设计阶段需按 dsh-doc 的 locate-docs 指引用其专用运行时读取。
- 微信原文静态抓取需过验证码；本次由子代理用 Node fetch + Edge CDP 拿到全文，结论已记录于此，后续设计无需再抓。
