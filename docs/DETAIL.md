# Super Agent（Router / Worker）

一个把「一次对话」拆成 **Router 会话 + 动态 Worker 会话** 的 DSH 插件。
Router 只做评估与路由，Worker 只做执行，两者的能力边界是**结构性**的，不是靠提示词约束的。

## 它做什么

- 你的每条请求先到 **Router**（主 Session）。Router 用 `router_route` 决定：
  `accept`（受理并派工）、`attach`（并入既有任务）、`stop`（停止）、`ignore`（忽略）。
- 每受理一个请求，就**动态创建一个 Worker 会话**：独立上下文、独立目录
  （`<tasks>/tasks/<taskId>`，`<tasks>` 是该任务所属 Router 的工作区根目录）、独立 preset。
- **会话保留并可复用**：`ready` / `blocked` / `failed` 的任务都保留 Worker 会话，后续追问
  （Fast Path 或 `attach`）会唤醒**同一个**会话接着干。只有人工停止（`stopped`）是不可复活的终态。
- **多个 Router 会话可以同时在线**：每个 Router 独立归属自己的任务与追问目标，报告按归属精准回传；
  `maxWorkers` 并发池是全局共享的。
- Worker 用 `worker_report` 结构化汇报；报告先落库，再以**一条**结构化消息注入
  Router 会话——Router 是「自己收到」的，不是轮询出来的。
- 带 `@<taskId>` 的消息走 **Fast Path**：直达该 Worker 的收件箱，Router 模型不参与推理。

## 为什么必须是结构性的分工

本插件的设计依据来自一篇公开文章的实测结论（记录于 `research/FINDINGS.md` §7）：

> 单 Session + Subagent 工具的方案，在中性提示下 **5 次运行 0 次委派**；
> 即便把提示改成「优先委派」，也只有 4/5，且留下不稳定的耗时长尾。
> 结论是：**分工必须是结构性的，不能靠提示词激励。**

也就是说，「让一个会话自己去决定要不要开子会话」在实践上等于不委派。所以本插件反过来做：

| | Router | Worker |
|---|---|---|
| 文件写入 | preset 里 `write: false` / `edit: false`，根本没有写文件能力 | 有 |
| 技术调查 | 不做（prompt 明确禁止） | 做 |
| 与人对话 | 做 | 不能（没有提问/呈现类工具） |
| 工具面 | `router_route` / `router_read` / `router_reply` | `worker_ack` / `worker_report` / `worker_handback` |

工具面是**按 preset 结构性裁剪**的（`tools.restrict({ deny })` 打在每个 Agent 自己的
`agent.ctx` 上），而不是靠提示词劝模型别做。Router 想写文件也没有工具可写。

## 面板

侧栏出现 **Super Agent** 入口（图标是一枚 Router 方框分出两个 Worker 方框）。

**顶栏**：桌面通知开关（任务结束或需要人介入时弹窗，默认关闭）与「清理无效任务」
（只在存在"已结束且会话打不开"的任务时出现）。副标题末尾是客户端版本标记（如 `· b12`）——
重装后刷新浏览器即可确认加载的是新包。

**槽位可视化**：`运行中` 指标下方画出并发占用。`maxWorkers ≤ 8` 是分段格（数得清占了几个），
`> 8` 是连续条（看占比）。Host 还没报容量时**什么都不画**，而不是画一个 0/0 的条。

**四个互斥筛选 Tab**（各自带计数）：`全部` / `待处理` / `进行中` / `已结束`。划分只问一个问题 ——
这个任务能不能不靠人自己往下走。`待处理` 包含 `waiting`、`blocked`、`failed`、带 `attention`
提问的、以及卡在工具审批的；`stopped` 被硬排除在外（停下是人的动作，不是"在等人"）。

**卡片**：主标题是原始请求首行前 40 字符（与侧栏 Worker 会话名一致）；任务 id 在次要行，
点击图标可复制；Worker 会话 id 收在「打开 Worker 会话」的悬停提示里。

**两个横幅**：待工具审批时卡片顶部出现琥珀色横幅，**可以直接批准 / 拒绝**（点击后本地立即锁定，
防止在轮询间隔里连点）；Worker 用 `attention` 提出问题时，横幅展示问题原文，若摘要与问题
一字不差则省略摘要。

**动作按状态出现**，不可执行的**直接不渲染**而不是置灰：设为/取消追问目标、打开 Worker 会话、
查看原始请求、完整报告（两个抽屉都能点右上角「收起」关闭）、停止、移除。

任务 id 就是 Fast Path 的寻址方式：`@task-xxxx 再改一下`。

## 配置参考

| 键 | 类型 | 默认值 | 含义 |
|---|---|---|---|
| `maxWorkers` | number (1–16) | `3` | 同时运行的 Worker 会话数上限；槽位满时新 Task 保持 `pending`，有空位后自动开工 |
| `routerPreset` | string | `dsh-agent-orchestrator-router` | Router 会话使用的 preset |
| `workerPreset` | string | `dsh-agent-orchestrator-worker` | 所有 Worker 会话使用的 preset |
| `roleMap` | record | `{ general: { promptFragment: '', toolAllowList: [], modelTier: 'strong' } }` | 按任务类型的角色设置：`promptFragment` 附加到 Worker 系统提示，`toolAllowList` 会**真正**用 `tools.restrict({ allow })` 收窄该 Worker 的工具面（空数组表示不额外限制），`modelTier` 选择 `modelTiers` 中的模型档位 |
| `modelTiers` | record | `{}` | 把档位名映射到 `{ provider, model, reasoningEffort? }`；通过 `sessionController.selectModel` 在创建 Worker 会话后应用。未配置则该档位不生效 |
| `retry` | object | `{ baseMs: 5000, maxMs: 300000, attempts: 3 }` | 建 Worker 会话遇到瞬时失败时的退避：5 秒起、翻倍、封顶 300 秒、最多 3 次 |
| `watchdog.enabled` | boolean | `true` | 是否启用看门狗（静默恢复 / 无响应判定 / 排队提醒） |
| `watchdog.sweepMs` | number | `60000` | 巡检间隔，最小 1000ms |
| `watchdog.silenceMs` | number | `900000` | Worker 静默多久判定为卡死，最小 60000ms |
| `watchdog.noResponseMs` | number | `300000` | 无任何响应多久判定为卡死，最小 30000ms |
| `watchdog.queueRemindMs` | number | `1800000` | 任务排队超过多久给 Router 一次性提醒，最小 60000ms |
| `relay.enabled` | boolean | `true` | 是否启用报告通知的重试投递 |
| `relay.delaysMs` | number[] | `[1000, 5000, 30000, 300000]` | 每次重试前的等待序列 |
| `relay.maxAttempts` | number | `10` | 最多投递尝试次数 |

## 已知限制

- **shell 写入不受路径守卫约束**：守卫包装的是文件类工具，Worker 用 shell 命令写文件可以绕过。
- **多工作区任务目录归属**：任务目录建在**该任务所属 Router** 的工作区根下；比 `routerSessionId`
  字段更早创建的历史任务没有归属信息，回退到最近活跃的 Router。
- **面板用轮询，未用 SSE**：整个客户端只有一个 2 秒定时器（徽章与面板共用同一个 feed）。
- **报告通知队列在内存**：重启后尚未投递的通知会丢（报告本身已落库，不丢状态）。
