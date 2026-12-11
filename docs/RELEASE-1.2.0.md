# dsh-agent-orchestrator 1.2.0

The panel is a console now, and the three postponed items are done.

## 面板改版

六轮推进，每一轮都能独立构建、独立测试、独立回滚。

**顶栏**：图标 + 标题 + 副标题（`Router / Worker 任务控制台 · b12`），右侧是图标按钮而不是下划线一段控件。

**槽位条**：`1–8` 个 Worker 时画分段格，一眼数得清占了几个；`> 8` 退化为连续条看占比；Host 还没报容量时**什么都不画** —— `EMPTY_SNAPSHOT` 的 `maxWorkers` 是 0，否则首屏就是 `0/0` 和 `NaN%`。

**卡片**：左侧 3px 状态细条、`running` 的圆点呼吸（`prefers-reduced-motion` 下不动）、**主标题是任务的人类可读名字**而不是 `task-ff34af0fe1`，id 降到次要行 + 复制按钮。

**两个横幅**：
- 待审批 —— 琥珀色、工具名等宽、批准实心 / 拒绝红色描边，**点击后按钮立即禁用**（面板 2 秒轮询，横幅会比点击多活一拍，不禁用就会连点）
- `waiting` 提问 —— 展示问题原文；**当摘要与问题一字不差时省略摘要**

**四个互斥筛选 Tab**：待处理 / 进行中 / 已结束 / 全部，带实时计数。划分只问一个问题 —— 这个任务能不能不靠人自己往下走。`stopped` 硬排除在「待处理」外：停下是人的动作，不是"在等人"。

**抽屉可关**：原文和完整报告都能展开、也能收起。以前 `viewSource` 只能开 —— 打开的内容会一直留在屏幕上。

**追问目标可取消**：`selectTarget` 端到端接受 `undefined`。能设不能撤的状态最终一定会误伤。

**无效操作缺席而非禁用**：一条停止的任务以前有 4 个灰按钮 + 1 个能点的，而解释原因的文字挂在一个点不了的控件上。现在只给此刻真能做的事。

## 三项推迟的工作

**1. 多工作区的任务目录**

`resolveWorkspaceRoot(task)` 按 `task.routerSessionId` 查 `sessionCwd`。以前只读兼容 id，两个工作区同开时，A 的任务目录会建到 B 下面。回退顺序：任务自己的 Router → 兼容 id → `workingDirectory.defaultDirectory`。

比预估简单 —— `sessionCwd` 本来就是异步的。

**2. 拆分 `src/index.ts`：1219 → 857 行**

| 文件 | 行数 | 内容 |
|---|---|---|
| `host/agent-classifier.ts` | 292 | 预设解析、工具裁剪、重试的 allow list 与路径守卫、prompt 注册 |
| `host/approval-bridge.ts` | 121 | 审批账本、答案通道、与原生 answerer 竞速、10 分钟超时 |
| `host/recovery.ts` | 124 | 会话重连与启动对账 |
| `host/dsh-adapter.ts` | 63 | **唯一**触碰 `ctx.setTimeout` / `ctx.on` 这类无法 `inject` 的宿主 API 的地方 |

adapter 是这次拆分的真正目的：DSH 接口变化时改一个文件，而不是全局搜索 cast。

**3. 客户端只有一个轮询**

`PanelContainer` 现在是 `task-feed` 的订阅者，客户端只剩一个 `setInterval`。

```
之前：徽章 5s + 面板 2s = 0.7 请求/秒
现在：一个 2s 定时器      = 0.5 请求/秒
```

更快且更省。feed 采用面板的 2 秒节奏而不是徽章的 5 秒 —— 面板不该比徽章慢整整一拍。

## 修掉的真机问题

- 卡片高亮只认一个 Router：非 primary Router 武装的任务，**按钮高亮而卡片不高亮**
- `needsHuman` 没排除 `stopped`：一个停止的任务会同时出现在「待处理」和「已结束」
- 「完整报告」抽屉关不掉：源码抽屉有守卫，报告抽屉漏了
- 多 Router 下取消目标会清错会话：`undefined` 落到 `lastActive`，取消了 B 而 A 还亮着
- 「清理无效任务」的计数随筛选跳动
- `class` 而不是 `className`：每个图标都静默丢了样式钩子
- 归档会话仍被当成可打开（打开是空白页）

## 已知限制（未变）

- **`modelTier` 是惰性的**：本版没有按角色选模型。
- **shell 写入不受路径守卫约束**：守卫包装的是 fs 工具，不拦截 `bash`。
- **判断不了"数据完整但渲染空白"**：归档会话现在被正确禁用，但另一种空白页无法检测。
- **入口仍然是单进程的单一插件**：没有为多进程或远程宿主设计。

## 升级

```bash
dsh plugin install dsh-agent-orchestrator@1.2.0
```

**必须重装，不能只重启**：预设的工具集和客户端 bundle 都变了。

装完刷新浏览器，顶栏副标题末尾应该是 `· b12`。

## 验证

```
tsc --noEmit     0 错误
Vitest           444 / 444
构建              双端成功
```

本版新增 50 个测试：面板投影、槽位条三形态、两个横幅、筛选互斥（含"三个 Tab 计数之和等于总数"）、抽屉开关、多工作区目录、双 Router 工具权限。