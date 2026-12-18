# dsh-agent-orchestrator 1.5.0

新增确定性脚本触发器、匿名 HMAC Webhook，以及专注模式下的 P0/P1 分级通知与持久化汇总。

## 新增

- **确定性脚本触发器（`triggers.scripts`）**
  - 通过 DSH `ctx.subprocess` 执行静态 `command` / `args`，不经过 shell；未挂载 `subprocess` 服务时 fail-closed。
  - 支持毫秒间隔或本地时区 5 段 cron；`timeoutMs`、冷却时间、退出码与空输出短路。
  - stdout 内容指纹未变化时不唤醒模型；成功投递后才更新指纹。
  - 支持显式 `routerSessionId` 或唯一匹配的 `workspace`；Router 离线时可持久化排队（默认 24 小时 TTL），匹配到多个 Router 时拒绝猜测。
- **匿名 Webhook（`triggers.webhook`）**
  - 独立端点 `POST /api/dsh-agent-orchestrator/trigger`，`auth: 'anonymous'` 由插件自行做机器鉴权。
  - 未配置 `secret` 时返回 503；默认校验以 `timestamp + idempotency key + raw body` 为载荷的 HMAC-SHA256（可选 Bearer）。
  - `X-Timestamp` 防重放窗口、持久化幂等键、请求体大小限制、速率限制与触发器白名单。
- **专注模式（`quiet`）**
  - P0（待审批、`waiting` / `blocked` / `failed`、带 `attention` 或 `actionNeeded.required` 的报告）即时通知；P1 的常规 `ready` 报告按 Router 分桶暂存。
  - 汇总桶持久化到 `digest-buffer-v1`；支持定时汇总、面板「立即汇总」和关闭专注模式时一次性推送 `[Focus Digest]`，成功投递后才提交终态去重。
  - 面板新增专注模式开关、立即汇总按钮和触发/日志状态条；桌面通知覆盖 `waiting` 与新审批，并在专注模式下抑制 P1 弹窗。

## 兼容性

- 默认关闭专注模式、脚本触发器和 Webhook，不需要修改既有任务数据；继续兼容 `1.4.0` 的配置与 `tasks-v1`。
- 需要 DSH `0.3.0-rc.3` 或更新的 `0.3.x`。

## 验证

```
tsc --noEmit     通过
vitest           47 test files / 586 tests passed
pnpm build       双端构建成功
```
