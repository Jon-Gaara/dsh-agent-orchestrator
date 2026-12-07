# dsh-router-worker 代码审核报告

审核对象：`E:\AIWork\Deepseek\SuperAgent`（HEAD = `dc5712f security: require authentication on the panel route`）
审核方式：通读全部 `src/` 源码 + 23 个测试 + `cordis.patch.yml` + 文档；跑通 `tsc --noEmit` 与 277 个单测；
对 6 个高危结论另写**只读探针**（`tasks/task-ceb0321be9/probe-*.spec.ts`）实测复现；并从本机 DSH
安装包（`app.asar`）中抽出宿主源码逐条核对事件名、API 语义与安全边界。

本报告不修改仓库任何文件。探针文件与输出都留在本任务目录。

---

## 一、总体评价

**结论：架构选型正确、领域建模扎实，但装配层（`src/index.ts`）存在若干"看起来能跑、实际不生效或会互相踩"的接线缺陷，
其中 4 个会导致任务被误杀、消息丢失、槽位泄漏或越权。这些缺陷几乎全部逃过了现有 277 个测试。**

先说做得好的部分，因为它们决定了这份代码的"底子"：

- **路线选对了**。把论文 §7 的实验结论（"分工必须是结构性的，不能靠提示词激励"）落成 preset 级工具裁剪
  （`cordis.patch.yml:51-55` 的 `tool-fs write:false/edit:false` + `src/index.ts:667-718` 在 agent 自己的 ctx 上
  `tools.restrict({deny})`），而不是靠提示词劝 Router 别写文件。这是这份实现最有价值的判断。
- **状态机自洽**。`TaskStore` 的 `ALLOWED` 表 + `stoppedByHuman` 在 `transition`/`isTerminal`/`setReport` 三处闭环
  （`src/core/store.ts:30-38,174,311,217`），人工叫停确实无法被任何迟到的报告复活。
- **槽位账本**。`WorkerManager.held` 把无归属的计数器包成"每任务恰好释放一次"
  （`src/host/worker-manager.ts:192,488-496`），`complete`/`stop`/失败清理互为幂等。这是全项目最扎实的一处设计。
- **报告先落库再通知**。`ReportRelay.submit` 顺序正确（`src/host/report-relay.ts:147-173`），Router 未识别时排队、
  识别后 flush，终态按 `taskId:kind` 去重，槽位释放与通知成功解耦。
- **fail-closed 的清理**。`pruneUnopenable` 在会话索引不可用时拒绝执行（`src/host/panel-route.ts:137-143`），
  `workerSessionOpenable === undefined` 被当作"未知"而非"关闭"——这是曾经误删全部任务后留下的正确教训。
- **lossless-JSON 归一化**。`src/core/json.ts` 精确还原了 DSH 的规则（稀疏数组、`-0`、symbol 键、循环），
  解决了"整包工具结果被丢弃"的真实故障。

再说问题。**它们不是"写得不够漂亮"，而是"跑起来会出错"，且都有可复现的证据。**

---

## 二、已实测复现的严重缺陷（按优先级）

### P0-1 Watchdog 被实例化两次 → 正在干活的 Worker 会在 5 分钟后被误杀

**位置**：`src/index.ts:217-220`（`buildRuntime` 建实例 A）→ `:772-790`（`ctx.effect` 里对 A 调 `start()`）
→ `:794-816`（又 `new Watchdog(...)` 覆盖成实例 B）→ `:763-768`（`session/event` 读 `runtime.watchdog.touch`，喂的是 B）。

**实测**（`probe-watchdog.spec.ts` A / split-brain probe）：
```
visibleHasHeartbeat: true          // 心跳确实到了 B
stateAfterSweep:      "blocked"    // 定时器扫的是 A，A 的 activity 永远为空
summary: "The Worker session produced no activity at all in the 6 min since this task was (re-delivered)..."
queueReminderInjected: 0           // onQueueRemind 只挂在 B 上，A 的 sweepQueued 拿不到回调
```

