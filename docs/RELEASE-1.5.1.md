# dsh-agent-orchestrator 1.5.1

修复审批界面残留、Worker 会话内直接输入和会话内停止同步相关的问题。

## 修复

- **审批界面同步**：Super Agent 面板完成批准/拒绝或超时结算后，会中止下游审批监听器的信号，收起原生会话里的等待审批卡片；不会中止工具调用自身的信号。保留原生监听器先答、pre-aborted 与 caller-cancel 路径。
- **Worker 会话内直接输入**：在已绑定任务的 Worker 会话输入框直接追加消息时，插件按 `TaskCoordinator` 生命周期自动纳入（必要时占槽/排队、恢复任务、清理终态去重、使旧终审失效、写 journal 并通知 Router）。未绑定任务、已停止任务、被更新会话替代的旧会话和只读 Reviewer 会话会被拦截并通知 Router。
- **满槽行为**：槽位全满时文本消息可以排队；附件/非文本内容不会因无法排队而被静默丢弃。`worker_report` 的注入消息不会被误当成人工直连输入。
- **会话内停止同步**：用户在执行器或终审会话中点击停止时，同步停止 Task 或取消终审、释放槽位并通知 Router；插件自己发起的取消（Watchdog 等）不会被误判为用户操作。
- **生命周期边界**：用户停止后清理过期催报提示；已中止的 turn 不再触发 turn-stopping 催报；新增更稳妥的请求 ID 与取消标记 LRU。
- 更新 README 和 Router 提示词，说明直接输入拦截与停止同步行为。

## 验证

```
tsc --noEmit     通过
vitest           48 test files / 610 tests passed
pnpm build       双端构建成功
```
