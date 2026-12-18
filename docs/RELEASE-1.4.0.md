# dsh-agent-orchestrator 1.4.0

新增可选的 Markdown 流水沉淀（journal）和独立只读终审 Reviewer，并补齐 v1.3/v1.4 的稳定性与安全边界。

## 新增

- **Markdown journal（`journal`，默认关闭）**：把终态、用户回复追问的决定和（可选）审批最终结果追加到插件独占的每日 Markdown 文件；不修改用户手写日记，`progress` 不记录，写入失败不影响任务。
- **独立只读终审（`review`）**：为 `ready` 任务创建单独的 Reviewer 会话，结果写入 `task.review`，不进入主任务 `assignments`，也不改动 `latestReport` 或主任务状态。
  - `autoForTypes` 可按任务类型自动触发，也可从面板「独立终审」按钮手动触发。
  - `review_report` 提交结构化 `verdict`、`summary`、`findings`；`runId`、`model`、`heterogeneous` 由 Host 填入，不接受模型自报。
  - 审阅会话只保留只读工具 allowlist 与 `review_report`。allowlist 过滤失败、`tools.restrict` 失败或没有可用只读工具时，本次审阅 fail-closed，不注入任务说明。
  - `runId` 防止旧审阅晚到覆盖新结果；主任务被追问恢复时旧审阅自动 `stale`，旧 Reviewer 被取消。
  - `review.timeoutMs` 默认 30 分钟；超时取消 Reviewer、释放槽位并标记 `failed`。重启时未完成的审阅统一取消，恢复其只读会话身份与双根目录提示。
  - 审阅可配置与主 Worker 不同的 `modelTier`；同构或无法确认时在面板和报告中标注，不阻止审阅。
  - 面板显示终审状态、审阅模型、异构提示和 findings 列表；审阅进行中禁止删除任务。

## 修复与加固

- Journal 内容转义 HTML、反引号、Markdown 方括号和换行，避免破坏 Obsidian 日记结构。
- Worker 查询白名单会自动保留 `worker_ack` / `worker_report` / `worker_handback`。
- 审批参数预览、并发审批、五项 `align` 短结论与 Router 模型档位继续生效。
- 还包含一批路由器、会话、storage、客户端网络与生命周期问题的复审修复。

## 验证

```
tsc --noEmit     通过
vitest           44 test files / 561 tests passed
pnpm build       双端构建成功
```

仍需要 DSH `0.3.0-rc.3` 或更新的 `0.3.x`。
