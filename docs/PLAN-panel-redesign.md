# 面板改版 · 实施计划（定稿）

来源方案：`panel_redesign_plan.md`。本文档是**评审结论 + 九轮决策 + 分阶段计划**。

每个决策都标了它是谁定的、依据是什么。裁决过的边界不留在实施时再猜。

---

## 一、方案中**准确**的判断（照做）

| 断言 | 核实 |
|---|---|
| `<li>` 卡片高亮漏用 `selectedIds` | **确认**。`panel.tsx:383` 是 `props.selectedTaskId === task.id` —— 多 Router 时非 primary 的任务不高亮 |
| `b8` 是裸露的可见文本 | **确认** |
| `PanelTask` 没有 attention 字段 | **确认**。只有 `Report.attention`，面板拿不到问题原文 |
| `task.truncated` 存在 | **确认** |
| 32 条 panel 测试，3 条依赖"禁用按钮可见" | **确认**：`:147`、`:219`、`:245` |
| 已全面使用 `--dsw-alias-*` token | **确认**：69 处 |

## 二、方案中**会卡住**的三处（已裁决）

### 1. `selectTarget('')` 清除目标 —— 不可行，改为 `undefined`

`setSelectedTarget` 只把 `undefined` 当清除；`''` 会被存成一个任务 id 存进去，之后 Fast Path 拿它查不到、静默落回 Slow Path。

**改为**：`actions.selectTarget: (taskId: string | undefined)`，端到端放宽（`client.ts` → `selectTargetForOwnTask` → `setSelectedTarget`）。

### 2. `b8` 不放进 tooltip

那段代码自己的注释：*"Without it a stale bundle is indistinguishable from a broken transport"*。上一轮正是靠 b2→b3→b8 判断"装没装上新版"。移进 tooltip 等于看不见。

**定稿摆法**（用户定）：放在**顶栏副标题行末尾**，永远在首屏、不随列表滚动消失：

```
Router / Worker 任务控制台 · b9
```

样式：保留 `.dsrw-build`，等宽字体 **10.5px**、`opacity: .45`，hover 时 `.85`，保留 `title="client bundle revision"`。

### 3. 标题截断统一 **40**

`WorkerManager.sessionTitleFor` 是 40，方案说 60 却称"同逻辑"。

**定稿**（用户定）：抽 `shortTitle(text, max)` 到 `src/core/`，`sessionTitleFor` 与 `panelTask` 共用，**max = 40**。理由：40 字符（中文 20–40 字）既适合窄侧栏，在卡片上作主标题也够辨认；长内容可点「原文」展开。

---

## 三、九轮决策

| # | 决策 | 依据 |
|---|---|---|
| **Q1** | **彻底降噪**：按状态隐藏无效按钮，同步改 3 条旧测试 | 保留禁用态只是把噪音变淡；"测试变红=改错了"这个信号比保住 3 条过时断言更有价值 |
| **Q2** | `b8` 副标题行末尾、10.5px、opacity .45 | 见第二节第 2 点 |
| **Q3** | 截断统一 40 + 共享 `shortTitle` | 见第二节第 3 点 |
| **Q4** | **支持取消追问目标**（签名放宽 `string \| undefined`） | 能设不能撤的状态最终会误伤 —— 和"标记失效不可撤销"同一类问题 |
| **Q5** | `filter` **刷新即重置**，不做持久化 | 默认「全部」最不容易让人误以为任务丢了 |
| **Q6** | 4 Tab 按"能否自己继续"互斥划分，**且 `stopped` 强制归「已结束」** | 见下 |
| **Q7** | 审批**不二次确认**，但按钮点击后**本地立即禁用** | 见下 |
| **Q8** | `≤8` 分段格，`>8` 连续条，**`maxWorkers <= 0` 不画条** | 见下 |
| **Q9** | 横幅与摘要并存，**内容相同时省略摘要** | 见下 |

### Q6 的 Tab 定义（互斥，有优先级）

| Tab | 包含 |
|---|---|
| 待处理 | `needsHuman` 为真，**且 state 不是 `stopped`** |
| 进行中 | `running`、`pending` |
| 已结束 | 其余（含全部 `stopped`） |
| 全部 | 并集 |

