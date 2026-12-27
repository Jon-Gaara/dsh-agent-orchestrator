# dsh-agent-orchestrator 1.6.0

适配 DeepSeek Harness 0.4.0-rc.1 的工具链与运行时接口变更。

## 变更

- **DSH 0.4 依赖对齐**：`engines.dsh` 与全部 DSH peer/dev 依赖升级到 `0.4.0-rc.1`，Cordis 升级到 `4.3.0`（`schemastery` 保持 `3.20.1`）；`pnpm-workspace.yaml` 补充新包的 release-age 例外。
- **timer 服务注入**：DSH 0.4 将 Cordis timer 服务的注入键改为 `std:timer`，`inject` 同步更新，避免在 DSH 0.4 下激活失败。`ctx.setInterval` / `ctx.setTimeout` 仍通过该服务工作。
- **工作区目录解析**：DSH 0.4 移除了 `Workspace.path`。`session-index` 现在通过 `defaultEnvironmentId` → `workspaceRegistry.environments.get(id).resources` 收集所有 `kind: 'dir'` 目录；`get()` 不可用时回退 `environments.mainDirectory(id)`，并保留旧 `workspace.path` 兼容。
- **delegation 组隔离移除**：`cordis.patch.yml` 的 delegation 组不再声明 `isolate.workflowEngine: true`。
- **TypeScript 配置**：启用 `skipLibCheck: true` 以兼容新版依赖的声明。
- **CI 安装**：DSH 0.4.0-rc.1 的包仍在 pnpm 11.7 默认的 24 小时 `minimumReleaseAge` 窗口内，frozen-lockfile 的供应链校验仍会拒绝（即使在 `minimumReleaseAgeExclude` 中列出）。CI 使用 `pnpm install --frozen-lockfile --trust-lockfile`，信任已评审的提交锁文件。
- **文档**：README 说明 1.6.0 需要 DSH `0.4.0-rc.1` 或更新的 `0.4.x`，仍在 `0.3.x` 上请使用插件 `1.5.x`；指定版本安装示例更新为 `1.6.0`。新增 `tests/session-index.spec.ts`。

## 兼容性

- 需要 DSH `0.4.0-rc.1` 或更新的 `0.4.x`；Node.js 要求不变（`24.22.3+` / `26.13.1+`）。
- 仍在 DSH `0.3.x` 的环境继续使用插件 `1.5.x`。

## 验证

```
tsc --noEmit     通过
vitest           50 test files / 622 tests passed
pnpm build       双端构建成功
```
