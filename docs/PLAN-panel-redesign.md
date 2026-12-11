# 面板改版 · 实施计划

来源方案：`panel_redesign_plan.md`（149 行）。本文档是它的**评审结论 + 分阶段实施计划**。

方案的方向是对的：现在的面板是"调试后台列表"，目标是任务监控台。下列结论来自逐条核实代码，不是转述。

---

## 一、方案中**准确**的判断（照做）

| 断言 | 核实结果 |
|---|---|
| `<li>` 卡片高亮漏用 `selectedIds` | **确认**。`panel.tsx:383` 是 `props.selectedTaskId === task.id` —— 多 Router 时非 primary 的任务不高亮 |
| `b8` 是裸露的可见文本 | **确认**。`h('span', {className:'dsrw-build'}, 'b8')` |
| `PanelTask` 没有 attention 字段 | **确认**。只有 `Report.attention`，投影里没有，面板拿不到问题原文 |
| `task.truncated` 存在 | **确认** |
| 已有 32 条 panel 测试，3 条依赖"禁用按钮可见" | **确认**：`:147` stopped 的 stop/target、`:219` open-worker、`:245` removal |
| 已全面使用 `--dsw-alias-*` token | **确认**：69 处，无需改造基础 |

## 二、方案中**会在实施时卡住**的三处

### 1. `selectTarget('')` 清除目标 —— **不可行**

方案写"再次点击取消（或调 `selectTarget('')` 清除）"。核实 `RouterRegistry.setSelectedTarget`：

```ts
if (taskId === undefined) this.selected.delete(router)
else this.selected.set(router, taskId)      // '' 会被当成一个任务 id 存进去
```

传 `''` **不会清除**，会存一个空字符串目标 —— 之后 Fast Path 会拿它当 taskId 去查，查不到，静默落回 Slow Path。

**替代**：把 `actions.selectTarget` 的签名放宽为 `(taskId: string | undefined)`，传 `undefined` 走删除分支。客户端与 Host 两侧都要改（`client.ts` → `selectTargetForOwnTask` → `setSelectedTarget`）。

### 2. `b8` 移进 `title` 属性 —— **会删掉它存在的理由**

方案说把 `b8` "移入 `title="client bundle revision b9"`"。核实那段代码自己的注释：

> Without it a stale bundle is indistinguishable from a broken transport: both render the empty panel.

**它的全部价值就是"不用 hover 就能看见"**。上一轮我们正是靠它区分"装了新版"和"浏览器还在用缓存"（b2 → b3）。移进 tooltip 等于回到看不见的状态。

**替代**：保留可见，但**降调** —— 缩小字号、去掉边框、降低不透明度，排在副标题之后。需要时仍然一眼可见。

### 3. 标题截断长度 60 vs 现有 40

方案要求 `title` 截断到 60 字符，并说"与 `WorkerManager.sessionTitleFor` 同逻辑"。核实那个函数：

```ts
return trimmed.length <= 40 ? trimmed : `${trimmed.slice(0, 39)}…`
```

是 **40**。两处不一致会让侧栏会话名和面板标题对同一个任务显示不同文字。

**决定**：抽一个共享的 `shortTitle(text, max)`，**面板与侧栏都用 40**。要改 60 就两处一起改，理由是"侧栏那行更窄"——但必须先看实际显示效果，不要为一个未经验证的数字引入不一致。

---

## 三、领域模型：状态属于谁

改版最容易出错的地方是**把视图状态塞进投影**。划清：

| 状态 | 归属 | 生命周期 |
|---|---|---|
| `title`、`attentionQuestion` | **Host**（`makeSnapshot` 计算） | 随任务持久，所有客户端一致 |
| `selectedTargets` | **Host**（`RouterRegistry`） | 权威；客户端只镜像 |
| `filter`（全部/待处理/进行中/已结束） | **客户端** | 刷新即重置，不入快照 |
| `openSources` / `openReports` | **客户端** | 同上 |
| `selectedIds` | **客户端派生** | 从 `snapshot.selectedTargets` + `selectedTaskId` 算 |
| `visibleTasks` | **客户端派生** | `orderTasks(tasks)` 后按 `filter` 过滤，**排序保留** |

**两条规则**：

1. **筛选不改变排序**。`orderTasks` 现在按状态排序（`running` 在前），过滤是在排序之后取子集，不是重新排序。
2. **`filter` 不进快照**。它描述"这个人此刻想看什么"，和任务状态无关；放进去会让两个面板互相覆盖。

---

## 四、分阶段实施

方案是一份"一次性大改"，但 `panel.tsx` 573 行、32 条测试依赖它。分六个阶段，**每个阶段都能独立构建、测试、回滚**。

### P0 · 投影与文案（最小增量，先让数据可用）