**后果**：
1. 定时器扫的实例 A 从未收到任何心跳，`lastActivity` 恒为 `undefined`，于是走
   `watchdog.ts:192` 的 `noResponseMs` 分支（默认 **5 分钟**），而不是设计的 `silenceMs`（15 分钟）。
   **任何跑超过 5 分钟的 Worker——包括正在正常流式输出的——都会被 cancel + 标记 `blocked` + 释放槽位。**
   这与 `watchdog.ts:12-14` 明确写的设计意图（"任何事件都证明它还在工作，流式回复绝不算沉默"）完全相反。
2. 队列超时提醒永久失效（`reminded` 仍被标记，所以连"提醒一次"都不会发生）。

**修复**：只构造一次。删掉 `buildRuntime` 里的 `new Watchdog`，在 `apply` 里先建好带 `onQueueRemind` 的唯一实例，
再 `ctx.effect(() => watchdog.start(...))`，并让 `session/event` 监听闭包捕获该实例而不是读 `runtime.watchdog`。
（与 `ReportRelay.attachWorkerManager` 同形的"后期注入"也可以，但别覆盖引用。）

---

### P0-2 Router 模型叫停任务时不取消 Worker、不释放槽位 → 每次路由 stop 泄漏一个槽位

**位置**：`src/host/router-tools.ts:232-235` 只对 `accept`/`attach` 调 `launchAfterDecision`；
`src/core/routing.ts:131-139` 的 `stop` 分支只做 `store.transition(taskId,'stopped','router')`。
全仓库只有 `src/index.ts:425,441`（面板的 human 停止）走 `workerManager.stop`。

**实测**（`probe-watchdog.spec.ts` B）：
```
decision: "stopped", taskState: "stopped",
assignmentState: "running", workerSessionIdStillSet: "sess-live", slotsRunning: 1
```

**后果**：Router 说"停"，任务状态变 `stopped`，但 Worker 会话**继续跑**（模型还在烧 token、还在写文件），
槽位永不归还，队列不 drain。`maxWorkers=3` 时，Router 叫停 3 次后整个池子永久占满，之后所有 `accept` 全部排队，
且因为 `stopped` 任务不在 Watchdog 的扫描范围（只扫 `running`/`pending`），永远不会被回收。
直接违反 `prompts/router.md:10` 的"叫停优先"。

**修复**：给 `WorkerManager` 加一个 `stopFromRouter(taskId)`，让 `router-tools.ts` 的 `stop` 分支与面板 stop
走同一条 cancel + transition + release + drain 路径。

---

### P0-3 注入 Router 收件箱的消息会被 Fast Path 误判并改投给别的 Worker

这是本次审核里**最隐蔽**的一个问题，需要宿主源码才能确认。

**宿主事实**（已从 `app.asar` 抽出核对）：
- `dsh-agent-loop/lib/index.js:199-201`：`inbox.mutate` 对**每一条**插入的消息 `emit("agent/inbox/inserted", { message })`。
- `dsh-api-session-controller/lib/index.js:943-950`：`prompt()` 最终调用 `agent.followup(message)` / `agent.steer(message)`
  → `agent-loop:495-509` 的 `send()` → `inbox.splice(...)`。
- 也就是说：**插件自己通过 `bridge.inject()` 注入 Router 会话的任何消息（worker-report、router-reply、queue-reminder、slow-path）
  都会再触发一次 `agent/inbox/inserted`**，而 `src/index.ts:473-515` 的 Fast Path 监听对所有这些消息一视同仁。

**实测**（`probe-inject.spec.ts`）：
```
场景 H：用户在面板把 Task A 设为追问目标，此时 Task B 的 Worker 报告 ready
  prompts: [{ sessionId: "sess-worker-A", text: "{\"type\":\"worker-report\",\"taskId\":\"task-9ce4...\"...}" }]
  routerStepDecision: "reject"
  routerSees: []                 ← Router 模型完全没看到这条报告
  selectionCleared: true

场景 I：Worker B 的 summary 里出现了 "@task-A"（读文件/网页/日志看到的内容）
  prompts: [{ sessionId: "sess-worker-A" }]
  taskAInputs: 1                  ← 报告被当成给 A 的追问，投进了 A 的收件箱
```