**`stopped` 必须硬排除**：`needsHuman` 当前的实现是

```ts
task.state === 'waiting' || task.state === 'blocked' || task.state === 'failed'
  || task.latestReport?.attention !== undefined
```

一个 `waiting`（带 attention）的任务被人工 stop 后，`attention` 仍留在 `latestReport` 里 → 它同时被算进「待处理」和「已结束」。修法是在 `needsHuman` **顶部**加 `if (task.state === 'stopped') return false`。

**注意**：这会让顶部「待人工决定」的计数也变小 —— 那是**正确的**，停止的任务不需要人。

### Q7 的防抖

面板每 2s 轮询，点完「批准」横幅不会立刻消失，用户容易以为没点上而连点。

**做法**：点击后把该行的批准/拒绝**本地置 disabled**（或显示处理中态），等下一次 snapshot 回来横幅自然消失。这是纯客户端状态，不进 Host。

### Q8 的槽位条

`maxWorkers` 范围 `1–16`，默认 `3`。

- **`1 ≤ maxWorkers ≤ 8`**：分段格，一眼数得清占了几个、剩几个；
- **`maxWorkers > 8`**：连续细进度条，宽度 `Math.min(100, (running / maxWorkers) * 100)%`；
- **`maxWorkers <= 0`**（`EMPTY_SNAPSHOT` 初始值就是 0）：**不画条或画空底轨**，避免 `0/0` 得到 `NaN%`。

### Q9 的重复兜底

若 `task.summary?.trim() === task.attentionQuestion?.trim()`（Worker 报 `waiting` 时经常把同一句话写进两个字段），**省略摘要行**；内容不同则「完整横幅 + 单行摘要」并存。

`worker_report` 的 schema 里这两个字段是独立的，所以这个重复是模型行为而非结构保证 —— 防御成本 1 行。

---

## 四、领域模型：状态属于谁

改版最容易出错的地方是**把视图状态塞进投影**。

| 状态 | 归属 | 生命周期 |
|---|---|---|
| `title`、`attentionQuestion` | **Host**（`makeSnapshot` 计算） | 随任务持久，所有客户端一致 |
| `selectedTargets` | **Host**（`RouterRegistry`） | 权威；客户端只镜像 |
| `filter`、`openSources`、`openReports`、审批点击后的 pending 态 | **客户端** | 刷新即重置，不入快照 |
| `selectedIds` | **客户端派生** | 从 `snapshot.selectedTargets` + `selectedTaskId` 算 |
| `visibleTasks` | **客户端派生** | `orderTasks` 后按 `filter` 过滤，**排序保留** |

术语见 `GLOSSARY.md`。特别注意**Target / Highlight / Filter 是三个不同的东西**：

- **Target** 是投递目的地（Host 状态，下一条消息去哪）；
- **Highlight** 是"它是某个 Target"的绘制（派生）；
- **Filter** 是"此刻想看什么"（视图状态）。

---

## 五、分阶段实施

六阶段 + 一个前置。每个阶段独立可构建、可测试、可回滚。

### P0 · 投影与文案（最小增量）

- `PanelTask` 加 `title?: string`、`attentionQuestion?: string`
- `panelTask()` 填充：`title = shortTitle(task.source.text, 40)`；`attentionQuestion` 取 `latestReport.attention.question`（非字符串或空则不带）
- 抽 `shortTitle` 到 `src/core/`，`WorkerManager.sessionTitleFor` 改用
- `locale/{zh,en}.json` 补 15 个 key
- **新增**：`needsHuman` 顶部 `if (task.state === 'stopped') return false`（Q6）
- **新增**：locale 对称性校验测试（后续每阶段都在保护下改）

**验收**：tsc + 新测试（title 截断、stopped 不计入 needsHuman、双语文案对称）。

### P1 · 高亮 Bug（**独立一个提交**）+ 图标 + 顶栏

