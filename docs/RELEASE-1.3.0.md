# dsh-agent-orchestrator 1.3.0

新增审批参数预览与并发审批支持、`worker_report` 五项 `align` 短结论，以及可自由映射的模型档位和 Router 独立档位。

## 新增

- **审批参数按需预览**：Worker 发起工具审批时，面板显示脱敏后的单行参数摘要与审批原因；展开后可查看最多 4,000 字的参数预览。完整预览不进入每 2 秒轮询的 `PanelSnapshot`，只在点击时通过 `viewApprovalPreview` 拉取。
- **并发审批**：同一 Task 的多个待审批工具调用各自拥有不透明 `approvalId`，可以分别批准或拒绝；未传 `approvalId` 的旧调用方仅在该 Task 只有一个待审批请求时继续工作。
- **五项短结论**：`worker_report` 新增可选 `headline` 与 `align`（`goal` / `status` / `approach` / `verification` / `actionNeeded`）。超长字段由工具层截断并返回 `trimmedFields`，不会因长度问题打断终态汇报。面板展示全部五项，并保留历史报告的原有展示方式。
- **模型多档位**：`roleMap[*].modelTier` 支持任意档位名；新增可选 `routerModelTier`，在首次识别 Router 且尚未有模型选择记录时应用。选择失败不影响 Router 启动。
- **`needsHuman` 口径**：`ready` 且 `align.actionNeeded.required === true` 的任务也会进入「待处理」。
- **Worker 白名单保护**：非空 `toolAllowList` 会自动并入 `worker_ack` / `worker_report` / `worker_handback`。

## 修复

- 面板 `answerApproval`、`viewApprovalPreview` 的 `approvalId` 参数已贯通 Client / Remote / HTTP route。
- 审批参数脱敏覆盖递归敏感键、Bearer、命令行 flag、URL 查询参数与 `sk-` 风格密钥；输出会保留合法 JSON。
- 审批结束后客户端释放参数预览缓存。

## 验证

```
tsc --noEmit     通过
vitest           503 / 503
pnpm build       双端构建成功
```

仍需要 DSH `0.3.0-rc.3` 或更新的 `0.3.x`。