**后果**：
1. 只要面板上选中了某个任务，**所有其他任务的 Worker 报告都会被投递给那个被选中的 Worker**，Router 一个都收不到
   （`consumedInbox` 把它从 Router 的 step 里剔掉了），任务报告会永久沉默。`ready` 报告被吞 = 用户永远等不到结果。
2. Worker 的 summary 是**不可信输入**（它读的是仓库文件、网页、日志）。summary 里出现 `@task-xxxx` 就足以把消息
   跨任务投递给另一个 Worker——这是一条从"Worker 读到的内容"到"改写另一个任务的收件箱"的注入通道。
3. 同样的机制也影响 `router_reply`（Router 的回复会被投给被选中的 Worker）和 `queue-reminder` / `slow-path`。

**修复**（三选一，建议全做）：
- Fast Path 只认**真正来自人类**的消息。最可靠的判据是 `message.source.rpcId`：`SessionBridge.inject`
  每次都用 `mintRequestId()` 铸造一个 `req-<hex>`（`src/host/session-bridge.ts:68`），宿主把它原样记在
  `source.rpcId` 上（`dsh-sc-index.js:4143-4148`）。插件只要把自己铸造过的 requestId 记进一个集合，
  Fast Path 命中时排除即可——不依赖任何"来源类型"假设。
  次优判据是 `source.principal`（GUI 发起的调用带 principal，Host 侧插件调用没有）——**这一条我未确认**，
  建议以 rpcId 为主。
- 注入内容里不要出现可被 `parseReference` 命中的 `@task-…`（至少对 Worker 撰写的 summary 做转义或结构化包裹）。
- Fast Path 命中后不要立刻从 Router 的 step 里删消息，先确保 `deliver` 成功（见 P0-4）。

---

### P0-4 Fast Path 投递失败会静默丢失用户消息

**位置**：`src/index.ts:488-504` 在 `agent/inbox/inserted` 里**同步**把 messageId 记入 `consumedInbox`，
`agent/pre-step`（:863-873）随后把它从 Router 的步骤里剔除。但 `src/host/router-tools.ts:367` 的
`await deliver()` 若抛错，控制流跳过 `:380` 的 `recordFanOut`，直接 reject 到 `index.ts:514` 的 `recordError`。

**实测**（`probe-fastpath.spec.ts` E）：
```
inputsRecorded: 0        // 没有 Input 记录
routerStepDecision: "reject"
routerSeesMessage: []    // Router 也看不到
deliveredToWorker: 1     // 投递尝试过，但失败了
```

**后果**：一条用户消息既没进 Worker、也没被 Router 看到、也没有任何持久化痕迹——**彻底丢失且无提示**。
用户会以为"它没理我"，然后重发，生成一个新任务。

**修复**：先 `recordFanOut` 再 `deliver`；或者在 `deliver` 失败时把 messageId 从 `consumedInbox` 回退，
让 Router 至少能看到这条消息。

---

### P0-5 任务被删除后，仍存活的 Worker 会话可以改写任意任务

**位置**：`src/host/worker-tools.ts:61-64` 的 `ownTask` 与 `src/host/router-tools.ts:263-266` 的读作用域，
在 `resolveActingTaskId` 返回 `undefined` 时**一律放行**（`acting === undefined || acting === taskId`）。
而 `resolveActingTaskId` 依赖 `store.findByWorkerSession(sessionId)`（`router-tools.ts:157-162`）。

**实测**（`probe-scope.spec.ts` G）：
```
beforeRemoval: { refused: true,  reason: "forbidden: worker for task task-efa9... may only act on its own task" }
afterRemoval:  { submitted: true, taskId: "task-cbed9f8174", kind: "ready" }   ← 改写了别人的任务
taskBStateAfter: "ready"
routerReadTasksAfterRemoval: 1   ← 还能读全部任务
```

**后果**：面板上的"移除任务"/"清理无法打开的任务"（`panel-route.ts:105-161`）会让链接消失。
此后那个 Worker 会话仍然活着（它可能正在跑），但它的工具调用不再受任何作用域约束——
可以给任意 taskId 提交 `worker_report`（改写他人任务状态并触发终态去重/槽位释放），也能 `router_read` 全量任务。
工具裁剪是 fail-open 的：`src/index.ts:634-638` 拿不到 preset 就直接 return，分类失败时 Router 与 Worker 互相可见对方工具。

