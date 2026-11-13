import type { Context } from '@deepseek-ai/cordis'
import { TaskStore } from './store.ts'

const KEY = 'dsh-router-worker/tasks-v1'

// CONTROLLER RULING (fix round 1, binding): Task 0's research/api-contract.md
// documents the DomainSpec DECLARATION shape but NOT the `Domain` instance
// methods, and @deepseek-ai/dsh-storage-domain is NOT installed in this bundle
// (MODULE_NOT_FOUND). Wiring the real Domain API here would be fabrication.
//
// Therefore openStore/restoreStore are PURE injectable-persist factories: they
// NEVER touch ctx.storageDomain (no open/get/set) and own an in-memory KV Map
// wired to TaskStore.onPersist/load. Real persistence wiring is DEFERRED to
// Task 8, which must first verify the real `Domain` instance API.
//
// `ctx` is intentionally unused here (kept so Task 8's `openStore(ctx)` call
// site keeps the brief's signature). An optional injectable KV (2nd param) lets
// tests share one medium across open/restore; the brief's `makeFakeDomain()`
// fake fits it directly. No cast hides anything from typecheck.

export interface InjectableKv {
  get(key: string): unknown
  set(key: string, value: unknown): void | Promise<void>
}

function makeKv(kv?: InjectableKv): InjectableKv {
  if (kv) return kv
  const data = new Map<string, unknown>()
  return {
    get: (k: string) => data.get(k),
    set: (k: string, v: unknown) => { data.set(k, v); return Promise.resolve() },
  }
}

function attach(store: TaskStore, kv: InjectableKv): TaskStore {
  store.onPersist((tasks, dispositions) =>
    kv.set(KEY, JSON.stringify({ tasks, dispositions })))
  return store
}

export async function openStore(ctx: Context, kv?: InjectableKv): Promise<TaskStore> {
  void ctx
  return attach(new TaskStore(), makeKv(kv))
}

export async function restoreStore(ctx: Context, kv?: InjectableKv): Promise<TaskStore> {
  void ctx
  const medium = makeKv(kv)
  const store = new TaskStore()
  const raw = await medium.get(KEY)
  if (typeof raw === 'string') store.load(JSON.parse(raw))
  return attach(store, medium)
}
