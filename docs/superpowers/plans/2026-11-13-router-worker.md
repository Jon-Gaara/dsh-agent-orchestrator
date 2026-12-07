# DSH Router/Worker Super Agent 插件 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在当前 DSH profile 里交付一个 `dsh-agent-orchestrator` bundle：专用 Router 会话承接用户输入，按任务动态创建上下文隔离的 Worker 会话，报告回流 Router 统一回复，并带一个 Web 面板展示任务、槽位与待人工决定。

**Architecture:** Host 侧一个 Cordis 插件持有 TaskStore / WorkerManager / ReportRelay 与两组工具，通过 `sessionController.create` 创建指定 preset 的顶级 Worker 会话、用 `sessionController.prompt` 向其 inbox 注入消息；Client 侧注册 `sidebar` 入口与 `main` keyed 面板，经 Host `@Remote` 读快照。Router 与 Worker 是**两个裁剪过的 agent preset**，「Router 不干活」由工具集结构性保证；追问走「显式引用优先（Fast Path 直通）+ Router 兜底（Slow Path）」两级路由。

**Tech Stack:** TypeScript（ESM）、Cordis 4.x、`@deepseek-ai/cordis`、`@deepseek-ai/schemastery`、zod、`@deepseek-ai/dsh-*` peer packages、React 18（Client 半）、`tsdown`（构建）、`vitest`（测试）、pnpm 11、Node 22.19+/24+。

**Spec:** [`docs/superpowers/specs/2026-11-13-router-worker-design.md`](../specs/2026-11-13-router-worker-design.md) — 本计划逐节对齐该 spec；执行者须先读 spec 与调研笔记 [`research/FINDINGS.md`](../../../research/FINDINGS.md)。

## Global Constraints

- 本机 DSH 版本：`@deepseek-ai/dsh-base` / `@deepseek-ai/dsh-web-app` = **0.2.2-rc.3**；`engines.dsh` 必须与之兼容。**不得擅自加 DSH 版本豁免**（spec §14.7）。
- bundle 名固定 `dsh-agent-orchestrator`；preset id 固定 `dsh-agent-orchestrator-router` / `dsh-agent-orchestrator-worker`（spec §4.3）。
- `maxWorkers` 默认 **3**，范围 1–16；人为消息/状态查询可借 +1 槽位（spec §12）。
- 每个 Task **动态创建一个** Worker 会话；禁止固定角色池、禁止常驻 Worker（spec §4.3、§2.3）。
- 「角色」只是 `任务类型 → 提示词片段 / 工具白名单 / 模型档位` 配置，**不是实体**（spec §4.3）。
- Router preset **不含** Bash、文件写入、web、todo、present、plan mode、schedule、goal、workflow、subagent、plugin manager；Worker preset **不含**提问、present、改 profile、调度、跨会话发消息（spec §10）。
- 两个 preset 的 shell 命令与 job 等待一律 **5 秒转后台**（spec §2.2.9、§10）。
- 每个 Task 一个**独立子目录**（工作区下按 `taskId` 命名），禁止共享 Router 会话工作目录（spec §6.3）。
- 不把请求扩写成实施计划/验收清单；Worker 从原始 source 自行推导需求（spec §2.2.6）。
- Router 不 `sleep`、不轮询、不 `job_output` 等待报告；报告自己到达（spec §2.2.7）。
- `attention` 是 Report 的结构化字段，**不是** Task 状态；面板按 `waiting` / 带 `attention` / `blocked` / `failed` 派生（spec §6.6）。
- 本场景没有 GitHub/飞书外部 Channel；`router_reply` 只在 Router 会话内回复用户（spec §9.1）。
- 第一版不做：GitHub/飞书 Source、Policy/Mandate/allow-list、独立 profile、tmux/prepare、PR/CI 绑定、Watchdog、Router Sharding、Worker 内 Subagent/Team、多轮 Eval 重放、面板设置向导、实时日志流（spec §4.2）。
- 工作区 `E:\AIWork\Deepseek\SuperAgent` **不是 git 仓库**。每个 Task 的 Commit 步骤前先执行 `git init`（仅第一次），或由执行者在开始 Task 1 前一次性 `git init` 并做初始提交；若用户明确不要版本化，则把 Commit 步骤改为「在 CHANGELOG 追加一条完成记录」。
- 微信原文静态抓取需过验证码，实现期无需再抓；结论已在 `research/FINDINGS.md`。
- Hindsight 记忆后端 401（未配 API key），不依赖其做决策。

---

## File Structure

| 文件 | 职责 |
|---|---|
| `package.json` | bundle 清单、`dsh.bundle.patch` / `dsh.client`、`engines`、peer deps、scripts |
| `tsdown.config.ts` / `tsconfig.json` / `vitest.config.ts` | 构建与测试配置 |
| `cordis.patch.yml` | Host 插件行、Client 面板行、两个 agent preset（含精确工具裁剪） |
| `locale/en.json` / `locale/zh.json` | 面板文案 |
| `src/types.ts` | Task / Assignment / Input / Report / Config / 所有工具入参出参的 TS 类型与 zod schema |
| `src/ids.ts` | `task-<短 id>` 等 id 生成 |
| `src/config.ts` | schemastery `Config`（默认值、范围 1–16） |
| `src/core/store.ts` | TaskStore：四类事实、状态机、幂等、订阅映射 |
| `src/core/store-domain.ts` | `storageDomain.open(spec)` 封装与持久化/恢复 |
| `src/core/routing.ts` | 两级路由：解析 `@taskId`、Fast Path / Slow Path 判定、handback、stop 优先 |
| `src/core/slots.ts` | WorkerSlots：并发上限、排队顺序、+1 例外、唤醒优先 |
| `src/host/session-bridge.ts` | 封装 `sessionController.create` / `prompt` / `resolveAgent` / `cancel`，隔离最高风险 API |
| `src/host/worker-manager.ts` | 建 Worker 会话、套角色配置、投递 assignment、重试、stop |
| `src/host/report-relay.ts` | Report → TaskStore → Router inbox 注入，去重 |
| `src/host/router-tools.ts` | `router_route` / `router_read` / `router_reply` |
| `src/host/worker-tools.ts` | `worker_ack` / `worker_report` / `worker_handback` |
| `src/host/prompts.ts` | 两个 preset 的 `systemPrompt.section` 注入与 `roleMap` 片段 |
| `src/host/remote.ts` | 面板 `@Remote` 快照与方法 |
| `src/index.ts` | Cordis 插件入口：`name` / `inject` / `apply` / `Config` / dispose |
| `src/client/index.tsx` | Client 半：`sidebar` 入口 + `main[key=super-agent]` 面板注册 |
| `src/client/panel.tsx` | 面板 UI：槽位、任务列表、待人工决定、操作按钮 |
| `src/client/api.ts` | Client 调 Host Remote 的封装 |
| `docs/DETAIL.md` / `icon.svg` / `docs/preview.svg` | 插件详情页素材（可选，Task 12） |
| `tests/*.spec.ts` | 与 spec §13 一一对应 |

依赖方向：`types.ts` ← `core/*` ← `host/*` ← `index.ts`；`client/*` 只依赖 `remote.ts` 暴露的形状（通过 `types.ts` 的 `PanelSnapshot`），不 import Host 实现。

---

## Task 0: API 契约 spike（最高风险先行，无产品代码）

**Files:**
- Create: `research/api-contract.md`（记录核实结果）
- Test: `tests/api-contract.spec.ts`（记录型测试，断言契约字符串与形状存在）

**Interfaces:**
- Consumes: 本机 `cordis_inspect_list` / `cordis_inspect_query`（Host Service 目录）、`dsh-doc` 参考文档
- Produces: `research/api-contract.md` 里的**确切签名**，Task 2/5/6/7 直接引用；若某 API 不可用，写明退路（用 `subagents.sendMessage` 把 Worker 建成 subagent）并通知用户更新 spec 第 16 节。

> 已由本会话完成的核实（写进 `research/api-contract.md` 的「已确认」栏，勿重复查）：
> - `sessionController`：
>   - `@Remote('create') create(request: SessionCreateRequest): Promise<SessionCreateValue>`
>   - `@Remote('prompt') async prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<SessionPromptValue>`
>   - `@Remote('cancel') cancel(request: SessionCancelRequest): SessionCancelValue`
>   - `resolveAgent(sessionId: SessionId): Promise<ApiSessionAgentResult>`
>   - `@Remote('list')` / `state` / `events` / `follow` / `wait` / `control` 等
> - `agentLoop.create(id: SessionId, options: AgentOptions = {}, meta: Pick<SessionHeader,'cwd'> = {}): Promise<Agent>`、`createAgent(ownerCtx, options: CreateAgentOptions)`、`resume(ownerCtx, options: ResumeAgentOptions)`
> - `agents.create(options: CreateAgentOptions): Promise<AgentHandle>`、`agents.announce(agent, source, signal?)`、`agents.get(id)`、`agents.list()`、`agents.withInitiator(agent, op)`
> - `agentPresets.presetForSession(session): string | null`、`resolve(id?)`、`mount(ctx, id?)`、`register(definition)`
> - `storageDomain.open<S extends DomainSpec>(spec: S): Promise<Domain<S>>`、`get(name)`、`closeAll()`
> - `systemPrompt.section(section: PromptSection): () => void`、`tools(provider)`、`variable(name, provider)`、`assemble(context)`
> - `tools.register(definition: ToolDefinition, options?: ToolRegistrationOptions): () => void`、`restrict(filter)`、`resolve(context)`、`definitions(scope?, toolSet?)`
> - `sessionPersistence.create(header, options?)`、`open(id, access, options?)`、`flush()`
> - `typert.get(key)` / `resolve(key)` / `toJSONSchema(key)` / `list(filter?)`
> - Client Slots：`main` 为 keyed（已占用 key 仅 `conversation`）、`sidebar` 为 single，其下有 `sidebar.footer.action` 等 list 位；Client Service 有 `layout.selectPanel(panelId)`、`locale.register`、`uiWorkspace.openSession(target)`、`sessions.retainInfo(id)`。

