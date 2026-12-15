# dsh-agent-orchestrator 1.2.1

全面适配 **DSH 0.3.0-rc.2**，并修复 1.2.0 面板重构与模型档位实现的几个真实问题。

## 适配 DSH 0.3

- **Worker 路径守卫补上 `read_image`**；`apply_patch` 的路径在 patch 文本里，现有守卫无法改写，因此 Worker 预设显式关闭 `applyPatch`（`cordis.patch.yml`），Worker 写入仍落在 `tasks/<taskId>/`。
- **`engines.dsh` 改为 `^0.3.0-rc.2`**，`engines.node` 对齐 DSH 要求（`24.22.3+` / `26.13.1+`）；所有 DSH peer 依赖升级到 `0.3.0-rc.2`，`@deepseek-ai/cordis` 升到 `^4.2.0`，`@deepseek-ai/schemastery` 升到 `^3.20.0`。
- **投影缓存改读公开 API**：标题与会话健康检查优先使用 `ctx.sessionProjections.getProjectionsFromCache(...)`（`acceptLowerFormatVersion: true`），直接读 `session_projcache` 文件仅作为 fallback。
- **归档会话改读 `ctx.workspaceRegistry.archivedSessionIds`**（零 I/O、实时），读 `workspace.json` 作为兜底。

## 修复

- **`modelTier` 真正生效且不污染全局默认模型**：新增 `modelTiers` 配置把档位映射到 `{ provider, model, reasoningEffort? }`；Worker 创建后通过 `agent.model.select(selected)` 写入会话级选择，**不再调用**会顺带 `agentDefaultModel.saveSelection(...)` 的 `sessionController.selectModel`。
- **会话健康检查**：活跃 Agent 直接判定可打开，避免新 Worker 因冷缓存 `blank: true / turns: 0` 被隐藏打开按钮；负面结果不再缓存 30 秒；健康检查失败不会长期锁死按钮。
- **单轮询前端修复**：初始 loading 不再闪烁离线；拉取失败或返回 `null` 会通知订阅方进入 offline（同时保留旧快照给徽章）；加入 `inFlight` 锁和排队刷新；轮询周期改为 2 秒并透传 `props.pollMs`（`0` 可禁用定时器）；面板写操作完成后立即刷新共享 feed。
- **`registerRemote` 补齐 `sessionOpenable`、`selectedTaskId`、`selectedTargets`**，与 HTTP 路由一致。
- 插件卸载时清理 session-health 模块缓存与记住的 Session headers；`@types/node` 升至 `^24.19.5`。

## 验证

```
tsc --noEmit     通过
vitest           469 / 469
pnpm build       双端构建成功
```

需要 DSH `0.3.0-rc.2` 或更新的 `0.3.x`。安装后请**完全重启** DSH（或重装插件）以加载新的 Host/Client bundle。