- `panel.tsx:383` 的 `props.selectedTaskId` → `selectedIds.has(task.id)`。**单独提交**：这是真实 bug，和改版无关，混在一起会让 review 分不清哪行是修 bug
- 新增 `client/icons.ts`（11 个内联 SVG，`aria-hidden`，零依赖）
- 顶栏：图标徽章 + 标题 + 副标题（**`b9` 在副标题行末尾**，见第二节）
- 通知按钮：原生 checkbox → 带 `IconBell` + 状态点的图标按钮，保留 `blocked` 禁用与 tooltip，补 `role="switch"` / `aria-checked`

**验收**：tsc + 32 条 panel 测试全绿（此阶段不动操作栏）。

### P2 · 指标条 + 卡片骨架

- `dsrw-stats`：保留现有文本（`运行中: X / Y` 等，测试依赖），下方加槽位条（**含 Q8 的三种形态与除零边界**）
- 卡片：左侧状态细条、状态圆点（`running` 呼吸）、**主标题优先 `task.title`**、右侧状态 pill + 耗时
- 第二行：`task.id` + 复制图标 + `type` + 选中胶囊；`workerSessionId` 移进"打开会话"的 tooltip

**验收**：tsc + 新增"标题优先 `title`、无则回退 `id`"；`maxWorkers: 0` 不产生 `NaN`。

### P3 · 横幅

- 待审批横幅：`IconWarn` + `task.awaitingApproval: tool` + 批准/拒绝（复用 `answerApproval`），**点击后本地禁用**（Q7）
- `waiting` 横幅：展示 `attentionQuestion` 原文；**与摘要相同时省略摘要**（Q9）

**验收**：tsc + 新增（有 `pendingApprovalTool` 出现横幅、点击后按钮 disabled、`attentionQuestion` 展示、重复时摘要不渲染）。

### P4 · 筛选 + 折叠抽屉 + 取消目标

- `host.tsx` 加 `filter` 与 `openSources` / `openReports`（纯视图状态，刷新重置）
- 筛选条：4 格分段 + 实时计数（**按 Q6 的互斥表**）；右侧同行显示"任务总数"
- 原文 / 完整报告：首次点击拉取并展开，**再次点击收起**（修掉"点开后关不掉"）；`truncated` 时内联"完整报告 / 收起"
- **取消追问目标**：`selectTarget` 签名放宽到 `string | undefined`（Q4）

**验收**：tsc + 新增（筛选过滤与空筛提示、stopped 归「已结束」、展开可收起、取消目标清空高亮）。

### P5 · 操作栏降噪（**唯一改旧测试的阶段**）

- 左：打开会话 / 设为追问目标 / 查看原文；右：停止（进行中，红字）/ 移除（已结束，灰字 hover 变红）
- 按状态**隐藏**无效按钮，而不是保留禁用态
- 同步更新 `:147`、`:219`、`:245` 三条测试为"不提供该按钮"

**为什么最后**：唯一有行为变更的阶段，单独一个提交，出问题能立刻判断是"样式"还是"语义"。

### P6 · 样式收尾 + 双主题

- `PANEL_CSS`：`@keyframes dsrw-pulse`（**加一条 `prefers-reduced-motion` 关闭**）、槽位条、筛选条、状态细条、状态 pill 的 `color-mix`、审批横幅、操作栏两端对齐
- 浅色 / 深色各看一遍

**验收**：全量测试、构建、**实机截图确认双主题**。

---

## 六、风险与取舍

| 风险 | 处置 |
|---|---|
| 一次改完无法审阅 | 六阶段；P1 的 bug 修复独立提交 |
| 32 条测试大面积变红 | 只有 P5 改 3 条；P0–P4 必须全绿，红了就是改错了 |
| `filter` 污染投影 | 明确划在客户端（第四节） |
| 图标引入依赖 | 全内联 SVG |
| 深色主题失效 | 只用 `--dsw-alias-*` + `color-mix` 带 fallback；P6 实机确认 |
| 呼吸动画引起不适 | CSS 动画 + `prefers-reduced-motion` 媒体查询关闭 |

## 七、明确不做

- **不引入 JSX / CSS-in-JS / 图标库**（方案硬约束，同意）
- **不做动画框架**，呼吸光晕用 CSS
- **不动侧栏徽章** `.dsrw-badge-trailing*`：那是 `session-badge.tsx` 的另一条渲染路径
- **不做 `filter` 持久化**（Q5）
- **审批不加二次确认**（Q7）