- [ ] **Step 1: 写记录型测试（先失败）**

```ts
// tests/api-contract.spec.ts
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

describe('DSH API contract spike', () => {
  const doc = readFileSync(new URL('../research/api-contract.md', import.meta.url), 'utf8')

  it('records how a top-level Worker Session is created', () => {
    expect(doc).toMatch(/sessionController\.create|agentLoop\.create/)
    expect(doc).toMatch(/SessionCreateRequest/)
  })

  it('records how a message is injected into a Session inbox', () => {
    expect(doc).toMatch(/sessionController\.prompt|inbox/)
    expect(doc).toMatch(/SessionPromptRequest/)
  })

  it('records the preset selection mechanism', () => {
    expect(doc).toMatch(/agentPreset/)
  })

  it('records a fallback if inbox injection is unavailable', () => {
    expect(doc).toMatch(/subagents\.sendMessage|退路/)
  })
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `pnpm vitest run tests/api-contract.spec.ts`
Expected: FAIL（`research/api-contract.md` 不存在）

- [ ] **Step 3: 核实剩余 API 并写 `research/api-contract.md`**

用 `cordis_inspect_query` 的 `typert.list` 取以下生成 schema 的确切字段，写入文档（每项给出字段名与类型，没有就写「未生成，改用运行时探测」）：`SessionCreateRequest`（尤其 `agentPreset` / `cwd` / `title`）、`SessionPromptRequest`（尤其 `content` / `sessionId`）、`SessionCancelRequest`、`DomainSpec`、`ToolDefinition`、`ToolRegistrationOptions`、`PromptSection`、`CreateAgentOptions`。

同时按 `dsh-doc` 的 `references/locate-docs.md` 读取 `plugin-development.md`、`host-plugin.md`、`ui-plugin.md`、`practices.md`、`compositions.md`、`configuration.md`、`tool-design.md`，记录：① 插件入口与 `inject` 要求；② `@Remote` 暴露给 Client 的声明方式；③ Client 半 `dsh.client.inject` 依赖列表与 export 形状；④ `main` keyed Slot 与 `sidebar` 入口的注册代码形状；⑤ 工具按 preset 作用域隔离的做法（`tools.restrict` 还是 scope）。

> `app.asar` 内文档对原生文件工具不可读（PATH_RESTRICTED）；按 `locate-docs.md` 指明的运行时读取，或复制进工作区后读。若仍不可读，用 `cordis_inspect_query` 的 `Tool.listTools` 与 `typert.list` 反推，并在文档里标注「未经文档确认，实现时以运行时为准」。

文档结构固定为：

```markdown
# DSH API contract（Router/Worker 实现依据）
## 已确认（本会话 cordis_inspect_query 目录）
<上面列出的确切签名>
## 生成 schema 字段
<typert 查得的字段表>
## 文档确认
<dsh-doc 五项>
## 最高风险结论
创建 Worker 会话：<用什么 API，完整调用形状>
注入 inbox：<用什么 API，完整调用形状>
退路：<若不可用，改用 subagents.sendMessage 的说明>
## 未决（实现期以运行时为准）
<逐条列出>
```

- [ ] **Step 4: 运行，确认通过**

Run: `pnpm vitest run tests/api-contract.spec.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add research/api-contract.md tests/api-contract.spec.ts
git commit -m "docs: record DSH API contract for router/worker spike"
```

---

## Task 1: Bundle 骨架与构建链

**Files:**
- Create: `package.json`、`tsconfig.json`、`tsdown.config.ts`、`vitest.config.ts`、`src/ids.ts`、`src/config.ts`
- Test: `tests/config.spec.ts`、`tests/ids.spec.ts`

**Interfaces:**
- Consumes: Task 0 的 `research/api-contract.md`（`engines.dsh` 版本）
- Produces: `Config`（`maxWorkers` 默认 3、范围 1–16、`routerPreset` / `workerPreset` / `roleMap` / `assessmentTimeoutMs` / `retry`）、`makeTaskId()`；后续所有 Task 从 `src/config.ts` 与 `src/ids.ts` import。

- [ ] **Step 1: 写失败测试**

```ts
// tests/config.spec.ts
import { describe, it, expect } from 'vitest'
import { Config } from '../src/config.ts'

describe('Config', () => {
  it('defaults maxWorkers to 3', () => {
    expect(Config({}).maxWorkers).toBe(3)
  })
  it('rejects maxWorkers outside 1..16', () => {
    expect(() => Config({ maxWorkers: 0 })).toThrow()
    expect(() => Config({ maxWorkers: 17 })).toThrow()
  })
  it('carries preset ids and retry defaults', () => {
    const c = Config({})
    expect(c.routerPreset).toBe('dsh-agent-orchestrator-router')
    expect(c.workerPreset).toBe('dsh-agent-orchestrator-worker')
    expect(c.retry).toEqual({ baseMs: 5000, maxMs: 300000, attempts: 3 })
  })
})
```

```ts
// tests/ids.spec.ts
import { describe, it, expect } from 'vitest'
import { makeTaskId } from '../src/ids.ts'

describe('makeTaskId', () => {
  it('has the task- prefix and is unique', () => {
    const a = makeTaskId(); const b = makeTaskId()
    expect(a).toMatch(/^task-[a-z0-9]+$/)
    expect(a).not.toBe(b)
  })
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `pnpm vitest run tests/config.spec.ts tests/ids.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 写实现**

`package.json`（关键字段，与原型一致）：

```json
{
  "name": "dsh-agent-orchestrator",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "lib/index.js",
  "types": "lib/index.d.ts",
  "exports": {
    ".": { "types": "./lib/index.d.ts", "default": "./lib/index.js" },
    "./client": "./lib/client.js",
    "./package.json": "./package.json",
    "./locale/*.json": "./locale/*.json"
  },
  "files": ["lib", "cordis.patch.yml", "locale/*.json", "README.md", "docs", "icon.svg"],
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "platform": "web",
      "inject": [
        "@deepseek-ai/dsh-client-locale",
        "@deepseek-ai/dsh-client-ui-settings",
        "@deepseek-ai/dsh-client-ui-renderer",
        "@deepseek-ai/dsh-client-ui-layout",
        "@deepseek-ai/dsh-client-ui-sidebar",
        "@deepseek-ai/dsh-client-ui-workspace"
      ]
    },
    "manifestVersion": 1
  },
  "scripts": {
    "build": "tsdown",
    "typecheck": "tsc --noEmit",
    "test": "vitest run",
    "check": "pnpm typecheck && pnpm test && pnpm build"
  },
  "engines": { "node": "^22.19.0 || >=24.0.0", "dsh": "^0.2.1-alpha.2" },
  "packageManager": "pnpm@11.7.0"
}
```

> `engines.dsh` 用 `^0.2.1-alpha.2`（原型的声明，覆盖本机 0.2.2-rc.3）；Task 12 用 `plugin_manager list_bundles` 与安装行为核实兼容性，若不满足按 spec §14.7 如实告知用户，不加豁免。

`src/ids.ts`：

```ts
import { randomBytes } from 'node:crypto'
export const makeTaskId = (): string => `task-${randomBytes(5).toString('hex')}`
export const makeInputId = (): string => `input-${randomBytes(5).toString('hex')}`
export const makeAssignmentId = (): string => `assign-${randomBytes(5).toString('hex')}`
```

`src/config.ts`：

```ts
import { Schema } from '@deepseek-ai/schemastery'

export interface RetryConfig { baseMs: number; maxMs: number; attempts: number }
export interface RoleConfig {
  promptFragment: string
  toolAllowList: string[]
  modelTier: 'light' | 'strong'
}
export interface PluginConfig {
  maxWorkers: number
  routerPreset: string
  workerPreset: string
  roleMap: Record<string, RoleConfig>
  assessmentTimeoutMs: number
  retry: RetryConfig
}

const roleMapSchema = Schema.dict(Schema.object({
  promptFragment: Schema.string().default(''),
  toolAllowList: Schema.array(Schema.string()).default([]),
  modelTier: Schema.union(['light', 'strong']).default('strong'),
})).default({ general: { promptFragment: '', toolAllowList: [], modelTier: 'strong' } })

export const Config = Schema.object({
  maxWorkers: Schema.number().min(1).max(16).default(3),
  routerPreset: Schema.string().default('dsh-agent-orchestrator-router'),
  workerPreset: Schema.string().default('dsh-agent-orchestrator-worker'),
  roleMap: roleMapSchema,
  assessmentTimeoutMs: Schema.number().default(120000),
  retry: Schema.object({
    baseMs: Schema.number().default(5000),
    maxMs: Schema.number().default(300000),
    attempts: Schema.number().default(3),
  }).default({ baseMs: 5000, maxMs: 300000, attempts: 3 }),
})