**修复**：`ownTask` 改为 fail-closed——识别不出调用者就拒绝（`acting === undefined` 时返回 `forbid`），
或者用"该会话是否曾是任一任务的 Worker"做一次性登记表兜底。

---

### P1-1 文件路径守卫在真实启动顺序下从不生效（"相对路径写进 workspace 根"这个 bug 仍然存在）

**位置**：`src/host/worker-manager.ts:316-328` 的顺序是「先 `await createWorkerSession()` → 后 `attachSession()`」。
`src/index.ts:602-609` 的 `workerTaskDirectory` 依赖 `store.findByWorkerSession(sessionId)`。
`agent/created` 必然落在两者之间——宿主在 create 期间就会 announce Agent（探针里就是按这个顺序模拟的）。

**实测**（`probe-guard.spec.ts` D，即使给全局 registry 提供了 `tools.get`）：
```
workDirsHasTask: true
restrictCalls: [{ deny: ["router_route","router_read","router_reply"] }]   // 没有 allow
guardToolsAfterLaunch:  []      // 一个文件工具都没包装
guardToolsAfterPreStep: []      // pre-step 这个"安全网"也没有修复它
```

**原因**：`src/index.ts:685` 在 `restrict` 成功后立刻 `done.scoped = true`，但 `guardFileTools` 的注册在
`:691-708` 的 `if (workDir !== undefined)` 里——workDir 取不到时既不注册、也不标记失败，
后续 `agent/pre-step` / `agent-preset/selected` 触发器因为 `scoped` 已是 true 而**不再重试**。
同一个问题也命中 `roleMap[type].toolAllowList`（`:610-617,679-684`）：Worker 拿不到按类型的工具白名单。

**后果**：`c1ebf78` 那个 commit 想解决的"两个并发 Worker 把文件写进 workspace 根互相覆盖"**没有真正修好**——
它只在"分类发生在 attach 之后"这一种时序下生效，而真实宿主恰恰是反过来的。日志里 `classify: file paths guarded`
只在测试 sessionId（`worker-g`）上出现过，生产 sessionId 一次都没有。

**修复**：把 `scoped` 拆成 `scoped` / `pathGuarded` 两个位；`workDir` 取不到时保持 `pathGuarded = false`，
让下一次 `agent/pre-step` 重试；或干脆在 `attachSession` 之后主动触发一次 classify。

---

### P1-2 Fast Path 复活任务但不把状态改回 running → Watchdog 永远不检查它

**实测**（`probe-fastpath.spec.ts` F）：
```
stateAfterReport: "ready"
stateAfterFollowUp: "ready"     ← Worker 已经在干活了
deliveredToWorker: 1
watchdogWouldSweep: false
```

`handleFastPath` 全程不调 `store.transition`（`router-tools.ts:341-382`），`worker_ack` 只在 `pending` 时转 `running`
（`worker-tools.ts:92`）。于是经 Fast Path 复活的 `ready`/`blocked` 任务在 Worker 干活期间仍显示 `ready`，
而 `watchdog.ts:145-155` 只扫 `running`/`pending`——这类任务永远不会被静默检测，槽位可能长期被占。

**修复**：`handleFastPath` 投递成功后，若任务处于 `ready`/`blocked`/`failed`/`waiting`，`transition` 到 `running`。

---

### P1-3 槽位计数归属错配 → 幻影占用

**位置**：`src/core/slots.ts:35-52`。`tryAcquire('human')` 优先占 normal 槽，`release()` 却**先还 humanExtra**。

**实测**（`probe-watchdog.spec.ts` C）：
```
running: 1（池满）→ tryAcquire('human') 借到额外槽
→ 那个 launch 的 Worker 结束并 release()
afterLaunchRelease: { running: 1 }        ← normal 槽没还回去
canLaunchAfterFreeingWorker: false        ← 新任务仍然拿不到槽
```

