# dsh-agent-orchestrator Phase 2: Persistence, Watchdog, Relay Backoff, Sidebar Tree — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 dsh-agent-orchestrator 从「演示可用」到「放心挂机」：Task 状态持久化、Worker 卡死自动收尾、报告回流退避重试、侧栏内联任务树。

**Architecture:** 四项独立能力：① 用 DSH 官方 `storageDomain`（DomainSpec + KvTable，实例 API 已在运行时确认）替换纯内存 `openStore/restoreStore`，任务重启不丢；② 机械 Watchdog（60s 巡检 / 15min 静默中断 / 30min 排队提醒），心跳取 `session/event` 保证流式 Worker 不被误杀；③ ReportRelay 投递失败退避（1s→5s→30s→5min，10 次放弃），Router 会话未识别或暂不可用也能补投终态通知；④ 侧栏内联任务树（DOM 注入，不动宿主行），排队/运行任务在左侧直接可见。

**Tech Stack:** TypeScript, DSH `storageDomain` (defineDomain/domainTable/KvTable), zod, DSH core events (`session/event`, `api-session/status`), Cordis ctx.effect/ctx.on, Client DOM 注入（仅此一项，参照 zhuanglaihong/dsh-agent-orchestrator 的去假设做法）.

**Spec:** `docs/superpowers/specs/2026-11-13-router-worker-design.md`（一期 spec，二期在它的 §8/§11 基础上扩展：§8 补 Watchdog 外部控制回路，§11 补真实持久化）。

## Global Constraints

- 《分工必须结构性》始终成立：任何新能力不得给 Router preset 添加执行类工具（subagent、web、写文件），不得给 Worker preset 添加 ask-user / 跨会话消息。
- 状态机不变：`ready`/`failed` 仍是可复活（attach→running），`stopped` 是唯一终态；`complete()` 是槽位唯一释放所有者。
- 所有资源用 `ctx.effect` / `ctx.on` 注册并在卸载时清理。
- 测试必须可在无 DSH 运行时下运行（fake ctx / 注入依赖），失败先写测试。
- 构建验证用 `node scripts/build.mjs`（`pnpm build` 在本机坏：exit 126 静默）；`pnpm vitest run` 全绿 + `pnpm typecheck` 0 错误。
- `runningCount()` 只计普通槽位，Watchdog 巡检不得把它当「live 会话数」。
- 新配置必须进 `Config` schema（schemastery object），默认值满足向后兼容（已有 profile 不破坏）。
- 不改 preset 的 `order`（90/91）、不改 bundle 名、不改 client 加载形态（扁平 `lib/client.js` IIFE、loader id=包名、`exports["./client"]` 字符串）。

---

### Task 1: 持久化 — storageDomain 落地（重启不丢任务）

**结论（controller，2026-11-23）**：Task 0 一期裁决「Domain 实例 API 未验证，接真实存储是 fabrication」现已翻案——`cordis_inspect`（host Service.storageDomain）给出完整实例契约：`Domain`（`table(name): KvTable`、`close()`）、`KvTable`（`get/put/delete/deleteMany/update/entries/keys/size`）、`DomainSpec`（`name/version/tables/...`）。但 `@deepseek-ai/dsh-storage-domain` **包本体在 workspace 与 profile 均不可解析**（MODULE_NOT_FOUND），所以本任务**不 import 该包**，改为在 bundle 内自声明最小 `StorageDomainLike` 接口（模式同一期 SessionBridge 的 `asHostSessionId` 品牌处理）。运行时用的是 `ctx.storageDomain`（已在 `src/index.ts` 的 `inject` 列表）。

**Files:**
- Modify: `src/core/store-domain.ts`（实现 domain-backed `InjectableKv` 工厂 + open/restore 接真实 domain）
- Test: `tests/store-domain.spec.ts`（新增 domain-backed 往返测试，用 fake Domain 模拟 KvTable 语义）
- Modify: `src/index.ts:46`（`inject` 已含 `'storageDomain'`，无需改；仅确认 `restoreStore(ctx)` 调用点不破坏）