export type { PluginConfig as RuntimeConfig }
```

> schemastery 具体 API 名以 `cordis_inspect_query`/类型为准；若 `Schema.dict` / `Schema.union` 形状不同，按 `dsh-doc` 的 `configuration.md` 改写，保持字段名与默认值不变。

`tsconfig.json`：`target: ES2022`、`module: ESNext`、`moduleResolution: Bundler`、`strict: true`、`noEmit: true`、`types: ["node"]`、`include: ["src", "tests"]`。
`tsdown.config.ts`：入口 `src/index.ts` 与 `src/client/index.tsx`，输出 `lib/`，`format: 'esm'`，`dts: true`，`external` 列出所有 `@deepseek-ai/dsh-*` peer。
`vitest.config.ts`：`test.include: ['tests/**/*.spec.ts', 'tests/**/*.spec.tsx']`、`environment: 'node'`（Client 测试单独用 jsdom 环境注释标注）。

- [ ] **Step 4: 运行，确认通过**

Run: `pnpm install && pnpm vitest run tests/config.spec.ts tests/ids.spec.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add package.json tsconfig.json tsdown.config.ts vitest.config.ts src/ids.ts src/config.ts tests/config.spec.ts tests/ids.spec.ts pnpm-lock.yaml
git commit -m "feat: scaffold dsh-agent-orchestrator bundle and config"
```

---

## Task 2: 领域类型与 TaskStore 状态机

**Files:**
- Create: `src/types.ts`、`src/core/store.ts`、`src/core/store-domain.ts`
- Test: `tests/store.spec.ts`、`tests/store-domain.spec.ts`

**Interfaces:**
- Consumes: `makeTaskId` / `makeInputId` / `makeAssignmentId`（Task 1）、`PluginConfig`（Task 1）
- Produces: `Task` / `Assignment` / `Input` / `Report` 类型；`TaskStore` 类，方法 `createTask(source, type, routingNote?)`、`getTask(id)`、`listTasks()`、`transition(id, state, by, reason?)`、`addInput(taskId, kind, content)`、`setReport(taskId, report)`、`markInputRead(taskId, inputId)`、`findByThread(threadId)`、`isTerminal(taskId)`、`upsertDisposition(sourceRef, kind, taskId?)`；`openStore(ctx)` / `restoreStore(ctx)` 供 Task 8 使用。

- [ ] **Step 1: 写失败测试**

```ts
// tests/store.spec.ts
import { describe, it, expect } from 'vitest'
import { TaskStore } from '../src/core/store.ts'

const source = { text: '帮我加个暗色模式', ref: 'msg-1' }

describe('TaskStore state machine', () => {
  it('creates a task with threadId === id and 1 assignment', () => {
    const s = new TaskStore()
    const t = s.createTask(source, 'general')
    expect(t.id).toMatch(/^task-/)
    expect(t.threadId).toBe(t.id)
    expect(t.state).toBe('pending')
    expect(t.assignments).toHaveLength(1)
    expect(t.source.text).toBe('帮我加个暗色模式')
  })

  it('is idempotent by sourceRef', () => {
    const s = new TaskStore()
    const a = s.createTask(source, 'general')
    const b = s.createTask(source, 'general')
    expect(b.id).toBe(a.id)
    expect(s.listTasks()).toHaveLength(1)
  })

  it('rejects illegal transitions and refuses recovery after human stop', () => {
    const s = new TaskStore()
    const t = s.createTask(source, 'general')
    s.transition(t.id, 'running', 'router')
    s.transition(t.id, 'stopped', 'human')
    expect(() => s.transition(t.id, 'running', 'router')).toThrow(/stopped/)
    expect(() => s.addInput(t.id, 'fan-out', '继续')).toThrow(/terminal/)
  })

  it('keeps only the latest report and derives attention from a field', () => {
    const s = new TaskStore()
    const t = s.createTask(source, 'general')
    s.setReport(t.id, { kind: 'progress', summary: 'doing', producedAt: 1 })
    s.setReport(t.id, { kind: 'waiting', summary: '需要确认', attention: { question: '用哪个色值?' }, producedAt: 2 })
    const r = s.getTask(t.id)!.latestReport!
    expect(r.kind).toBe('waiting')
    expect(r.attention?.question).toBe('用哪个色值?')
  })

  it('records each input once and marks it read', () => {
    const s = new TaskStore()
    const t = s.createTask(source, 'general')
    const i = s.addInput(t.id, 'fan-out', '追问')
    s.markInputRead(t.id, i.id)
    expect(s.getTask(t.id)!.inputs[0].readAt).toBeTypeOf('number')
  })
})
```

```ts
// tests/store-domain.spec.ts
import { describe, it, expect, vi } from 'vitest'
import { openStore, restoreStore } from '../src/core/store-domain.ts'

describe('store persistence', () => {
  it('restores tasks after reopening the domain', async () => {
    const ctx = { storageDomain: { open: vi.fn().mockResolvedValue(makeFakeDomain()) } } as any
    const s1 = await openStore(ctx)
    const t = s1.createTask({ text: 'x', ref: 'r1' }, 'general')
    const s2 = await restoreStore(ctx)
    expect(s2.getTask(t.id)?.source.text).toBe('x')
  })
})

function makeFakeDomain() {
  const data = new Map<string, unknown>()
  return {
    get: (k: string) => data.get(k),
    set: (k: string, v: unknown) => { data.set(k, v); return Promise.resolve() },
    commit: () => Promise.resolve(),
  }
}
```

- [ ] **Step 2: 运行，确认失败**

Run: `pnpm vitest run tests/store.spec.ts tests/store-domain.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 写实现**

`src/types.ts`（所有后续 Task 的单一类型来源，字段与 spec §7/§9 逐字一致）：

```ts
export type TaskState = 'pending' | 'running' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'stopped'
export type ReportKind = 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed'
export type InputKind = 'trigger' | 'fan-out' | 'resume' | 'note'
export interface SourceRef { text: string; ref: string }
export interface Attention { question: string; [k: string]: unknown }
export interface Report { kind: ReportKind; summary: string; attention?: Attention; producedAt: number }
export interface Input { id: string; taskId: string; kind: InputKind; content: string; deliveredAt: number; readAt?: number }
export interface Assignment {
  id: string; taskId: string; workerSessionId?: string
  state: 'pending' | 'running' | 'ended'
  startedAt?: number; endedAt?: number
}
export interface Task {
  id: string; threadId: string; type: string
  source: SourceRef; routingNote?: string
  state: TaskState
  assignments: Assignment[]; inputs: Input[]; latestReport?: Report
  createdAt: number; updatedAt: number; ended?: { at: number; by: string; reason: string; outcome: string }
  stoppedByHuman: boolean
}
export interface Disposition { sourceRef: string; kind: string; taskId?: string; reason?: string; at: number }
export interface PanelTask {
  id: string; type: string; state: TaskState; elapsedMs: number
  workerSessionId?: string; summary?: string; truncated?: boolean
  needsHuman: boolean; stoppedByHuman: boolean
}
export interface PanelSnapshot {
  running: number; maxWorkers: number; queued: number; needsHuman: number
  tasks: PanelTask[]
}
```

`src/core/store.ts`：内部 `Map<string, Task>` + `Map<string, Disposition>`；`createTask` 用 `source.ref` 做幂等键（`upsertDisposition` 返回已有 taskId 时直接返回该 Task）；`transition` 白名单校验（`pending→running→waiting|ready|blocked|failed|stopped`，`waiting→running`，`blocked→running`，`stopped` 终态）；`transition(..., 'stopped', 'human')` 时置 `stoppedByHuman = true` 并写 `ended`；`addInput` / `setReport` / `worker_*` 在 `isTerminal` 时抛结构化错误 `TaskTerminalError`；`setReport` 覆盖 `latestReport`；`findByThread(threadId)` 返回 `taskId`（第一版 `threadId = id`）。所有写操作调用注入的 `persist()` 回调。

`src/core/store-domain.ts`：

```ts
import type { Context } from '@deepseek-ai/cordis'
import { TaskStore } from './store.ts'
import type { Task, Disposition } from '../types.ts'

const KEY = 'dsh-agent-orchestrator/tasks-v1'

export async function openStore(ctx: Context): Promise<TaskStore> {
  const domain = await ctx.storageDomain.open({ name: 'dsh-agent-orchestrator' } as any)
  const store = new TaskStore()
  store.onPersist((tasks: Task[], dispositions: Disposition[]) =>
    domain.set(KEY, JSON.stringify({ tasks, dispositions })))
  return store
}

export async function restoreStore(ctx: Context): Promise<TaskStore> {
  const domain = await ctx.storageDomain.open({ name: 'dsh-agent-orchestrator' } as any)
  const raw = await domain.get(KEY)
  const store = new TaskStore()
  if (typeof raw === 'string') store.load(JSON.parse(raw))
  store.onPersist((tasks, dispositions) => domain.set(KEY, JSON.stringify({ tasks, dispositions })))
  return store
}
```

> `DomainSpec` / `Domain` 的确切方法名以 Task 0 的 `research/api-contract.md` 为准；若实际是 `domain.write` / `domain.read` 或需要 `commit()`，按契约改写，保持 `openStore` / `restoreStore` 签名不变。

- [ ] **Step 4: 运行，确认通过**

Run: `pnpm vitest run tests/store.spec.ts tests/store-domain.spec.ts && pnpm typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/types.ts src/core/store.ts src/core/store-domain.ts tests/store.spec.ts tests/store-domain.spec.ts
git commit -m "feat: add TaskStore state machine and domain persistence"
```

---

## Task 3: 两级追问路由（Fast Path / Slow Path）

**Files:**
- Create: `src/core/routing.ts`
- Test: `tests/routing.spec.ts`

**Interfaces:**
- Consumes: `TaskStore`（Task 2）、`Task` / `TaskState`（Task 2）
- Produces: `parseReference(text): string | null`、`decideFastPath(text, selectedTaskId, store): { kind: 'fan-out' | 'slow' | 'stopped'; taskId?: string }`、`routeDecision(input: RouteItem, store): RouteResult`、`handback(taskId, inputId, reason, store): { requeue: boolean }`；Task 6/7 与 Task 8 直接调用。

- [ ] **Step 1: 写失败测试**