**后果**：Fast Path 的一次人类消息投递（`router-tools.ts:364-370`）会让池子长期少一个槽。
总量守恒所以不会无限泄漏，但 `maxWorkers` 会被长期低估一个。

**修复**：改成带归属的账本（`Map<taskId, 'normal'|'human'>`，`release(taskId)` 精确归还）。

---

## 三、与论文 / 官方原型的对齐情况

对齐矩阵（详细版见本目录 `alignment-review.md`，此处只列结论）：

| 设计点 | 结论 |
|---|---|
| Router 常驻 + 每任务动态创建 Worker | 完整对齐 |
| 上下文隔离（会话 + 目录 + 工具裁剪） | 完整对齐（且强于原型：目录由工具包装强制） |
| Worker 不与人类交互、Router 统一回复 | 完整对齐 |
| Slow Path 语义评估（accept/attach/stop/ignore） | 完整对齐 |
| Ticket 状态机 / Report 结构化 / Handback | 完整对齐 |
| 结构性工具裁剪 | 完整对齐 |
| **Fast Path 订阅直通** | **部分对齐**：靠人写 `@task-xxxx` 或面板点选，没有 Thread 订阅表 |
| **Trigger 批处理 + 评估超时** | **缺失**：`assessmentTimeoutMs` 只存在于文档，config 里没有 |
| **Watchdog 外部 Control Loop** | **偏离**：机械静默检测，没有独立 Session、没有模型判断"方向是否偏离" |
| **两级过滤（确定性 gate + 语义层）** | **缺失**：只有语义层 |
| Mandate / Policy 准入控制 | 缺失（v1 有意简化，合理） |
| Source / Channel 抽象（GitHub/飞书） | 有意简化（合理） |

**最值得补的两项**（用 FINDINGS.md §7 的实验数据判断）：

1. **Thread 自动订阅直通**。文章 §7 的消融：去掉订阅直通后耗时基本不变，但 **Router 决策量 +30%、读缓存 token +37%
   （2323 万 → 3177 万）**。本实现要求人显式寻址，否则每条后续消息都进 Slow Path 让 Router 重判——
   正好落在这 +30%/+37% 上，而且把负担转成了"用户要记住任务号"。
   建议：在 `decideFastPath` 里加"最近活跃任务粘性路由"（无 `@` 引用、存在 `running`/`waiting` 任务时直接 fan-out，
   误投由已有的 `worker_handback` 兜底）。`threadId` 字段已经备好了。
2. **`progress` 报告不要再唤醒 Router**。原型把普通进度留在 Ticket 上
   （`research/docs__007-architecture.md:42`），本实现每条 `progress` 都注入 Router 收件箱
   （`report-relay.ts:147-173`），直接推高 Router 决策量，与 §7 的效率结论相悖。
   改成"只落库、只在 Router 空闲时合并投递"。

---

## 四、工程化与仓库卫生

