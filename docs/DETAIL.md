# Super Agent（Router / Worker）

一个把「一次对话」拆成 **Router 会话 + 动态 Worker 会话** 的 DSH 插件。
Router 只做评估与路由，Worker 只做执行，两者的能力边界是**结构性**的，不是靠提示词约束的。

## 它做什么

- 你的每条请求先到 **Router**（主 Session）。Router 用 `router_route` 决定：
  `accept`（受理并派工）、`attach`（并入既有任务）、`stop`（停止）、`ignore`（忽略）。
- 每受理一个请求，就**动态创建一个 Worker 会话**：独立上下文、独立目录
  （`<workspace>/tasks/<taskId>`）、独立 preset。任务结束后会话作废，不复用、不排队占坑。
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

侧栏出现 **Super Agent** 入口（图标是一枚 Router 方框分出两个 Worker 方框），面板按行列出每个 Task：

- Task 状态、耗时、类型、最近一条报告摘要（过长截断并标记）；
- 待人工处理的任务单独计数（`waiting` / `blocked` / `failed` / 带 `attention` 的报告）；
- 每行三个动作：**打开 Worker 会话**、**设为追问目标**、**停止**；另有**查看原始请求**（只读，不复用停止这类写动作）；
- 任务 id 就是 Fast Path 的寻址方式：`@task-xxxx 再改一下`。

## 配置参考

| 键 | 类型 | 默认值 | 含义 |
|---|---|---|---|
| `maxWorkers` | number (1–16) | `3` | 同时运行的 Worker 会话数上限；槽位满时新 Task 保持 `pending`，有空位后自动开工 |
| `routerPreset` | string | `dsh-agent-orchestrator-router` | Router 会话使用的 preset |
| `workerPreset` | string | `dsh-agent-orchestrator-worker` | 所有 Worker 会话使用的 preset |
| `roleMap` | record | `{ general: { promptFragment: '', toolAllowList: [], modelTier: 'strong' } }` | 按任务类型的角色设置；`promptFragment` 会附加到 Worker 的系统提示 |
| `assessmentTimeoutMs` | number | `120000` | Router 评估一批消息的时间上限 |
| `retry` | object | `{ baseMs: 5000, maxMs: 300000, attempts: 3 }` | 建 Worker 会话遇到瞬时失败时的退避：5 秒起、翻倍、封顶 300 秒、最多 3 次 |

## 已知限制（v1）

- `roleMap[*].toolAllowList` 与 `modelTier` **只是配置项**：被解析、被记录，但没有被强制执行，也不做按类型的模型分级。
- 面板的 `running` / `queued` 计数**尚未接实时数据**（任务行本身是真实的）。
- **`Watchdog` 未实现**：没有对沉默 Worker 的监控，Worker 不汇报时 Task 会一直停在 `running`，直到你手动停止。
- 面板快照每 2 秒**重发每个任务的完整 `source.text`**，请求文本越长，wire 负载越大（已知问题，本版只记录不重构）。
- Client 侧的 Remote 调用通道（`/api` Connection RPC 的线格式）**未在真实 Host 上验证过**，这是本插件在真实 GUI 验证中的头号风险。