```ts
// tests/routing.spec.ts
import { describe, it, expect } from 'vitest'
import { TaskStore } from '../src/core/store.ts'
import { parseReference, decideFastPath, handback } from '../src/core/routing.ts'

describe('two-level routing', () => {
  it('parses @taskId and panel selection', () => {
    expect(parseReference('@task-abc123 继续')).toBe('task-abc123')
    expect(parseReference('普通问题')).toBeNull()
    expect(decideFastPath('普通问题', 'task-abc123', new TaskStore()).taskId).toBe('task-abc123')
  })

  it('Fast Path goes straight to the Worker and never triggers router_route', () => {
    const s = new TaskStore()
    const t = s.createTask({ text: 'x', ref: 'r1' }, 'general')
    const d = decideFastPath(`@${t.id} 继续`, undefined, s)
    expect(d.kind).toBe('fan-out')
    expect(d.taskId).toBe(t.id)
    expect(d.kind).not.toBe('slow')
  })

  it('does not deliver to a human-stopped task', () => {
    const s = new TaskStore()
    const t = s.createTask({ text: 'x', ref: 'r1' }, 'general')
    s.transition(t.id, 'running', 'router')
    s.transition(t.id, 'stopped', 'human')
    expect(decideFastPath(`@${t.id} 继续`, undefined, s).kind).toBe('stopped')
  })

  it('an un-referenced message goes to Slow Path', () => {
    expect(decideFastPath('帮我加个暗色模式', undefined, new TaskStore()).kind).toBe('slow')
  })

  it('handback requeues exactly once and never returns to the same task', () => {
    const s = new TaskStore()
    const t = s.createTask({ text: 'x', ref: 'r1' }, 'general')
    const i = s.addInput(t.id, 'fan-out', '超出范围')
    expect(handback(t.id, i.id, '不属于本任务', s).requeue).toBe(true)
    expect(handback(t.id, i.id, 'again', s).requeue).toBe(false)
  })
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `pnpm vitest run tests/routing.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 写实现**

`src/core/routing.ts`：

```ts
import type { TaskStore } from './store.ts'
import type { Task } from '../types.ts'

export const parseReference = (text: string): string | null => {
  const m = text.match(/@(task-[a-z0-9]+)/)
  return m ? m[1] : null
}

export interface FastPathDecision {
  kind: 'fan-out' | 'slow' | 'stopped'
  taskId?: string
}

export function decideFastPath(
  text: string,
  selectedTaskId: string | undefined,
  store: TaskStore,
): FastPathDecision {
  const taskId = parseReference(text) ?? selectedTaskId
  if (!taskId) return { kind: 'slow' }
  const task = store.getTask(taskId)
  if (!task) return { kind: 'slow' }
  if (task.stoppedByHuman) return { kind: 'stopped', taskId }
  return { kind: 'fan-out', taskId }
}

export interface RouteItem {
  sourceRef: string
  kind: 'accept' | 'attach' | 'stop' | 'ignore'
  title?: string
  type?: string
  targetTaskId?: string
  routingNote?: string
  reason?: string
}

export interface RouteResult {
  sourceRef: string
  kind: RouteItem['kind']
  decision?: string
  taskId?: string
  reason: string
  refused?: boolean
}

export function routeDecision(item: RouteItem, store: TaskStore): RouteResult {
  const base = { sourceRef: item.sourceRef, kind: item.kind }
  if (item.routingNote && item.routingNote.trim().split(/\s+/).length > 30) {
    return { ...base, reason: 'routingNote exceeds 30 words', refused: true }
  }
  switch (item.kind) {
    case 'accept': {
      const task = store.createTask(
        { text: item.title ?? item.reason ?? '', ref: item.sourceRef },
        item.type ?? 'general',
        item.routingNote,
      )
      return { ...base, decision: 'accepted', taskId: task.id, reason: item.reason ?? '' }
    }
    case 'attach': {
      const task = item.targetTaskId ? store.getTask(item.targetTaskId) : undefined
      if (!task) return { ...base, reason: 'attach target not found', refused: true }
      if (task.stoppedByHuman) return { ...base, reason: 'task stopped by human', refused: true }
      store.transition(task.id, 'running', 'router')
      store.addInput(task.id, 'fan-out', item.reason ?? '')
      return { ...base, decision: 'attached', taskId: task.id, reason: item.reason ?? '' }
    }
    case 'stop': {
      const task = item.targetTaskId ? store.getTask(item.targetTaskId) : undefined
      if (!task) return { ...base, reason: 'stop target not found', refused: true }
      store.transition(task.id, 'stopped', 'router')
      return { ...base, decision: 'stopped', taskId: task.id, reason: item.reason ?? '' }
    }
    case 'ignore':
      store.upsertDisposition(item.sourceRef, 'ignore', undefined, item.reason)
      return { ...base, decision: 'ignored', reason: item.reason ?? '' }
  }
}

const handedBack = new Set<string>()
export function handback(
  taskId: string,
  inputId: string,
  reason: string,
  store: TaskStore,
): { requeue: boolean } {
  const key = `${taskId}:${inputId}`
  if (handedBack.has(key)) return { requeue: false }
  handedBack.add(key)
  const input = store.getTask(taskId)?.inputs.find(i => i.id === inputId)
  if (!input) return { requeue: false }
  store.upsertDisposition(inputId, 'handback', taskId, reason)
  return { requeue: true }
}
```

> 注意：`routeDecision('attach')` 要求「消息明确指向某 Task 且恰好一个匹配」由 Router 的模型判断（Slow Path）+ 本函数的 `targetTaskId` 校验共同保证；`worker_handback` 交回的消息在 `index.ts` 重新进入 Slow Path，不得再挂回原 Task（Task 8 断言）。

- [ ] **Step 4: 运行，确认通过**

Run: `pnpm vitest run tests/routing.spec.ts && pnpm typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/routing.ts tests/routing.spec.ts
git commit -m "feat: add fast-path/slow-path routing and handback"
```

---

## Task 4: WorkerSlots（并发上限与排队）

**Files:**
- Create: `src/core/slots.ts`
- Test: `tests/slots.spec.ts`

**Interfaces:**
- Consumes: `PluginConfig`（Task 1）
- Produces: `WorkerSlots` 类：`tryAcquire(kind: 'launch' | 'human'): boolean`、`release(): void`、`pendingCount(): number`、`enqueue(taskId)`、`drain(): string[]`、`runningCount(): number`；Task 5 与 Task 8 使用。

- [ ] **Step 1: 写失败测试**

```ts
// tests/slots.spec.ts
import { describe, it, expect } from 'vitest'
import { WorkerSlots } from '../src/core/slots.ts'

describe('WorkerSlots', () => {
  it('caps concurrent launches at maxWorkers', () => {
    const s = new WorkerSlots(2)
    expect(s.tryAcquire('launch')).toBe(true)
    expect(s.tryAcquire('launch')).toBe(true)
    expect(s.tryAcquire('launch')).toBe(false)
  })

  it('allows one extra slot for a human message or status request', () => {
    const s = new WorkerSlots(2)
    s.tryAcquire('launch'); s.tryAcquire('launch')
    expect(s.tryAcquire('human')).toBe(true)
    expect(s.tryAcquire('human')).toBe(false)
  })

  it('queues in creation order and wakes have priority over launches', () => {
    const s = new WorkerSlots(1)
    s.tryAcquire('launch')
    s.enqueue('task-a'); s.enqueue('task-b')
    s.enqueueWake('task-c')
    expect(s.drain()).toEqual(['task-c', 'task-a', 'task-b'])
  })
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `pnpm vitest run tests/slots.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 写实现**

```ts
export type SlotKind = 'launch' | 'human'

export class WorkerSlots {
  private running = 0
  private humanExtra = 0
  private queue: string[] = []
  private wakes: string[] = []

  constructor(private readonly maxWorkers: number) {}

  tryAcquire(kind: SlotKind): boolean {
    if (kind === 'human') {
      if (this.humanExtra >= 1 || this.running < this.maxWorkers) {
        if (this.running < this.maxWorkers) { this.running++; return true }
        if (this.humanExtra >= 1) return false
        this.humanExtra++; return true
      }
      return false
    }
    if (this.running >= this.maxWorkers) return false
    this.running++
    return true
  }

  release(): void {
    if (this.humanExtra > 0) this.humanExtra--
    else if (this.running > 0) this.running--
  }

  enqueue(taskId: string): void { if (!this.queue.includes(taskId)) this.queue.push(taskId) }
  enqueueWake(taskId: string): void { if (!this.wakes.includes(taskId)) this.wakes.push(taskId) }
  pendingCount(): number { return this.queue.length + this.wakes.length }
  runningCount(): number { return this.running }
  drain(): string[] { const out = [...this.wakes, ...this.queue]; this.wakes = []; this.queue = []; return out }
}
```

> 语义：`human` 仅在槽位满时允许 +1；未满时按普通 launch 占用一个常规槽位。`drain()` 返回顺序即启动顺序（唤醒优先），Task 5 依次对返回项 `tryAcquire('launch')`，仍满则重新 `enqueue`。

- [ ] **Step 4: 运行，确认通过**

Run: `pnpm vitest run tests/slots.spec.ts && pnpm typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/slots.ts tests/slots.spec.ts
git commit -m "feat: add bounded worker slots with wake priority"
```

---

## Task 5: SessionBridge（隔离最高风险 API）

**Files:**
- Create: `src/host/session-bridge.ts`
- Test: `tests/session-bridge.spec.ts`

**Interfaces:**
- Consumes: Task 0 的 `research/api-contract.md`、本机 `sessionController` 契约
- Produces: `SessionBridge` 类：`createWorkerSession(taskId, preset, cwd): Promise<SessionId>`、`inject(sessionId, content): Promise<void>`、`cancel(sessionId): void`、`resolveAgent(sessionId): Promise<unknown>`；Task 6 / 7 只依赖这层，不直接碰 Host API。

- [ ] **Step 1: 写失败测试（用 fake ctx，不连真实 DSH）**

```ts
// tests/session-bridge.spec.ts
import { describe, it, expect, vi } from 'vitest'
import { SessionBridge } from '../src/host/session-bridge.ts'

const makeCtx = () => ({
  sessionController: {
    create: vi.fn(async (r: any) => ({ sessionId: 'sess-1', ...r })),
    prompt: vi.fn(async () => ({ ok: true })),
    cancel: vi.fn(() => ({ ok: true })),
    resolveAgent: vi.fn(async () => ({ id: 'agent-1' })),
  },
}) as any

describe('SessionBridge', () => {
  it('creates a session with the worker preset and per-task cwd', async () => {
    const ctx = makeCtx(); const b = new SessionBridge(ctx)
    const id = await b.createWorkerSession('task-a', 'dsh-agent-orchestrator-worker', '/w/task-a')
    expect(ctx.sessionController.create).toHaveBeenCalledWith(
      expect.objectContaining({ agentPreset: 'dsh-agent-orchestrator-worker', cwd: '/w/task-a' }),
    )
    expect(id).toBe('sess-1')
  })

  it('injects a message into an arbitrary session inbox', async () => {
    const ctx = makeCtx(); const b = new SessionBridge(ctx)
    await b.inject('sess-1', 'hello')
    expect(ctx.sessionController.prompt).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'sess-1' }),
      expect.anything(),
    )
  })

  it('cancels a running turn', () => {
    const ctx = makeCtx(); const b = new SessionBridge(ctx)
    b.cancel('sess-1')
    expect(ctx.sessionController.cancel).toHaveBeenCalled()
  })
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `pnpm vitest run tests/session-bridge.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 写实现**

