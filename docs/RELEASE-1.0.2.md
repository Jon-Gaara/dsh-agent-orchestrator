# dsh-agent-orchestrator 1.0.2

把一次对话拆成 **Router 会话 + 动态创建的 Worker 会话**：主会话只做评估与路由，Worker 只做执行，Worker 用结构化报告回传结果。

分工是**结构性**的，不是靠提示词：Router 的预设完全没有写文件的工具，Worker 也被屏蔽掉路由工具。

## 安装

```bash
dsh plugin install dsh-agent-orchestrator
```

安装后**完全重启** DeepSeek Harness，然后新建会话、在预设里选 **「dsh-agent-orchestrator 主 Session」**。

## 这个版本

修了两个只影响展示的问题 —— 插件页面上的许可原本显示成"私有"：

- **README 的许可声明**：MIT 决定之后，README 结尾仍是更早写的 `私有。`。DSH 在没有 `meta.detail` 时直接用 README 渲染插件详情，所以那行字就是页面上的许可说明。
- **README 缺少 npm 安装方式**：现在以 `dsh plugin install dsh-agent-orchestrator` 开头，本地 `file:` 安装保留在下面供开发使用。

## 功能

**六个工具**，按预设结构性裁剪 —— Router 看不到 `worker_*`，Worker 看不到 `router_*`：

| Router | Worker |
|---|---|
| `router_route` 路由决策 | `worker_ack` 认领任务 |
| `router_read` 读任务/报告 | `worker_report` 结构化报告 |
| `router_reply` 回复用户 | `worker_handback` 交回 Router |

**Fast Path**：追问沿显式引用或面板选中直达对应 Worker，不再让 Router 重判；其余走 Router 评估（accept / attach / stop / ignore）。

**Super Agent 面板**（侧栏）：
- 设为追问目标 · 打开 Worker 会话 · 查看原始请求 · 查看最新报告 · 停止 · 移除
- Worker 卡在**工具审批**时可直接「批准 / 拒绝」—— 原生审批界面在对话输入框里，空闲的 Worker 会话到不了那里
- 会话行尾的任务数徽章，需要人介入时变琥珀色

**可靠性**：
- 任务持久化，重启后仍在；重启时会核对 Worker 会话是否还活着
- **Watchdog**：静默 15 分钟、或投递后完全无活动 5 分钟，取消 Worker 并释放槽位
- **报告投递重试**：失败按 1s → 5s → 30s → 5min 重试；Router 尚未识别时先排队、识别后补投
- 槽位上限 + 排队，人工消息可借一个额外槽位

## 配置

`cordis.patch.yml` 里改，常用项：

```yaml
- id: dsh-agent-orchestrator
  config:
    maxWorkers: 3            # 并发 Worker 上限（1-16）
    roleMap:
      research:
        promptFragment: "只做调研，结论要给出处。"
        toolAllowList: [read, glob, grep]
```

完整配置表与已知限制见 [README](https://github.com/Jon-Gaara/dsh-agent-orchestrator#配置)。

## 已知限制

- Worker 会话的工作目录是**工作区根目录**（这样 GUI 才能把它和 Router 分到同一组），因此文件工具会把相对路径改写到任务目录，但**用 shell 命令写文件不受这层保护**
- Worker 会话绑定 Worker 预设，换模型请改该预设
- `roleMap.modelTier` 保留但未生效

## 许可

MIT © Jon-Gaara