**Interfaces:**
- Consumes: `TaskStore.onPersist(fn) / load(snapshot)`（`src/core/store.ts:40-62`，签名不变）；`ctx.storageDomain.open(spec)` 返回 `Domain`（契约见上）。
- Produces:
  - `interface StorageDomainLike { open(spec: StorageDomainSpecLike): Promise<StorageDomainHandleLike> }`（自声明最小面）
  - `interface StorageDomainHandleLike { table(name: string): StorageKvTableLike; close(): Promise<void> }`
  - `interface StorageKvTableLike { get(key: string): unknown; put(key: string, value: unknown): Promise<void>; entries(): IterableIterator<[string, unknown]> }`
  - `export function domainKv(ctx: Context, domain?: StorageDomainLike): Promise<{ kv: InjectableKv; dispose: () => Promise<void> }>` —— 打开/复用 domain，把一张表包装成 `InjectableKv`
  - `openStore/restoreStore` 签名**不变**：`(ctx: Context, kv?: InjectableKv): Promise<TaskStore>`。`kv` 缺省时（生产路径）内部用 domain-backed kv；显式传入（测试路径）保持一期行为。

- [ ] **Step 1: 写失败测试**——在 `tests/store-domain.spec.ts` 追加：

```ts
// 新增 import 保持现有测试不破坏；domain-backed 用 fake domain 断言往返。
class FakeKvTable {
  private m = new Map<string, unknown>()
  get(k: string) { return this.m.get(k) }
  async put(k: string, v: unknown) { this.m.set(k, v) }
  entries() { return this.m.entries() }
}
class FakeDomain {
  constructor(private tables = new Map<string, FakeKvTable>()) {}
  table(name: string) {
    let t = this.tables.get(name)
    if (!t) { t = new FakeKvTable(); this.tables.set(name, t) }
    return t
  }
  async close() {}
}

it('domainKv persists and restores through a domain-backed kv', async () => {
  const tables = new Map<string, FakeKvTable>()
  const domain = new FakeDomain(tables)
  const ctx = {} as Context // ctx 仅用于占位（一期已 void）
  const { kv, dispose } = await domainKv(ctx, domain as unknown as StorageDomainLike)
  const store = await openStore(ctx, kv)
  const task = store.createTask({ text: 'hello', ref: 'ref-1' }, 'code')
  store.transition(task.id, 'running', 'router')
  await store.persist?.() // 若 persist 为私有，通过触发一次状态变更（transition 已触发）
  await dispose()

  const { kv: kv2 } = await domainKv(ctx, domain as unknown as StorageDomainLike)
  const restored = await restoreStore(ctx, kv2)
  const t = restored.getTask(task.id)
  expect(t?.state).toBe('running')
  expect(t?.source.text).toBe('hello')
})
```

- [ ] **Step 2: 运行确认失败**——`pnpm vitest run tests/store-domain.spec.ts`（用 JSON reporter 或确认 `domainKv` 未定义报错）。

- [ ] **Step 3: 实现 `domainKv` + 改造 `openStore/restoreStore`**——`src/core/store-domain.ts`：

```ts
// —— 自声明最小 storageDomain 面（包本体不可解析；契约来自 cordis_inspect）——
export interface StorageKvTableLike {
  get(key: string): unknown
  put(key: string, value: unknown): Promise<void>
  entries(): IterableIterator<[string, unknown]>
}
export interface StorageDomainHandleLike {
  table(name: string): StorageKvTableLike
  close(): Promise<void>
}
export interface StorageDomainSpecLike {
  readonly name: string
  readonly version: number
  readonly tables: Record<string, { readonly valueSchema: unknown }>
}
export interface StorageDomainLike {
  open(spec: StorageDomainSpecLike): Promise<StorageDomainHandleLike>
}

const DOMAIN_NAME = 'dsh-agent-orchestrator'
const TABLE = 'kv'
// single record key inside the kv table (keeps TaskStore's whole-snapshot JSON)
const RECORD_KEY = 'tasks-v1'

/** Open the storageDomain (or an injected fake) and return an InjectableKv backed by one table. */
export async function domainKv(
  ctx: Context,
  domain?: StorageDomainLike,
): Promise<{ kv: InjectableKv; dispose: () => Promise<void> }> {
  const opened = await (domain ?? (ctx as Context & { storageDomain?: StorageDomainLike }).storageDomain)
    ?.open({
      name: DOMAIN_NAME,
      version: 1,
      tables: { [TABLE]: { valueSchema: { /* JSON string passthrough */ } } },
    })
  if (!opened) {
    // storageDomain 缺席时优雅降级为内存 kv（一期行为），仅告警不崩溃
    console.warn('[dsh-agent-orchestrator] storageDomain unavailable; tasks will NOT survive restart')
    const backing = new Map<string, unknown>()
    return {
      kv: { get: k => backing.get(k), set: (k, v) => { backing.set(k, v) } },
      dispose: async () => {},
    }
  }
  const table = opened.table(TABLE)
  return {
    kv: {
      get: (k: string) => table.get(k),
      set: (k: string, v: unknown) => table.put(k, v),
    },
    dispose: () => opened.close(),
  }
}
```