| # | 问题 | 级别 |
|---|---|---|
| 1 | `package.json:46` 的 `build` 是 `tsdown`，**只产 host 半边**；`lib/client.js` 只有 `node scripts/build.mjs` 才生成。`pnpm check` 全绿后 client 产物可能仍是旧的/不存在，而 `files` 里只有 `lib` | Critical |
| 2 | `engines.dsh: "^0.2.1-alpha.2"` 与本机 DSH `0.2.3-alpha.2` 的匹配**依赖 DSH 是否对 prerelease 放行**。已核对宿主源码：`dsh-app-boot/lib/index.js:7986-7987` 用 `semver.satisfies(v, range, { includePrerelease: true })`，所以**实际能装**（我实测 `0.2.3-alpha.2` 在 includePrerelease 下为 true）。但 `^0.2.1-alpha.2` 这种写法在 npm/pnpm 自己的 engines 校验下是 false（实测 `0.2.3-alpha.2 → false`），一旦哪天 DSH 改用默认 semver 就会突然拒绝安装 | High（当前可装，但写法脆弱） |
| 3 | `src/index.ts:57` 的 `inject` 声明了 `'llm'`，全仓库 0 处使用。Cordis 会因此把插件激活阻塞在 llm 服务上 | Medium |
| 4 | `cordis.patch.yml` 用了 4 处 `!!js process.platform === 'win32'`。已核对宿主支持 `!!js`（`dsh-app-boot/lib/index.js:7343` 明确说明"Include's YAML dialect: YAML 1.2 + `!!js`"），所以**能加载**；但 `bundle-patch.spec.ts` 只做文本断言，没有任何一条真解析 YAML 的测试 | Medium |
| 5 | 277 个测试全绿，但 `tests/fake-ctx.ts` 的 `effect`/`on`/`emit` 全部**立即同步执行**，且没有 `setTimeout`（所以 relay 重试在 index 层从未被集成覆盖）。上面 P0/P1 的 6 个缺陷全部落在这个 fake 与真实宿主的偏差里 | High |
| 6 | `tests/api-contract.spec.ts` 的 4 个测试只是断言 `research/api-contract.md` 里有某几个字符串——恒绿、零信息量，却叫 "API contract" | Medium |
| 7 | 文档与实现已严重不一致：`README.md:116-117` / `docs/DETAIL.md:60` 写"Watchdog 未实现"（实际已实现，且接线是错的）；`README.md:114-115` 写"面板计数未接实时"（实际已接）；`README.md:109-111` 写 `toolAllowList` 未强制（实际已生效）；`README.md:90` 的 `assessmentTimeoutMs` 在 `src/config.ts` 里**不存在** | High |
| 8 | 仓库根目录留了 15 个 `smoke*.txt`/`smoke*.tx`、`test-results.json`（2026-11-27，210 例，已过期）、`router-worker-debug.log`（1 MB）。日志我抽查过：`token/authorization/api_key/secret/password/bearer` 命中 0 次，无凭据；但含 sessionId/taskId/cwd，可定位。`src/core/debug.ts:24` **默认开启**并写进 `process.cwd()`，等于每次装插件都在用户项目里留一个 1 MB 文件 | Medium |
| 9 | `.gitignore` 缺 `tasks/` 和 `smoke*.tx`。`smoke10.tx` 与 `tasks/task-ceb0321be9/typecheck.txt`（0 字节）已被 git 跟踪 | Medium |
| 10 | 没有 CI（无 `.github/workflows`） | Medium |
| 11 | `tsdown.config.ts:12-39` 的 external 列了 8 个 `src/` 里根本没 import 的包；`package.json` 的 peerDependencies 列了 24 个，大多未使用。掩盖了真实依赖面 | Low |
| 12 | 注释量远超代码量，且大量是"曾经的 bug 复盘"（`src/index.ts:517-576` 连续三段同义 JSDoc、`session-bridge.ts:192-212` 两段连续 JSDoc、`prompts.ts:61-62` 孤立注释）。建议把复盘移进 `docs/`，源码只留"不变量 + 为什么" | Low |
| 13 | 重复实现：`describe`/`toError`（`worker-manager.ts:66-79`）与 `describeFailure`（`session-bridge.ts:79-89`）逐字重复；`anyObject`/`jsonOutput`/`renderJson`/`parse` 在 router-tools 与 worker-tools 各一份；`resolveRouterSessionId` 与 `ReportRelay.sessionId()` 逻辑重复 | Low |
| 14 | `SessionBridge.rename` 存在但无人调用 → Worker 会话永远没有标题，侧栏只能看到无标题会话 | Low |
| 15 | `remote.ts` 的 Remote 面只实现 7 个方法，而 HTTP 路由有 9 个 action；`RemoteMethod` 类型却声明了 `deleteTask`/`pruneUnopenable` → 回退链对这两个动作永远返回 null | Low |
| 16 | `src/client/panel.tsx:275` 截断摘要的按钮文案复用 `task.viewSource`（"查看原始请求"），但它调的是 `viewReport`。测试用 `includes` 匹配，把这个 UI 缺陷固化了 | Medium |
| 17 | 面板轮询无 in-flight 去重、无 AbortController、无请求序号（`src/client/host.tsx:87-115`）；动作结果（stop/delete/approve）全部 `void` 丢弃，无成功/失败反馈；"停止"/"移除"无确认（只有 prune 有 `window.confirm`） | Medium |
| 18 | 面板快照每 2 秒下发每个任务完整的 `source.text`（`src/host/remote.ts:95`），而面板根本不读它（`panel.tsx:290-297` 只用 `sources[task.id]`，由 `viewSource` 单独再取一次）。同一份原文被传两次，负载随请求长度线性增长 | Medium |
| 19 | `src/host/remote.ts:82` 的 `elapsedMs = now - createdAt` 忽略 `task.ended?.at`，已结束任务的"耗时"随时间无限增长；`panel.tsx:114-122` 又按 elapsedMs 降序排序 → 几天前结束的任务永久占据列表顶部 | Medium |
| 20 | 面板写操作（stopTask/deleteTask/answerApproval/pruneUnopenable）全走 **GET**（`panel-route.ts:64-128`）。已核对宿主：`dsh-host-webserver` 只对 GET/HEAD 走 resource，其他方法 405（`lib/index.js:699-704`），所以"改 POST"需要换成 handler 路由；且 `auth:'required'` 的凭据是 `HttpOnly; SameSite=Strict` 的签名 cookie（`dsh-host-authentication-token/lib/index.js:128-130,346-357`），**SameSite=Strict 确实能挡住跨站 `<img src=...>` 的 CSRF**——这一点是安全的，但建议仍在注释里写清依据，别只写"WebServer 会拒绝跨站" | Low（实际安全，但依据需要更新） |
| 21 | `src/core/store.ts:79-87` 的 `onPersistError`/`lastPersistError` 全仓库无人注册 → 持久化失败在生产路径完全静默；`store-domain.ts:168-169` 的 `JSON.parse` 裸调用，文件损坏会让整个插件起不来 | Medium |
| 22 | 每次 mutation 都全量序列化整个快照写盘，不 await、不排队、不合并（`store.ts:97-119` + `store-domain.ts:126-127`）；`inputs` 只增不减，`dispositions` 的 `ignore` 行永不被 `removeTask` 清理 → 快照体积单调增长 | Medium |
| 23 | `src/index.ts` 里 `consumedInbox`（:126）、`routing.ts` 的 `handedBack`（:175）、`workDirs`（:103）、`classified`（:577）、`watchdog.reminded`、`relay.notified` 都是模块/实例级且**只增不减**；没有 `agent/disposed` 监听，Router 会话关闭后 `routerSessionId` 永久保留旧 id，relay/`router_reply` 持续往死会话注入 | Medium |
| 24 | `src/core/routing.ts:5-8` 的 `parseReference` 正则 `/@(task-[a-z0-9]+)/` 无边界：`x@task-abc`（邮箱）、粘贴的日志行都会命中；`router-tools.ts:379` 在面板选中路径下用 `taskId` 顶替 `sourceRef`，同一任务的所有 fan-out 消息共用一行 disposition，幂等键语义失效 | Medium |
| 25 | `src/core/store.ts:30-38` 的 `ALLOWED` 缺 `blocked/ready/failed → waiting`，而 `setReport`（:211-225）命中非法转换时**不抛错、不记日志**，只写 `latestReport` → 状态与报告长期分叉 | Low |
| 26 | `src/core/json.ts:82-89` 用 `out[key] = normalized`，遇到 `__proto__` 键会走 setter 而非建自有属性 → 键被静默丢弃且原型被替换，`isLosslessJson` 随后判整份结果非法；`visit` 无深度上限 | Low |
| 27 | `src/host/report-relay.ts` 的 `dispose()` 存在但 `src/index.ts` 从未调用 → 插件卸载时 pending 的重试 timer 不会被取消（虽然 `ctx.setTimeout` 属于 fiber 会随之销毁，但 `pending` 里的条目不会清） | Low |

