# dsh-agent-orchestrator 1.0.3

> **这次必须重新安装，只重启不会生效。** 本版改的是 bundle patch（Router 预设的工具集），
> 已安装的那份 preset 还留在磁盘上，重启读的还是旧的。
>
> ```bash
> dsh plugin install dsh-agent-orchestrator@1.0.3
> ```

## 最重要的修复：Router 不再自己干活

一个真实的会话暴露了这个问题 —— 它的 preset 是对的，但 **37 次工具调用里 `router_route` 出现 0 次**：

```
read × 28    pwsh × 5    skill × 1    router_route × 0
```

因为 Router 预设里装了 `shell`（bash/pwsh）、`tool-fs`（只读）、`tool-jobs`、`skill-filesystem`、`tool-skill`。`write: false` 只限制了**写入**，却留足了把活干完所需的一切。一个能读 28 个文件、能跑命令的会话，没有理由去派发。

**这正是本插件要避免的失败模式**：分工活在提示词里，而不是结构里。提示词写着"你是 Router，只做路由"，工具却全给了它。

现在的 Router 预设只剩指令、时间、上下文压缩这几项 —— 它**只能**调用 `router_route` / `router_read` / `router_reply`。真机验证：新建任务会产出 Worker 会话，而不是在主会话里执行。

## spec §11：turn 结束却没有终态报告

> turn 结束无终态 Report → 向该 Worker 请求一次状态；仍无则 Task `failed`

之前没有实现，Worker 说完话却不报告时，任务一直 `running`，要等 Watchdog 的 5 分钟才有人管。

现在：`agent/turn-stopping` 触发时，若任务仍 `running` → 催报一次；第二次仍无 → `failed`。

不需要额外记账：终态报告会让任务**离开 `running`**，所以「turn 结束 + 状态还是 `running`」本身就等于「还没有终态报告」。

## spec §9.1：`router_reply` 带上任务

`taskId` 对普通回复可选，但 **`attention` 必须带** —— 一个无法关联到任务的问题，用户在面板上根本没法处理，所以直接拒绝而不是盲投。

## 属性测试，以及它抓到的 bug

15 条不变量，随机输入 + 固定规则（零依赖，失败的用例会打印可复现的 seed）。

它立刻发现之前的 `elapsedMs` 修复**只覆盖了 `stopped`**：`TERMINAL` 是 `['stopped']`，所以 `ready` / `blocked` / `failed` 从不设置 `ended`，已结束任务的耗时一直在涨。

现在 `ended` 记录所有"不再工作"的状态（比 `TERMINAL` 宽 —— 后者回答的是"能否复活"），复活时清除。

## 泄漏与热点

来自一份审查清单 —— 五项为真，两项测量后判定可忽略：

- **debug 日志**每行都做 `statSync` + `appendFileSync`，跑在每个事件路径上 → 改为异步 + 内存字节估算；
- **每次审批都注册 10 分钟 timer 且从不取消**；
- `ReportRelay.notified`、`Watchdog.reminded`、`Watchdog.activity`、`slowPathQueue` 只增不减 → 全部加上限或定期清理；
- `findByWorkerSession` / `findByThread` 被列为 O(n) 热点。**先测**：500 个任务时 4.95 µs，真实规模（5–20 个任务）约 0.2 µs。**没有改** —— 反向索引在 assignment 被多处改写的情况下会静默失准，用正确性风险换微秒，而一次模型调用比它慢六个数量级；
- 两处重复的辅助函数合并成一份。

**没有做**（有意）：拆分 `classifyAgent`、提取常量、简化审批监听器 —— 这些是无行为收益的重构，却有真实的回归风险。

## 验证

**316/316** 测试通过，`tsc --noEmit` 干净，两半产物都已生成。

顺带修了一个隐蔽的测试缺陷：`bundle-patch.spec.ts` 在 Windows 上因为 CRLF 而**静默跑了 0 个测试**（vitest 报 "no tests" 而不是失败）。也就是说，Router 预设里留着 `shell` 的那段时间，它自己的守卫根本没运行。已修。