# dsh-agent-orchestrator 1.1.0

> **必须重新安装才生效。** 本版改了 bundle patch（Router 预设的工具集）和客户端 bundle，
> 只重启不会更新已安装的那份。
>
> ```bash
> dsh plugin install dsh-agent-orchestrator@1.1.0
> ```

这一版几乎全部来自在真机上跑出来的问题。每一条都有一个具体的失败场景撑着，而不是"顺手优化"。

## 最重要的：Router 不再自己干活

一个真实会话的 preset 是对的，但 **37 次工具调用里 `router_route` 出现 0 次** —— 它自己把活干完了：

```
read × 28    pwsh × 5    skill × 1    router_route × 0
```

Router 预设里装了 `shell`、`tool-fs`（只读）、`tool-jobs`、`skill`。`write: false` 只限制了**写入**，却留足了把活干完所需的一切。

**这正是本插件要避免的失败模式**：分工活在提示词里，而不是结构里。

现在 Router 预设只剩指令、时间、上下文压缩 —— 它**只能**调 `router_route` / `router_read` / `router_reply`。

## 会话链接：三个连续的坑

**任务指向一个不存在的会话**，而那个会话其实一直在磁盘上：

1. **竞态**：Worker 会话创建成功，你恰好在那一刻停止任务。取消只是中断 turn，**不删除会话**，而任务把它丢掉了。现在两处都会记录真实存在的会话（标 `ended`，面板仍可打开，但不会往里投递）。
2. **恢复匹配**：重启恢复靠 cwd 里的 `tasks/<taskId>` 找会话 —— 但 Worker 会话的 cwd 早已改成工作区根（为了侧栏分组），**这条规则对新会话永不命中**。现在也读会话标题。
3. **标题读不到**：会话 header **不含标题**（`sessionPersistence.list()` 只给日志第一行），标题在投影缓存里。补上之后才真正修好。

## 归档的会话不再被当作"可打开"

归档的会话**仍在会话列表里**，日志完整、投影健康，所以之前的检查全部放行 —— 打开却是空白页，因为 GUI 不加载归档记录。

归档标记是**全局**的，在 `workspace.json` → `global.archivedSessionIds`，现在检查它，且排在投影之前。

## 对话里不再出现协议

原来 Worker 报告和 `router_reply` 都是往 Router 会话注入 **JSON 信封**，你能直接在对话里看到：

```json
{"type":"worker-report","taskId":"…","report":{…}}
```

现在：

- **`router_reply` 不再注入**（内容已在工具结果里；注入只会让 Router 再回复自己一次，那两条重复的"无需额外操作"就是这么来的）
- **Worker 报告是一行**：`[Worker] task-xxx · ready — 用 router_read 查看详情…`
- **`progress` 完全不通知**（spec 本来就要求"保持内部"）

## 可选桌面通知

不想要任何对话内的提示？面板顶部有「任务结束时通知」开关，**默认关闭**。

开启后，任务进入 `ready` / `blocked` / `failed` 时弹系统通知 —— **Router 会话一个字都不会多**。它挂在共享数据流上，面板关着也生效。

## spec 缺口补齐

- **§11**：Worker 的 turn 结束却没有终态报告 → 催一次，仍无 → `failed`
- **§9.1**：`router_reply` 带 `taskId`，`attention` 必须带

## 可靠性

- **debug 日志不再是同步 IO**（原来每行都 `statSync` + `appendFileSync`，跑在每个事件路径上）
- **审批的 10 分钟 timer 会被取消**（原来答完也不取消）
- 四个只增不减的容器加上限
- Watchdog 判定 block 时会把 assignment 标 `ended`（保留会话 id）
- `elapsedMs` 对 `ready`/`blocked`/`failed` 也停止增长（属性测试抓到的：`TERMINAL` 只含 `stopped`）

## 属性测试

15 条不变量，随机输入 + 固定规则。零依赖（自写种子化生成器，失败会打印可复现的 seed）。

**它抓到的第一个 bug 就是上面那条 `elapsedMs`。**

## 验证

**356/356** 测试通过，`tsc --noEmit` 干净，两半产物都已生成。

## 已知限制（诚实列出）

- `modelTier` 仍未生效（会话创建接口没有模型参数，代码里标注为 RESERVED）
- Worker 用 shell 写文件会绕过路径守卫
- **归档的会话打开是空白页**（DSH 不加载归档记录）—— 面板现在会据此禁用按钮，但无法让归档会话有内容
- **"数据完整但渲染空白"无法自动检测**：`uiWorkspace` 只暴露 `openSession`，不返回渲染结果。这一版试过用 DOM 观察，**失败了**（打开失败时 DSH 保留上一个会话的内容，选择器因此判"渲染正常"），已回退并留下注释说明原因