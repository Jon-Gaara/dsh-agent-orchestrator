# dsh-agent-orchestrator 1.5.2

修复任务移除归档、执行器会话内停止语义和工具作用域解析相关问题。

## 修复

- **移除/清理任务时归档关联会话**：新增 `archiveOnRemove`（默认 `true`）。从面板移除或清理任务时，会尽力归档该任务的 Worker 会话和终审会话；不会归档 Router 会话或被其他任务引用的会话。归档失败只记日志，不阻止任务移除。
- **执行器会话内手动停止改为可恢复的 `blocked`**：在 Worker 会话里点停止，不再把任务标成终态 `stopped`，而是写入 `blocked` 报告、释放槽位、清理待投递消息和排队状态，并通知 Router。用户仍可通过 `@taskId`、面板「设为追问目标」或直接输入继续恢复；面板的「停止」仍保持终态停止。
- **工具作用域解析修复**：Reviewer 只读 allowlist 现在通过 agent scope 查询预设提供的工具（`read`、`glob`、`grep`、`read_image` 等）；Worker 文件工具路径守卫同样支持带 scope 的查询，并在可用时回退到 agent 自带的工具表。
- **文档与提示词同步**：说明 Fast Path 是显式复用而不是按提示词相似度自动合并；补充 `archiveOnRemove`；更新 Router 对执行器手动中断的说明。

## 验证

```
tsc --noEmit     通过
vitest           49 test files / 619 tests passed
pnpm build       双端构建成功
```