---

## 五、验证记录（本次审核实测）

```
tsc --noEmit                         → 0 error
vitest run --pool=threads            → 23 files / 277 tests passed
vitest run（默认 forks 池）           → 23 errors：spawn EPERM（本机沙箱不允许 fork 子进程，非代码问题）
只读探针（5 个 spec / 9 个断言）      → 全部复现了第二节的 P0-1..P0-5、P1-1..P1-3
宿主源码核对                          → 从 app.asar 抽出 dsh-agent-loop / dsh-api-session-controller /
                                        dsh-host-webserver / dsh-host-authentication-token / dsh-app-boot /
                                        dsh-plugin-manager / dsh-tool-fs / dsh-tool-fs-search 逐条比对
```

补充三点已核对为**正确**的宿主事实，避免后人再怀疑：

- `GUARDED_TOOLS` 里的工具名（`read`/`write`/`edit`/`glob`/`grep`）**确实存在**于本机 DSH
  （`dsh-tool-fs/lib/index.js:272,568,1479`；`dsh-tool-fs-search/lib/index.js:772,1084`），
  参数名 `file_path`/`path` 也在 `PATH_KEYS` 里。所以路径守卫的**名字层面是对的**，问题只在生效时机（P1-1）。
  但 `apply_patch`（`dsh-tool-fs:1402`）和 `bash`/`pwsh` 完全绕开守卫——路径守卫从来只是便利改写，不是安全边界。