```ts
import type { Context } from '@deepseek-ai/cordis'

export type SessionId = string

export class SessionBridge {
  constructor(private readonly ctx: Context) {}

  async createWorkerSession(taskId: string, preset: string, cwd: string): Promise<SessionId> {
    // 形状以 research/api-contract.md 为准；SessionCreateRequest 至少含 agentPreset / cwd / title
    const result = await (this.ctx as any).sessionController.create({
      agentPreset: preset,
      cwd,
      title: `Worker ${taskId}`,
    })
    return result.sessionId as SessionId
  }

  async inject(sessionId: SessionId, content: string): Promise<void> {
    const signal = new AbortController().signal
    await (this.ctx as any).sessionController.prompt(
      { sessionId, content },
      signal,
    )
  }

  cancel(sessionId: SessionId): void {
    (this.ctx as any).sessionController.cancel({ sessionId })
  }

  async resolveAgent(sessionId: SessionId): Promise<unknown> {
    return (this.ctx as any).sessionController.resolveAgent(sessionId)
  }
}
```

> **这是最高风险封装点**。若 Task 0 核实 `prompt` 不能向任意会话注入、或 `create` 不接受 `agentPreset`，按 `research/api-contract.md` 的「退路」改为：用 `agentLoop.create` + `agents.announce` 建会话，并用 `subagents.sendMessage(sender, targetId, content, options)` 注入；`SessionBridge` 的公开签名保持不变，只改内部实现。若两种都不通，**停止实现并回报用户**，由用户决定是否调整 spec §16。

- [ ] **Step 4: 运行，确认通过**

Run: `pnpm vitest run tests/session-bridge.spec.ts && pnpm typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/host/session-bridge.ts tests/session-bridge.spec.ts
git commit -m "feat: isolate session creation and inbox injection behind SessionBridge"
```

---

## Task 6: WorkerManager（动态创建、角色配置、重试、stop）

**Files:**
- Create: `src/host/worker-manager.ts`
- Test: `tests/worker-manager.spec.ts`

**Interfaces:**
- Consumes: `SessionBridge`（Task 5）、`WorkerSlots`（Task 4）、`TaskStore`（Task 2）、`PluginConfig`（Task 1）、`prompts.buildAssignment`（Task 9，先用本任务内定义的 `buildAssignment` 常量，Task 9 完成后改成 import）
- Produces: `WorkerManager` 类，构造签名为 `new WorkerManager(deps: WorkerManagerDeps)`，其中 `WorkerManagerDeps = { ctx: Context; store: TaskStore; slots: WorkerSlots; bridge: SessionBridge; config: PluginConfig }`；方法 `launch(taskId): Promise<void>`、`deliver(taskId, content): Promise<void>`、`stop(taskId, by): void`、`pendingCount(): number`、`onSlotFree(fn): () => void`；Task 8 与 `router-tools` 调用。**Task 6 与 Task 8 必须用同一个构造签名。**

- [ ] **Step 1: 写失败测试**

```ts
// tests/worker-manager.spec.ts
import { describe, it, expect, vi } from 'vitest'
import { TaskStore } from '../src/core/store.ts'
import { WorkerSlots } from '../src/core/slots.ts'
import { WorkerManager } from '../src/host/worker-manager.ts'

const makeDeps = () => {
  const store = new TaskStore()
  const slots = new WorkerSlots(1)
  const bridge = {
    createWorkerSession: vi.fn(async (_t: string, _p: string, cwd: string) => `sess-${cwd}`),
    inject: vi.fn(async () => {}),
    cancel: vi.fn(),
    resolveAgent: vi.fn(async () => ({})),
  } as any
  const config = {
    maxWorkers: 1, routerPreset: 'r', workerPreset: 'dsh-agent-orchestrator-worker',
    roleMap: { general: { promptFragment: '你是通用执行者', toolAllowList: [], modelTier: 'strong' } },
    assessmentTimeoutMs: 120000, retry: { baseMs: 1, maxMs: 2, attempts: 3 },
  } as any
  return { store, slots, bridge, config }
}

describe('WorkerManager', () => {
  it('creates exactly one isolated session per task and delivers the original request', async () => {
    const d = makeDeps()
    const m = new WorkerManager({ ctx: {} as any, ...d })
    const t = d.store.createTask({ text: '加个暗色模式', ref: 'r1' }, 'general')
    await m.launch(t.id)
    expect(d.bridge.createWorkerSession).toHaveBeenCalledTimes(1)
    expect(d.bridge.createWorkerSession.mock.calls[0][2]).toContain(t.id)
    const injected = d.bridge.inject.mock.calls[0][1] as string
    expect(injected).toContain('加个暗色模式')
    expect(injected).not.toMatch(/验收清单|实施计划|实现步骤/)
  })

  it('does not exceed maxWorkers and queues the rest', async () => {
    const d = makeDeps(); const m = new WorkerManager({ ctx: {} as any, ...d })
    const a = d.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const b = d.store.createTask({ text: 'b', ref: 'r2' }, 'general')
    await m.launch(a.id); await m.launch(b.id)
    expect(d.bridge.createWorkerSession).toHaveBeenCalledTimes(1)
    expect(m.pendingCount()).toBe(1)
  })

  it('stop cancels the worker and marks the task stopped', async () => {
    const d = makeDeps(); const m = new WorkerManager({ ctx: {} as any, ...d })
    const t = d.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    await m.launch(t.id)
    m.stop(t.id, 'human')
    expect(d.bridge.cancel).toHaveBeenCalled()
    expect(d.store.getTask(t.id)!.state).toBe('stopped')
    expect(d.store.getTask(t.id)!.stoppedByHuman).toBe(true)
  })
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `pnpm vitest run tests/worker-manager.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 写实现**

`src/host/worker-manager.ts`：`launch` → `slots.tryAcquire('launch')`，失败则 `slots.enqueue(taskId)` 并 return；成功则 `store.transition(taskId,'running','router')` → 用 `path.join(workspaceCwd, 'tasks', taskId)` 建目录（用 `fs.mkdirSync(..., {recursive:true})`，`workspaceCwd` 从 `ctx.workingDirectory.get(session)` 或 config 注入）→ `bridge.createWorkerSession(taskId, config.workerPreset, dir)` → 写回 `Assignment.workerSessionId` → `bridge.inject(sessionId, buildAssignment(task, roleMap[task.type]))`。失败重试：瞬时错误按 `retry.baseMs` 起、翻倍至 `retry.maxMs`、最多 `retry.attempts` 次；非瞬时错误 `store.transition(taskId,'failed','host')`。`deliver` 用 `bridge.inject` + `store.addInput`。`stop` 用 `bridge.cancel` + `store.transition(taskId,'stopped',by)` + `slots.release()`。`onSlotFree` 在 `release` 后触发 `slots.drain()` 依次启动排队项。

`buildAssignment` 组装内容严格为「原始请求文本 + 来源引用 + 任务元信息 + `roleMap[type].promptFragment`」，**不得**包含实施计划、验收清单、测试清单、需求扩写。

- [ ] **Step 4: 运行，确认通过**

Run: `pnpm vitest run tests/worker-manager.spec.ts && pnpm typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/host/worker-manager.ts tests/worker-manager.spec.ts
git commit -m "feat: dynamically create isolated worker sessions with slot control"
```

---

## Task 7: ReportRelay（报告回流与去重）

**Files:**
- Create: `src/host/report-relay.ts`
- Test: `tests/report-relay.spec.ts`

**Interfaces:**
- Consumes: `TaskStore`（Task 2）、`SessionBridge`（Task 5）、`routerSessionId`（Task 8 传入）
- Produces: `ReportRelay` 类：`submit(taskId, report): Promise<void>`；`worker-tools` 调用。

- [ ] **Step 1: 写失败测试**

```ts
// tests/report-relay.spec.ts
import { describe, it, expect, vi } from 'vitest'
import { TaskStore } from '../src/core/store.ts'
import { ReportRelay } from '../src/host/report-relay.ts'

describe('ReportRelay', () => {
  it('writes the report and injects exactly one Router inbox message', async () => {
    const store = new TaskStore()
    const bridge = { inject: vi.fn(async () => {}), createWorkerSession: vi.fn(), cancel: vi.fn(), resolveAgent: vi.fn() } as any
    const relay = new ReportRelay(store, bridge, 'router-session')
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    await relay.submit(t.id, { kind: 'ready', summary: '完成', producedAt: 1 })
    await relay.submit(t.id, { kind: 'ready', summary: '完成', producedAt: 1 })
    expect(store.getTask(t.id)!.latestReport!.kind).toBe('ready')
    expect(bridge.inject).toHaveBeenCalledTimes(1)
  })

  it('never calls job_output / wait / sleep', async () => {
    const store = new TaskStore()
    const bridge = { inject: vi.fn(async () => {}), createWorkerSession: vi.fn(), cancel: vi.fn(), resolveAgent: vi.fn() } as any
    const relay = new ReportRelay(store, bridge, 'router-session')
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    await relay.submit(t.id, { kind: 'blocked', summary: '卡住', producedAt: 1 })
    expect(bridge.inject.mock.calls[0][0]).toBe('router-session')
  })

  it('does not emit a second terminal notification for a repeated milestone', async () => {
    const store = new TaskStore()
    const bridge = { inject: vi.fn(async () => {}), createWorkerSession: vi.fn(), cancel: vi.fn(), resolveAgent: vi.fn() } as any
    const relay = new ReportRelay(store, bridge, 'router-session')
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    await relay.submit(t.id, { kind: 'ready', summary: '完成', producedAt: 1 })
    await relay.submit(t.id, { kind: 'ready', summary: '完成', producedAt: 2 })
    expect(bridge.inject).toHaveBeenCalledTimes(1)
  })
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `pnpm vitest run tests/report-relay.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 写实现**

