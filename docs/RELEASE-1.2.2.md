# dsh-agent-orchestrator 1.2.2

修复 1.2.1 复审发现的一个真实运行时问题，并补齐几个边界行为。

同时对齐 **DSH 0.3.0-rc.3**：`engines.dsh`、peers 与开发依赖均升至 rc.3；
`@deepseek-ai/cordis` 4.2.1、`@deepseek-ai/schemastery` 3.20.1。rc.3 升级指南只涉及内置
Chat 预设与 Computer use，不触及本插件的自定义预设和面板接口。

## 修复

- **`modelTiers` 在真实 Cordis 下生效**：`SessionBridge.selectModel` 之前直接读取未在 `inject` 中声明的 `ctx.llm`，Cordis 4.2.0 会抛出 `cannot get property "llm" without inject`，随后被 WorkerManager 的 catch 静默回退到预设模型。现在优先通过 `ctx.get('llm')` 读取（仅测试 stub 无 `get` 时回退属性读取），并在插件 `inject` 中声明 `llm`；`modelTiers` 会真正通过 `agent.model.select` 应用。
- **归档检查提前到正面缓存之前**：`sessionHealth` 先查 `workspaceRegistry.archivedSessionIds`（零 I/O），刚归档的会话不会继续显示 30 秒的旧「可打开」按钮。
- **同步 void 回调也能触发写后刷新**：`deleteTask` / `pruneUnopenable` / `answerApproval` 改为先判断 prop 是否存在，再调用并刷新；不再因为回调返回 `undefined` 而漏刷新。
- **先订阅后配置的首次拉取**：`task-feed` 在 loader 未设置时不会创建空定时器；`configureTaskFeed` / `setTaskFeedLoader` 在已有订阅者时立即触发首次拉取并对齐轮询周期。
- **面板写操作改为 POST + JSON body**：`stopTask`、`deleteTask`、`answerApproval`、`pruneUnopenable` 等写操作不再能从 GET query 触发；客户端 `callRemote` 按读写选择 GET/POST，路由对 GET 写操作返回 405。读操作仍走 GET。
- **`clientModules` 探测改用 `ctx.get('clientModules')`**：避免 Cordis 4.2 直接读取未声明服务属性时反复留下 `client: bundle path probe threw` 日志噪声。
- 依赖与开发环境对齐到 DSH 0.3.0-rc.3（含 `cordis@4.2.1`、`schemastery@3.20.1`），本地 typecheck/tests 现在直接面对当前运行版本。

## 验证

```
tsc --noEmit     通过
vitest           478 / 478
pnpm build       双端构建成功
```

需要 DSH `0.3.0-rc.3` 或更新的 `0.3.x`。
