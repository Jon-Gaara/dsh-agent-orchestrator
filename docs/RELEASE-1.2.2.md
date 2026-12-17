# dsh-agent-orchestrator 1.2.2

修复 1.2.1 复审发现的一个真实运行时问题，并补齐几个边界行为。

## 修复

- **`modelTiers` 在真实 Cordis 下生效**：`SessionBridge.selectModel` 之前直接读取未在 `inject` 中声明的 `ctx.llm`，Cordis 4.2.0 会抛出 `cannot get property "llm" without inject`，随后被 WorkerManager 的 catch 静默回退到预设模型。现在优先通过 `ctx.get('llm')` 读取（仅测试 stub 无 `get` 时回退属性读取），并在插件 `inject` 中声明 `llm`；`modelTiers` 会真正通过 `agent.model.select` 应用。
- **归档检查提前到正面缓存之前**：`sessionHealth` 先查 `workspaceRegistry.archivedSessionIds`（零 I/O），刚归档的会话不会继续显示 30 秒的旧「可打开」按钮。
- **同步 void 回调也能触发写后刷新**：`deleteTask` / `pruneUnopenable` / `answerApproval` 改为先判断 prop 是否存在，再调用并刷新；不再因为回调返回 `undefined` 而漏刷新。
- **先订阅后配置的首次拉取**：`task-feed` 在 loader 未设置时不会创建空定时器；`configureTaskFeed` / `setTaskFeedLoader` 在已有订阅者时立即触发首次拉取并对齐轮询周期。

## 验证

```
tsc --noEmit     通过
vitest           473 / 473
pnpm build       双端构建成功
```

需要 DSH `0.3.0-rc.2` 或更新的 `0.3.x`。