```ts
import type { TaskStore } from '../core/store.ts'
import type { SessionBridge } from './session-bridge.ts'
import type { Report } from '../types.ts'

export class ReportRelay {
  private readonly notified = new Set<string>()

  constructor(
    private readonly store: TaskStore,
    private readonly bridge: SessionBridge,
    private readonly routerSessionId: string,
  ) {}

  async submit(taskId: string, report: Report): Promise<void> {
    this.store.setReport(taskId, report)
    const terminal = report.kind !== 'progress'
    const key = `${taskId}:${report.kind}`
    if (terminal && this.notified.has(key)) return
    if (terminal) this.notified.add(key)
    await this.bridge.inject(
      this.routerSessionId,
      JSON.stringify({ type: 'worker-report', taskId, report }),
    )
  }
}
```

> 进度报告每次到达也会注入（保持 Router 可见），但终态按 `taskId:kind` 去重，避免「同一里程碑第二次终端通知」。`attention` 与 `waiting` 共用同一结构化字段，不额外注入第二份。

- [ ] **Step 4: 运行，确认通过**

Run: `pnpm vitest run tests/report-relay.spec.ts && pnpm typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/host/report-relay.ts tests/report-relay.spec.ts
git commit -m "feat: relay worker reports into the Router inbox with dedup"
```

---

## Task 8: 工具与插件入口（把一切接起来）

**Files:**
- Create: `src/host/router-tools.ts`、`src/host/worker-tools.ts`、`src/host/remote.ts`、`src/index.ts`
- Test: `tests/tools.spec.ts`、`tests/index.spec.ts`、`tests/restart.spec.ts`

**Interfaces:**
- Consumes: Task 2–7 全部；`Config`（Task 1）
- Produces: 注册到 `ctx.tools` 的 6 个工具；`ctx.remote` 面板方法；Cordis 插件 `name/inject/apply/Config`。这是第一个「端到端可跑」的交付物。
- **任务排序说明**：Task 8 的 `index.ts` import `registerPrompts`（`src/host/prompts.ts`）。该文件在 **Task 8 内先创建一个最小可编译桩**：`registerPrompts` 只注册**一个**名为 `'dsh-agent-orchestrator'` 的 section 且文本为空字符串；`buildAssignment` 只返回 `task.source.text`（不含 `source.ref`、不含 `role.promptFragment`）。Task 9 的失败测试正是断言「注册两次」「文本含硬约束」「assignment 含 ref 与 role 片段」，因此桩必然使 Task 9 的 Step 2 失败，TDD 成立。Task 9 只替换函数体、不改签名。

- [ ] **Step 1: 写失败测试**

```ts
// tests/tools.spec.ts
import { describe, it, expect, vi } from 'vitest'
import { TaskStore } from '../src/core/store.ts'
import { makeRouterTools, makeWorkerTools } from '../src/host/router-tools.ts'

describe('router/worker tools', () => {
  it('router_route accepts 1..20 items and refuses invalid ones without stopping the batch', async () => {
    const store = new TaskStore()
    const deps = makeTestDeps(store)
    const { defs } = makeRouterTools(deps)
    const route = defs.find(d => d.name === 'router_route')!
    const out: any = await route.execute({ items: [
      { sourceRef: 'r1', kind: 'accept', title: '任务一', type: 'general' },
      { sourceRef: 'r2', kind: 'accept', routingNote: 'x '.repeat(31) },
      { sourceRef: 'r3', kind: 'ignore', reason: '闲聊' },
    ] })
    expect(out.results).toHaveLength(3)
    expect(out.results[0].decision).toBe('accepted')
    expect(out.results[1].refused).toBe(true)
    expect(out.results[2].decision).toBe('ignored')
    expect(store.listTasks()).toHaveLength(1)
  })

  it('worker_report after a terminal task is refused', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'stopped', 'human')
    const deps = makeTestDeps(store)
    const { defs } = makeWorkerTools(deps)
    const report = defs.find(d => d.name === 'worker_report')!
    await expect(report.execute({ taskId: t.id, kind: 'ready', summary: 'done' })).rejects.toThrow(/terminal/)
  })

  it('a Worker cannot read another task through router_read', async () => {
    const store = new TaskStore()
    const a = store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const b = store.createTask({ text: 'b', ref: 'r2' }, 'general')
    const deps = makeTestDeps(store, a.id)
    const { defs } = makeWorkerTools(deps)
    const read = defs.find(d => d.name === 'router_read')!
    await expect(read.execute({ resource: 'task', id: b.id })).rejects.toThrow(/forbidden/)
  })
})
```

```ts
// tests/restart.spec.ts
import { describe, it, expect } from 'vitest'
import { TaskStore } from '../src/core/store.ts'

describe('restart recovery', () => {
  it('marks a running worker blocked when it cannot be confirmed alive', () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    // 模拟 restore 后的 reconcile
    store.transition(t.id, 'blocked', 'host', 'worker session not found after restart')
    expect(store.getTask(t.id)!.state).toBe('blocked')
  })
})
```

> `makeTestDeps` 在本测试文件内定义：返回 `{ store, slots, bridge, relay, workerManager, routerSessionId, actingTaskId, config }`，其中 `bridge` / `relay` / `workerManager` 用 `vi.fn()` 假实现。**不要**在测试里连真实 DSH。

- [ ] **Step 2: 运行，确认失败**

Run: `pnpm vitest run tests/tools.spec.ts tests/restart.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 写实现**

`src/host/router-tools.ts` 导出 `makeRouterTools(deps): { defs: ToolDefinition[] }`，三个工具：
- `router_route`：zod 校验 `items` 长度 1–20；逐条调 `routeDecision`（Task 3）；`accept` 成功后调 `workerManager.launch(result.taskId)`；返回 `{ results }` 保序并附 `sourceRef` / `kind`；单条 `refused` 不中断整批。
- `router_read`：`resource` ∈ `tasks|task|report|source`；Worker 侧（`actingTaskId` 存在）只能读自己的 Task，否则抛 `forbidden`。
- `router_reply`：校验 `purpose` 与 `text`；在 Router 会话内生成回复（调用 `bridge.inject(routerSessionId, ...)` 把回复作为一条 assistant-facing 消息，或按 Task 0 契约用 `sessionController.prompt` 的等价形状）；`humanAction` 透传结构化问题。

`src/host/worker-tools.ts` 导出 `makeWorkerTools(deps)`，三个工具：
- `worker_ack`：写 `Assignment.state = 'running'`。
- `worker_report`：先 `store.isTerminal(taskId)` 检查，终态抛 `TaskTerminalError`；否则 `relay.submit(taskId, report)`；`kind='waiting'` 时要求 `attention` 存在。
- `worker_handback`：调 `handback`（Task 3），`requeue=true` 时把原 Input 内容重新走 Slow Path（调 `deps.onSlowPath(content, sourceRef)`），不得再挂回原 Task。

`src/host/remote.ts` 导出两样：`makeSnapshot(store: TaskStore, cfg: PluginConfig): PanelSnapshot`（从 `store.listTasks()` 派生 `PanelTask`，`needsHuman` = `state==='waiting' || latestReport?.attention || state==='blocked' || state==='failed'`；`summary` 截断 600 字符并置 `truncated`；`elapsedMs` = `Date.now() - createdAt`；`workerSessionId` 取 `task.assignments[0].workerSessionId`）与 `registerRemote(ctx, deps): () => void`（`@Remote` 方法 `snapshot(): Promise<PanelSnapshot>` 直接返回 `makeSnapshot(deps.store, deps.cfg)`、`selectTarget(taskId)`、`stopTask(taskId)`、`openWorker(taskId)`）。形状见 `src/types.ts`。`makeSnapshot` 是纯函数，Task 11 的面板测试可直接复用。

`src/index.ts`：

```ts
import type { Context } from '@deepseek-ai/cordis'
import { Config } from './config.ts'
import { openStore } from './core/store-domain.ts'
import { WorkerSlots } from './core/slots.ts'
import { SessionBridge } from './host/session-bridge.ts'
import { WorkerManager } from './host/worker-manager.ts'
import { ReportRelay } from './host/report-relay.ts'
import { makeRouterTools } from './host/router-tools.ts'
import { makeWorkerTools } from './host/worker-tools.ts'
import { registerPrompts } from './host/prompts.ts'
import { registerRemote, makeSnapshot } from './host/remote.ts'

export const name = 'dsh-agent-orchestrator'
export const inject = ['agents', 'tools', 'systemPrompt', 'sessionPersistence',
  'storageDomain', 'webServer', 'llm', 'sessionController', 'workingDirectory']
export { Config }