`openStore` / `restoreStore` 改为缺省 kv 时走 `domainKv`：

```ts
export async function openStore(ctx: Context, kv?: InjectableKv): Promise<TaskStore> {
  const medium = kv ?? (await domainKv(ctx)).kv
  return attach(new TaskStore(), medium)
}

export async function restoreStore(ctx: Context, kv?: InjectableKv): Promise<TaskStore> {
  const opened = kv === undefined ? await domainKv(ctx) : { kv, dispose: async () => {} }
  const store = new TaskStore()
  const raw = await opened.kv.get(KEY)
  if (typeof raw === 'string') store.load(JSON.parse(raw))
  attach(store, opened.kv)
  // domain 生命周期：插件卸载时关闭（幂等，重复 close 无害——catalog 确认）
  void ctx.effect?.(() => () => { void opened.dispose() })
  return store
}
```

- [ ] **Step 4: 运行确认通过**——`pnpm vitest run`（全量），新增测试通过且不破坏既有 store-domain 测试。

- [ ] **Step 5: 构建验证**——`node scripts/build.mjs` 输出 `build: ok — lib/index.mjs + lib/client.js produced`；`pnpm typecheck` 0 错误。

- [ ] **Step 6: 提交**——`git add src/core/store-domain.ts tests/store-domain.spec.ts && git commit -m "feat: persist task state through the storageDomain facility"`

**已知取舍（写进报告）**：
- `ctx` 一期被 `void`，现在 `restoreStore` 用它注册 dispose effect——签名不变，行为更完整。
- storageDomain 缺席时降级内存并告警（与一期 `runtime: false` 语义一致），**功能全在只是重启失忆**——对应 zhuanglaihong 的「node:sqlite 打不开降级内存」。
- `valueSchema` 传 `{}`（JSON 字符串透传）：TaskStore 整包序列化为 `{tasks, dispositions}` JSON 存单 key `RECORD_KEY`，保持一期 `KEY = 'dsh-agent-orchestrator/tasks-v1'` 读取兼容。

---

---

### Task 2: Watchdog — Worker 卡死自动收尾

**问题**：Worker 会话静默卡住（模型不返回、turn 结束却漏发报告）时，Task 永远停在
`running`：槽位不释放，池子被占满后新任务只能永久排队。

**心跳来源**：`session/event`（任一事件即证明该 Worker 仍在产出，流式回复不会被误杀）。

**巡检动作**（`sweepMs` 一次，只看 `running` 且有 Worker 会话的 Task）：

| 判据 | 动作 |
|---|---|
| 静默 > `silenceMs` | `bridge.cancel` 中断该会话 → `workerManager.complete` 释放槽位 → Task `blocked`（原因 `worker silent`，可 attach 复活，不是终态 `stopped`） |
| 排队 > `queueRemindMs` | 向 Router 注入一次提醒（每个 Task 只提醒一次） |

**约束**：
- 静默判定的基线是 `max(最后活动时间, task.updatedAt)`：新建 Task 尚未产生事件时不能被立刻判死。
- `blocked` 而非 `failed`：人可在面板看到并决定 attach 复活或 stop（spec §11「仍无则 failed」留给下一层的报告探询）。
- Watchdog 关闭时零行为（`watchdog.enabled = false`）。
- 巡检不读 `runningCount()` 当「live 会话数」（Global Constraints）。

**验收**：
- [ ] 静默超时的 running Task 被 cancel + blocked + 释放槽位；
- [ ] 有事件心跳的 Task 不被误杀（即使创建已久）；
- [ ] 非 running / 无 Worker 会话的 Task 不受影响；
- [ ] 重排后槽位可被排队任务接管；
- [ ] 配置关闭时 sweep 不产生任何写操作。