- `PanelTask` 加 `title?: string`、`attentionQuestion?: string`
- `panelTask()` 填充：`title` 用共享的 `shortTitle(task.source.text, 40)`；`attentionQuestion` 取 `latestReport.attention.question`（非字符串或空则不带）
- 抽 `shortTitle` 到 `core/`，`sessionTitleFor` 改用它
- `locale/{zh,en}.json` 补 15 个 key，**先加一个对称性校验测试**（后面每个阶段都在保护下改）

**验收**：tsc + 新测试（title 截断、无 title 回退、双语文案对称）。

### P1 · 修复高亮 Bug + 图标 + 顶栏

- `panel.tsx:383` 改用 `selectedIds.has(task.id)`（**这一条独立提交**，它是个真实 bug）
- 新增 `client/icons.ts`（11 个内联 SVG，全部 `aria-hidden`）
- 顶栏：图标徽章 + 标题 + 副标题；通知按钮换成带状态点的图标按钮（保留 `blocked` 禁用与 tooltip）；`b8` **降调但保留可见**（见第二节第 2 点）

**验收**：tsc + panel 测试全绿（此阶段不动操作栏，32 条应全绿）。

### P2 · 指标条 + 卡片骨架

- `dsrw-stats`：保留现有文本（`运行中: X / Y` 等，测试依赖），下方加槽位分段条；`maxWorkers > 8` 退化为连续条
- 卡片：左侧状态细条、状态圆点（`running` 呼吸）、**主标题优先 `task.title`**、右侧状态 pill + 耗时
- 第二行：`task.id` + 复制图标 + `type` + 选中胶囊；`workerSessionId` 不再单独占行（移进打开按钮的 tooltip）

**验收**：tsc + panel 测试；新增"标题优先 `task.title`、无则回退 `task.id`"的用例。

### P3 · 横幅（待审批 / waiting 提问）

- 待审批横幅：`IconWarn` + `task.awaitingApproval: tool` + 批准/拒绝按钮（复用现有 `answerApproval` action）
- waiting 横幅：展示 `task.attentionQuestion` 原文

**验收**：tsc + 新增两条用例（有 `pendingApprovalTool` 时出现横幅；有 `attentionQuestion` 时展示问题原文）。

### P4 · 筛选 + 折叠抽屉

- `host.tsx` 加 `filter` 与 `openSources`/`openReports`（纯视图状态）
- 筛选条：4 格分段 + 实时计数；右侧同行显示"任务总数"（不再单独占一行）
- 原文/完整报告：**首次点击拉取并展开，再次点击收起**（修掉"点开后关不掉"）；`truncated` 时内联"完整报告 / 收起"
- **取消追问目标**：按第二节第 1 点，把 action 签名放宽为 `string | undefined`

**验收**：tsc + 新增用例（筛选正确过滤并展示空筛提示、展开后可收起、取消目标清空高亮）。

### P5 · 操作栏降噪（**唯一会改旧测试的阶段**）

- 左：打开会话 / 设为追问目标 / 查看原文；右：停止（进行中，红字）/ 移除（已结束，灰字 hover 变红）
- 按状态隐藏无效按钮（而不是保留禁用态）
- **同步更新 3 条旧测试**（`:147`、`:219`、`:245`）为断言"不提供该按钮"

**为什么放最后**：它是唯一有行为变更的阶段，单独一个提交，出问题时容易定位是"样式"还是"语义"改坏了。

**验收**：tsc + panel 测试全绿（含改后的 3 条）。

### P6 · 样式收尾与双主题

- `PANEL_CSS` 全面升级：`@keyframes dsrw-pulse`、槽位条、筛选条、状态细条、状态 pill 的 `color-mix`、审批横幅、操作栏两端对齐
- 浅色 / 深色各看一遍

**验收**：全量 394+ 测试、构建、**实机截图确认双主题**。

---

## 五、风险与取舍

| 风险 | 处置 |
|---|---|
| **一次改完无法审阅** | 六阶段，每阶段一个提交；P1 的 bug 修复单独一个 |
| **32 条测试大面积变红** | 只有 P5 会改 3 条；P0–P4 必须保持全绿，红了就是改错了 |
| **`filter` 状态污染投影** | 明确划在客户端（第三节） |
| **图标引入依赖** | 全部内联 SVG，零依赖 |
| **深色主题失效** | 只用 `--dsw-alias-*` + `color-mix` 带 fallback；P6 实机双主题确认 |

## 六、不做

- **不引入 JSX / CSS-in-JS / 图标库**：方案已把这条定为硬约束，同意。
- **不做动画框架**：`running` 的呼吸光晕用 CSS `@keyframes`，浏览器会自动遵守 `prefers-reduced-motion` 之外可自行加一条媒体查询关闭。
- **不改侧栏徽章** `.dsrw-badge-trailing*`：那是另一条渲染路径（`session-badge.tsx`），改版不涉及。