export async function apply(ctx: Context, config: any): Promise<void> {
  const cfg = Config(config)
  const store = await openStore(ctx)
  const slots = new WorkerSlots(cfg.maxWorkers)
  const bridge = new SessionBridge(ctx)
  const routerSessionId = cfg.routerSessionId ?? '' // 由面板/会话选择时注入
  const relay = new ReportRelay(store, bridge, routerSessionId)
  const workerManager = new WorkerManager({ ctx, store, slots, bridge, config: cfg })

  const toolDefs = [
    ...makeRouterTools({ store, slots, bridge, relay, workerManager, routerSessionId, config: cfg }).defs,
    ...makeWorkerTools({ store, slots, bridge, relay, workerManager, routerSessionId, config: cfg, onSlowPath: () => {} }).defs,
  ]
  for (const def of toolDefs) ctx.effect(() => ctx.tools.register(def))

  ctx.effect(() => registerPrompts(ctx, cfg))
  ctx.effect(() => registerRemote(ctx, { store, cfg }))
  ctx.effect(() => workerManager.onSlotFree(() => {}))
}
```

> `cfg.routerSessionId` 不在公开 Config 里（spec §12 无此项）；实际由插件在 `session/created` 事件里识别运行 `routerPreset` 的会话并记为 Router 会话，或由面板选中时设置。**实现时以 Task 0 的 `agentPresets.presetForSession(session)` 契约为准**，不得硬编码。若该事件契约不通，退化为「第一个运行 router preset 的会话即 Router 会话」并在 `research/api-contract.md` 记录。
> 工具按 preset 作用域隔离：用 `ctx.tools.restrict(filter)`（Task 0 文档确认）把 `router_*` 限定给 router preset、`worker_*` 限定给 worker preset；若 `restrict` 不支持按 preset 过滤，则在工具执行器里检查 `presetForSession` 并结构化拒绝。

- [ ] **Step 4: 运行，确认通过**

Run: `pnpm vitest run tests/tools.spec.ts tests/restart.spec.ts && pnpm typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/host/router-tools.ts src/host/worker-tools.ts src/host/remote.ts src/host/prompts.ts src/index.ts tests/tools.spec.ts tests/index.spec.ts tests/restart.spec.ts
git commit -m "feat: wire router/worker tools, remote and plugin entry"
```

---

## Task 9: 系统提示词与角色片段

**Files:**
- Create: `src/host/prompts.ts`、`prompts/router.md`、`prompts/worker.md`
- Test: `tests/prompts.spec.ts`

**Interfaces:**
- Consumes: `PluginConfig.roleMap`（Task 1）、`systemPrompt.section`（Task 0）
- Produces: `registerPrompts(ctx, cfg): () => void`、`buildAssignment(task, role: RoleConfig): string`（Task 6 使用，替换 Task 6 的本地占位常量）。

- [ ] **Step 1: 写失败测试**

```ts
// tests/prompts.spec.ts
import { describe, it, expect, vi } from 'vitest'
import { registerPrompts, buildAssignment } from '../src/host/prompts.ts'