- `agent/inbox/inserted` 的 payload 形状（`{ message }` + 注入的 `agent`）与 `src/index.ts:473-476` 的假设一致，
  `agent/pre-step` 的 waterfall 语义（`dsh-agent-loop:620-637`）也一致。P0-3 的问题不在契约，而在**插件没区分
  "人类发的消息"和"自己注入的消息"**。
- `ctx.effect(fn)` **确实立即同步执行 fn**（`node_modules/@deepseek-ai/cordis/lib/index.js:1169-1263`：
  `effect()` 内部直接 `task = this._execute(runner)`），所以 P0-1 里"定时器绑在实例 A 上"的推断是成立的，
  不是"取决于 effect 是否惰性"的二选一。

---

## 六、建议的修复顺序

**第一梯队（一次会话内可完成，收益最大）**
1. Watchdog 单实例化（P0-1）——避免误杀正在干活的任务。
2. Router stop 走 `WorkerManager.stop`（P0-2）——避免槽位泄漏与"叫停后 Worker 还在跑"。
3. Fast Path 只认真实人类消息（P0-3）——避免报告被吞 + 跨任务注入。
4. Fast Path 先记录再投递，失败回退（P0-4）——避免消息丢失。
5. `ownTask` 改 fail-closed（P0-5）——避免越权。

**第二梯队（结构性）**
6. `scoped` 拆位 + 路径守卫重试（P1-1）。
7. Fast Path 复活任务时 `transition` 到 `running`（P1-2）。
8. 槽位改带归属账本（P1-3）。
9. `package.json` 的 `build` 改成 `node scripts/build.mjs`，保证 `pnpm check` 后 client 产物一定存在。
10. 补 README/DETAIL 的三处过时描述，删掉不存在的 `assessmentTimeoutMs`。

**第三梯队（质量与可维护性）**
11. `fake-ctx.ts` 补 `setTimeout`；把第二节的 6 个缺陷各写成一条回归测试（探针已经给了可用的骨架）。
12. 面板写操作换 handler 路由（POST）；快照去掉内联 `source.text`；`elapsedMs` 用 `ended.at`。
13. 持久化串行化 + 损坏恢复；`onPersistError` 接上；清理模块级无界集合。
14. 仓库清理：删 `smoke*` / `test-results.json` / `router-worker-debug.log`，`.gitignore` 补 `tasks/`、`smoke*`；
    `debug.ts` 改为默认关闭。
15. 注释瘦身：复盘移进 `docs/`，源码留不变量。

---

## 七、一句话总结

**这份实现把论文里最关键的判断（"分工必须是结构性的"）落对了地方，领域层（store / slots / routing / report-relay /
worker-manager 的槽位账本）质量明显高于平均；问题集中在装配层 `src/index.ts`：Watchdog 双实例、Router stop 绕过
WorkerManager、Fast Path 不区分消息来源、分类时序导致守卫失效——这四个都是"接线"问题而不是"设计"问题，
但每一个都会在真实运行中造成任务被误杀、消息丢失或槽位泄漏，而且全部逃过了 277 个测试，因为 fake-ctx 与真实
Cordis 的偏差恰好掩盖了它们。修完第一梯队，这个插件的可靠性会上一个数量级。**