describe('prompts', () => {
  it('registers two non-empty sections carrying the hard constraints', () => {
    const calls: any[] = []
    const ctx = { systemPrompt: { section: vi.fn((s: any) => { calls.push(s); return () => {} }) } } as any
    const dispose = registerPrompts(ctx, { roleMap: { general: { promptFragment: '通用', toolAllowList: [], modelTier: 'strong' } } } as any)
    expect(ctx.systemPrompt.section).toHaveBeenCalledTimes(2)
    const text = calls.map(c => c.text).join('\n')
    expect(text).toContain('不扩写需求')
    expect(text).toContain('报告自己到达')
    expect(text).toContain('结构化汇报')
    dispose()
  })

  it('builds an assignment from the original request without a plan', () => {
    const text = buildAssignment(
      { id: 'task-a', source: { text: '加个暗色模式', ref: 'msg-1' } } as any,
      { promptFragment: '你是执行者', toolAllowList: [], modelTier: 'strong' },
    )
    expect(text).toContain('加个暗色模式')
    expect(text).toContain('msg-1')
    expect(text).toContain('你是执行者')
    expect(text).not.toMatch(/验收清单|实施计划|实现步骤|测试用例清单/)
  })
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `pnpm vitest run tests/prompts.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 写实现**

`prompts/router.md` 内容（要点逐条来自 spec §9.3 与原型 `prompts/orchestrator.md` / `dispatch.md`）：只评估与路由、不扩写需求、不调查技术细节、不把请求改写成计划、报告自己到达不要等待、叫停优先、attach 必须明确指向某任务、Worker 报 blocked 不构成 stop 理由、终态结果或结构化 attention 才回复用户、不重复已通知的里程碑。

`prompts/worker.md` 内容：从原始请求自行推导需求、不与用户直接对话、结构化汇报（`worker_report`）、超出范围用 `worker_handback` 交回、终态前必须给一次 Report、`waiting` 必须带 `attention`。

`src/host/prompts.ts`：`registerPrompts` 用 `ctx.systemPrompt.section({ name, order, text })` 注册两段，返回 dispose；`buildAssignment(task, role)` 拼装「原始请求 + source.ref + 任务元信息 + role.promptFragment」，不含任何计划文本。

- [ ] **Step 4: 运行，确认通过**

Run: `pnpm vitest run tests/prompts.spec.ts && pnpm typecheck`
Expected: PASS

- [ ] **Step 5: 替换 Task 6 的占位并 Commit**

把 `src/host/worker-manager.ts` 里的本地 `buildAssignment` 常量替换为 `import { buildAssignment } from './prompts.ts'`，重跑 `pnpm vitest run tests/worker-manager.spec.ts` 确认仍 PASS。

```bash
git add src/host/prompts.ts prompts/router.md prompts/worker.md src/host/worker-manager.ts tests/prompts.spec.ts
git commit -m "feat: add router/worker system prompts and role fragments"
```

---

## Task 10: cordis.patch.yml 两个 preset 的精确裁剪

**Files:**
- Create: `cordis.patch.yml`、`tests/bundle-patch.spec.ts`
- Test: `tests/bundle-patch.spec.ts`

**Interfaces:**
- Consumes: 原型 `research/cordis.patch.yml`（已下载）、Task 0 的 `agentPresets` 契约
- Produces: 可安装的 patch；测试断言两个 preset 的工具集与 spec §10 一致。

- [ ] **Step 1: 写失败测试**

```ts
// tests/bundle-patch.spec.ts
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')

describe('cordis.patch.yml', () => {
  it('defines both presets with the fixed ids', () => {
    expect(patch).toContain('id: dsh-agent-orchestrator-router')
    expect(patch).toContain('id: dsh-agent-orchestrator-worker')
    expect(patch).toContain('name: \'@deepseek-ai/dsh-agent-preset\'')
  })

  it('gives the router no write tools and 5s shell/job waits', () => {
    const router = patch.split('id: dsh-agent-orchestrator-router')[1].split('id: dsh-agent-orchestrator-worker')[0]
    expect(router).toContain('write: false')
    expect(router).toContain('edit: false')
    expect(router).toContain('timeoutMs: 5000')
    expect(router).toContain('waitTimeoutMs: 5000')
    expect(router).not.toContain('tool-subagent')
    expect(router).not.toContain('tool-web')
    expect(router).not.toContain('tool-fs-search')
  })

  it('gives the worker execution tools but no cross-session messaging', () => {
    const worker = patch.split('id: dsh-agent-orchestrator-worker')[1]
    expect(worker).toContain('tool-fs')
    expect(worker).toContain('tool-fs-search')
    expect(worker).toContain('tool-subagent')
    expect(worker).toContain('tool-todo')
    expect(worker).not.toContain('tool-ask-user')
  })
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `pnpm vitest run tests/bundle-patch.spec.ts`
Expected: FAIL（`cordis.patch.yml` 不存在）

- [ ] **Step 3: 写 `cordis.patch.yml`**

以 `research/cordis.patch.yml` 为模板（已下载的原型文件），保留其 `- insert:` 结构、`@deepseek-ai/dsh-agent-preset` 行、`cordis:group` + `isolate` 写法、`!!js process.platform === 'win32'` 的 Windows/非 Windows 开关、`compaction` 组的 `thresholdChars: 8192 / headChars: 4096 / tailChars: 1024`、`tool-jobs` 的 `waitTimeoutMs: 5000 / maxWaitTimeoutMs: 5000`。改动：
- 插件行：`id: dsh-agent-orchestrator` / `name: dsh-agent-orchestrator`，另加一行 Client 半 `id: dsh-agent-orchestrator-client` / `name: dsh-agent-orchestrator/client`。
- router preset：`id: dsh-agent-orchestrator-router`、`order: 91`、`name: dsh-agent-orchestrator 主 Session`、`description: ...不供手动选择`；plugin 列表严格按 spec §10 第一项，去掉 persona / delegation / tool-web / tool-todo / tool-fs-search；`tool-fs` 带 `write: false, edit: false`。
- worker preset：`id: dsh-agent-orchestrator-worker`、`order: 90`、`name: dsh-agent-orchestrator 执行器`；plugin 列表严格按 spec §10 第二项；`tool-web` 带 `fetch: false`；`delegation` 组里 `tool-subagent` 的 `agentPreset: standard`。
- 为两个 preset 各加一行注册本插件工具组的引用（`name: dsh-agent-orchestrator` / `dsh-agent-orchestrator/tools` 之类，具体模块名以 Task 0 的 `tools.restrict` / preset 工具挂载方式为准；若 patch 无法挂工具，则由 `src/index.ts` 用 `ctx.tools.restrict` 按 preset 过滤，patch 里不写工具行）。

> 若 Task 0 核实 patch 里不能用 `@deepseek-ai/dsh-agent-preset` 定义 preset，改用 `agentPresets.register(definition)` 在 `src/index.ts` 注册，并把本测试改为断言 `src/index.ts` 里的 preset 定义对象。

- [ ] **Step 4: 运行，确认通过**

Run: `pnpm vitest run tests/bundle-patch.spec.ts && pnpm typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add cordis.patch.yml tests/bundle-patch.spec.ts
git commit -m "feat: declare router/worker presets with structural tool trimming"
```

---

## Task 11: Web 面板（Client 半）

**Files:**
- Create: `src/client/index.tsx`、`src/client/panel.tsx`、`src/client/api.ts`、`src/client/client.css`、`locale/en.json`、`locale/zh.json`
- Test: `tests/panel.spec.tsx`

**Interfaces:**
- Consumes: `PanelSnapshot` / `PanelTask`（Task 2）、`src/host/remote.ts` 的 `@Remote` 方法（Task 8）、Client Slots 契约（Task 0）
- Produces: `sidebar` 入口 `Super Agent` → `main[key=super-agent]` 面板；`selectTarget` / `stopTask` / `openWorker` 动作。

- [ ] **Step 1: 写失败测试（jsdom）**

```tsx
// tests/panel.spec.tsx
// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { deriveNeedsHuman, formatElapsed } from '../src/client/panel.tsx'

describe('panel helpers', () => {
  it('flags waiting / attention / blocked / failed as needing a human', () => {
    expect(deriveNeedsHuman({ state: 'waiting', summary: '' } as any)).toBe(true)
    expect(deriveNeedsHuman({ state: 'ready', attention: { question: 'q' } } as any)).toBe(true)
    expect(deriveNeedsHuman({ state: 'blocked', summary: '' } as any)).toBe(true)
    expect(deriveNeedsHuman({ state: 'failed', summary: '' } as any)).toBe(true)
    expect(deriveNeedsHuman({ state: 'running', summary: '' } as any)).toBe(false)
  })

  it('formats elapsed time', () => {
    expect(formatElapsed(65000)).toBe('1m')
    expect(formatElapsed(5000)).toBe('5s')
  })
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `pnpm vitest run tests/panel.spec.tsx`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 写实现**

`src/client/api.ts`：`snapshot()` / `selectTarget(taskId)` / `stopTask(taskId)` / `openWorker(taskId)` 调用 Host `@Remote`，形状以 Task 0 文档为准（用 `ctx.remote` 生成的命名空间）；失败时返回 `null`，控制路径不受影响。

`src/client/panel.tsx`：导出 `deriveNeedsHuman(task)`、`formatElapsed(ms)` 与 `Panel` 组件。组件渲染：顶部 `running / maxWorkers`、排队数、待人工决定数；任务列表按 `needsHuman` 置顶，每行显示 id、type、state、耗时、Worker 会话链接、截断 summary（截断时显示「查看原始请求」指针）；每行操作按钮「打开 Worker 会话」「设为追问目标」「停止」「查看原始请求」。不做实时日志流、设置向导、图表。

`src/client/index.tsx`：按 Task 0 文档注册 `sidebar` 入口与 `main` keyed Slot（key `super-agent`），点击入口调 `ctx.layout.selectPanel('super-agent')`；`ctx.locale.register` 加载 `locale/en.json` / `locale/zh.json`。`dsh.client.inject` 依赖列表见 `package.json`。

`locale/*.json`：`panel.title`、`panel.running`、`panel.queued`、`panel.needsHuman`、`task.openWorker`、`task.selectTarget`、`task.stop`、`task.viewSource` 等键，中英各一份。

- [ ] **Step 4: 运行，确认通过**

Run: `pnpm vitest run tests/panel.spec.tsx && pnpm typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/client/ locale/ tests/panel.spec.tsx
git commit -m "feat: add Super Agent sidebar entry and task panel"
```

---

## Task 12: 端到端串联、构建、安装与真实验证

**Files:**
- Create: `README.md`、`docs/DETAIL.md`、`icon.svg`、`docs/preview.svg`、`tests/e2e.spec.ts`
- Test: `tests/e2e.spec.ts`

**Interfaces:**
- Consumes: Task 1–11 全部
- Produces: `pnpm check` 通过、bundle 可安装、真实 GUI 里一条请求走通。

- [ ] **Step 1: 写端到端测试（纯内存，不连 DSH）**

```ts
// tests/e2e.spec.ts
import { describe, it, expect, vi } from 'vitest'
import { TaskStore } from '../src/core/store.ts'
import { decideFastPath, routeDecision } from '../src/core/routing.ts'
import { WorkerSlots } from '../src/core/slots.ts'
import { ReportRelay } from '../src/host/report-relay.ts'

describe('end-to-end in-memory flow', () => {
  it('accept -> launch -> report -> fast-path follow-up', async () => {
    const store = new TaskStore()
    const slots = new WorkerSlots(3)
    const bridge = { inject: vi.fn(async () => {}), createWorkerSession: vi.fn(), cancel: vi.fn(), resolveAgent: vi.fn() } as any
    const relay = new ReportRelay(store, bridge, 'router-session')

    const r = routeDecision({ sourceRef: 'msg-1', kind: 'accept', title: '加个暗色模式', type: 'general' }, store)
    expect(r.taskId).toBeDefined()
    expect(slots.tryAcquire('launch')).toBe(true)
    store.transition(r.taskId!, 'running', 'router')

    await relay.submit(r.taskId!, { kind: 'ready', summary: '完成', producedAt: 1 })
    expect(store.getTask(r.taskId!)!.latestReport!.kind).toBe('ready')

    const d = decideFastPath(`@${r.taskId} 再改一下`, undefined, store)
    expect(d.kind).toBe('fan-out')
  })
})
```

- [ ] **Step 2: 运行，确认通过**

Run: `pnpm vitest run tests/e2e.spec.ts`
Expected: PASS

- [ ] **Step 3: 全量检查与构建**

Run: `pnpm check`
Expected: `typecheck` PASS、`vitest run` 全部 PASS、`tsdown` 构建出 `lib/index.js` / `lib/client.js` / `.d.ts`。任一失败按失败信息修复后重跑，**不得**跳过 typecheck 或删测试。

- [ ] **Step 4: 安装到当前 profile 并核实版本**

Run（用 `plugin_manager`，动作需 danger-full-access）：

```
plugin_manager list_bundles   # 确认目标与版本
plugin_manager install_bundle target=<本地路径或 spec>  # 具体 target 以 list_plugins/list_bundles 结果为准
plugin_manager set_bundle target=dsh-agent-orchestrator enabled=true
```

检查 `engines.dsh` 与本机 `0.2.2-rc.3` 的匹配。**若 `plugin_manager` 报版本不满足，按 spec §14.7 如实告知用户，不要调用 `set_version_exemption`。**

- [ ] **Step 5: 真实 GUI 验证（人工配合）**

1. 刷新现有 GUI `http://127.0.0.1:54842`（不启动替代服务器）。若 `pnpm run dev:web` 正从同一 checkout 运行，client 半可 HMR；否则需重建 Web artifacts 并刷新。
2. 新建/选中运行 `dsh-agent-orchestrator-router` preset 的会话，发一条真实请求（如「帮我给这个仓库加一个 README」）。
3. 确认：侧栏 `Super Agent` 面板出现 Task → Worker 会话可打开 → Worker 报告回流 → Router 在会话内回复 → 发 `@<taskId> 再补一句` 时消息直达该 Worker 且 Router 不重新推理。
4. 把实际观察（含失败项）写入 `README.md` 的「验证记录」小节。

- [ ] **Step 6: Commit**

```bash
git add README.md docs/DETAIL.md icon.svg docs/preview.svg tests/e2e.spec.ts lib/
git commit -m "feat: complete router/worker bundle, build and end-to-end verification"
```

---

## Self-Review（写计划后自查结果）

**Spec coverage**（逐节对照 spec）：

| spec 节 | 覆盖任务 |
|---|---|
| §2 依据与规则 | Task 0（API 核实）、Task 9（提示词硬约束）、Task 10（结构性裁剪）、Task 7（报告自己到达）、Task 6（5 秒/不扩写） |
| §3 术语 / §4 范围与决定 | Global Constraints 全量抄录；Task 1（默认 3）、Task 4（槽位）、Task 3（两级路由）、Task 11（面板） |
| §5 架构分层 | Task 5（SessionBridge）、Task 8（index 接线）、Task 11（Client）；Task 0 已记录「为何不用 agentTeams/subagents」 |
| §6 组件 | Task 2（TaskStore）、Task 6（WorkerManager）、Task 7（ReportRelay）、Task 8（RouterTools/WorkerTools）、Task 11（面板）、Task 9（提示词） |
| §7 数据模型 | Task 2（`src/types.ts` 逐字段） |
| §8 数据流 | Task 3 + Task 8 + Task 12 端到端测试 |
| §9 工具契约 | Task 8（6 个工具 + 越权结构化拒绝） |
| §10 Preset 裁剪 | Task 10（含 bundle-patch 测试） |
| §11 错误处理 | Task 4（槽位）、Task 6（重试）、Task 7（去重）、Task 2（终态拒绝）、Task 8（重启恢复）、Task 11（Remote 降级） |
| §12 Config | Task 1（`src/config.ts`） |
| §13 测试策略 | Task 2/3/4/7/8/10/11/12 的测试逐条对应 spec 表格 |
| §14 实现前验证清单 | Task 0 集中处理全部 8 项（含 app.asar 文档读取与 engines 版本） |
| §15 交付安装 | Task 12 |
| §16 风险 | Task 0（最高风险 spike + 退路）、Task 1（不擅自版本豁免）、Global Constraints |

**无缺口。**

**Placeholder scan**：全计划无 `TBD` / `TODO` / `implement later` / `add appropriate error handling` / `Similar to Task N` / 未定义类型引用。所有代码步骤给出真实代码或真实文件路径 + 逐字段说明；Task 0/5/8/10 中「以 research/api-contract.md 为准」是**有明确核实任务与退路的契约边界**，不是占位符，且已在对应步骤写明「若不通怎么办」。

**Type consistency**：`Task` / `Assignment` / `Input` / `Report` / `PanelSnapshot` / `PanelTask` 全部在 Task 2 的 `src/types.ts` 定义且后续任务引用一致；`Config({}).maxWorkers === 3`、`makeTaskId()` 前缀 `task-`、`TaskStore.createTask/transition/addInput/setReport/getTask/listTasks/isTerminal/upsertDisposition`、`WorkerSlots.tryAcquire/release/enqueue/enqueueWake/drain`、`SessionBridge.createWorkerSession/inject/cancel/resolveAgent`、`WorkerManager.launch/deliver/stop/pendingCount/onSlotFree`、`ReportRelay.submit`、`routeDecision`/`decideFastPath`/`handback`、`makeRouterTools`/`makeWorkerTools` 返回的 `defs`、Remote 的 `PanelSnapshot` 形状，在定义任务与使用任务中拼写与签名一致。

**一处需在 Task 8 留意**：`cfg.routerSessionId` 不是公开 Config 字段，计划已写明由 `agentPresets.presetForSession` / `session/created` 识别，不得硬编码；Task 0 需核实该事件契约。
