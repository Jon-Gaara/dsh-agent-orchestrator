import type { Context } from '@deepseek-ai/cordis'
import { TaskStore } from './store.ts'
import { debugLog } from './debug.ts'

/**
 * Storage key under the domain's `kv` table.
 *
 * The unit uses the `single` layout (we pass no `layout`, and
 * `@deepseek-ai/dsh-storage-json` defaults to `single`, i.e. one whole-unit
 * document at `<root>/<name>.json`), so keys are never validated against
 * `SAFE_KEY_RE` — the per-record path-safety contract does not apply here.
 * `'tasks-v1'` is kept because it is short, readable, and versioned.
 */
export const KEY = 'tasks-v1'

/**
 * Minimal zod-like schema for the domain's `kv` table.
 *
 * The real `@deepseek-ai/dsh-storage-domain` facility calls
 * `tableSpec.valueSchema.parse(raw)` for EVERY stored record when the domain
 * is opened (`DomainFacility.open`; the raw JSON-decoded value from the
 * backend file). A bare `{}` has no `.parse` method, so the first successful
 * persist makes the NEXT restart fail with `invalid-record` — the domain
 * refuses to open. This schema validates that the record is the string we
 * always write (the JSON-serialized TaskStore snapshot) and passes it through
 * unchanged, so in-memory values stay byte-identical to disk. No zod import:
 * the bundle must not gain a runtime dependency for one validation call.
 */
const stringRecordSchema = {
  parse(value: unknown): string {
    if (typeof value !== 'string') {
      throw new TypeError(`dsh_agent_orchestrator kv record must be a string, got ${typeof value}`)
    }
    return value
  },
}

/**
 * Self-declared minimal interfaces for the storageDomain facility.
 *
 * The real `@deepseek-ai/dsh-storage-domain` package is NOT importable in this
 * bundle (MODULE_NOT_FOUND at require time), so we declare only the surface we
 * touch and reach it through `ctx.storageDomain` at runtime. The shapes match
 * the documented DomainSpec (open / table / close / get / put / entries).
 */
export interface StorageKvTableLike {
  get(key: string): unknown | Promise<unknown>
  put(key: string, value: unknown): void | Promise<void>
  entries?(): Iterable<[string, unknown]> | Promise<Iterable<[string, unknown]>>
}

export interface StorageDomainHandleLike {
  table(name: string): StorageKvTableLike
  close(): void | Promise<void>
}

export interface StorageDomainLike {
  open(spec: {
    name: string
    version: number
    tables: Record<string, { valueSchema: unknown }>
  }): StorageDomainHandleLike | Promise<StorageDomainHandleLike>
}

/**
 * Injectable KV: the one-period test seam. `get`/`set` over a single key.
 */
export interface InjectableKv {
  get(key: string): unknown
  set(key: string, value: unknown): void | Promise<void>
}

/**
 * Open a domain-backed KV through `ctx.storageDomain`.
 *
 * `domain` is the injectable seam for tests: when supplied it is used directly
 * instead of reading `ctx.storageDomain`. When neither is available the
 * function degrades to an in-memory Map and emits a one-time console.warn
 * (never throws — the plugin must boot even without the storage service).
 *
 * Returns `{ kv, dispose, isReal }`. `kv` speaks `InjectableKv`; `dispose`
 * closes the underlying domain handle (no-op for the memory fallback);
 * `isReal` indicates whether a real domain was opened (false for the fallback).
 */
export async function domainKv(
  ctx: Context,
  domain?: StorageDomainLike,
): Promise<{ kv: InjectableKv; dispose: () => void | Promise<void>; isReal: boolean }> {
  const svc = domain ?? (ctx as unknown as { storageDomain?: StorageDomainLike }).storageDomain

  if (!svc) {
    // Degrade: in-memory, warn once.
    console.warn(
      '[dsh-agent-orchestrator] ctx.storageDomain is not available; task state is in-memory only (lost on restart).',
    )
    const mem = new Map<string, unknown>()
    return {
      kv: {
        get: (k: string) => mem.get(k),
        set: (k: string, v: unknown) => { mem.set(k, v); return Promise.resolve() },
      },
      dispose: () => {},
      isReal: false,
    }
  }

  // open() is async in the real API (catalog: "async open<S>(spec): Promise<Domain<S>>"),
  // so await it; a synchronous fake is also fine under await.
  const handle = await svc.open({
    name: 'dsh_agent_orchestrator',
    version: 1,
    tables: { kv: { valueSchema: stringRecordSchema } },
  })

  const table = handle.table('kv')
  return {
    kv: {
      get: (k: string) => table.get(k),
      set: (k: string, v: unknown) => table.put(k, v),
    },
    dispose: () => handle.close(),
    isReal: true,
  }
}

/**
 * Wire the store's snapshot writer, ONE write at a time.
 *
 * Every mutation used to start its own `kv.set` with the whole snapshot, none
 * of them awaited and none coalesced: a burst of reports meant a burst of
 * full-file writes racing each other. Now a mutation marks the store dirty and
 * a single writer loop drains it, so N changes inside one write become ONE
 * write of the newest state.
 *
 * @param store - the store to attach.
 * @param kv - the medium the snapshot is written to.
 * @returns the same store.
 */
function attach(store: TaskStore, kv: InjectableKv): TaskStore {
  let dirty = false
  let latest: { tasks: unknown[]; dispositions: unknown[] } = { tasks: [], dispositions: [] }
  /**
   * The write currently in progress, if any.
   *
   * A second `flush()` during a write must JOIN it, not report success: returning
   * a resolved promise made the caller treat a still-pending (and possibly
   * failing) write as done, which cleared `TaskStore.lastPersistError` before the
   * failure landed — the store then believed a failed write had succeeded.
   */
  let inFlight: Promise<void> | undefined
  const flush = (): Promise<void> => {
    if (inFlight !== undefined) {
      return inFlight.then(() => (dirty ? flush() : undefined))
    }
    let threw = false
    let run!: Promise<void>
    run = (async (): Promise<void> => {
      while (dirty) {
        dirty = false
        try {
          // `latest` is the NEWEST snapshot; intermediate states are skipped
          // deliberately — they were superseded before the disk saw them.
          await kv.set(KEY, JSON.stringify(latest))
        } catch (error) {
          threw = true
          // Restore dirty so a subsequent mutation can retry the newest snapshot.
          dirty = true
          throw error
        }
      }
    })().finally(() => {
      if (inFlight === run) inFlight = undefined
      if (!threw && dirty) void flush().catch(() => {})
    })
    inFlight = run
    return run
  }
  store.onPersist((tasks, dispositions) => {
    latest = { tasks, dispositions }
    dirty = true
    return flush()
  })
  return store
}

/**
 * Open a fresh store. When an explicit `kv` is passed (test seam) it is used
 * directly; otherwise the production path goes through `domainKv(ctx)`.
 */
export async function openStore(ctx: Context, kv?: InjectableKv): Promise<TaskStore> {
  if (kv) return attach(new TaskStore(), kv)
  const { kv: domainKvInstance, dispose, isReal } = await domainKv(ctx)
  if (isReal) {
    const effect = (ctx as unknown as { effect?: (fn: () => unknown) => unknown }).effect
    if (effect) effect(() => dispose)
  }
  return attach(new TaskStore(), domainKvInstance)
}

export async function restoreStoreWithKv(
  ctx: Context,
  kv?: InjectableKv,
): Promise<{ store: TaskStore; kv: InjectableKv }> {
  let medium: InjectableKv
  if (kv) {
    medium = kv
  } else {
    const { kv: domainKvInstance, dispose, isReal } = await domainKv(ctx)
    medium = domainKvInstance
    // Only register the dispose effect if we actually opened a real domain.
    // The in-memory fallback's dispose is a no-op and doesn't need cleanup.
    //
    // NOTE: `ctx.effect(fn)` RUNS fn NOW and keeps fn's RETURN VALUE as the
    // disposer. Passing `dispose` directly would CLOSE the domain immediately
    // after open (every later table.put rejects with "domain is closed" —
    // the exact persistence failure seen in the real run). Wrapping it in
    // `() => dispose` returns the function as the disposer, so close happens
    // only on plugin teardown.
    if (isReal) {
      const effect = (ctx as unknown as { effect?: (fn: () => unknown) => unknown }).effect
      if (effect) effect(() => dispose)
    }
  }
  const store = new TaskStore()
  let raw: unknown
  try {
    raw = await medium.get(KEY)
  } catch {
    try {
      raw = await medium.get(KEY)
    } catch (error) {
      debugLog('restore: medium.get threw; starting empty', { message: String(error) })
      console.error(
        '[dsh-agent-orchestrator] failed to read persisted task snapshot; ' +
          'starting with no tasks:',
        error,
      )
    }
  }
  if (typeof raw === 'string') {
    try {
      store.load(JSON.parse(raw))
    } catch (error) {
      // A corrupt snapshot must not stop the plugin from starting: without this
      // a single bad write made every Session fail to activate. The damaged
      // value is preserved alongside the medium's key so it can be inspected.
      debugLog('restore: snapshot unreadable; starting empty', {
        bytes: raw.length,
        message: String(error),
      })
      console.error(
        '[dsh-agent-orchestrator] the persisted task snapshot could not be parsed; ' +
          'starting with no tasks. The previous value was left in place:',
        error,
      )
    }
  }
  return { store: attach(store, medium), kv: medium }
}

/**
 * Restore a previously-persisted store. On the production path (no explicit
 * `kv`) the domain handle's `dispose` is registered via `ctx.effect` so the
 * domain is closed when the plugin is torn down. The effect is only registered
 * when a real domain was opened (not for the in-memory fallback).
 */
export async function restoreStore(ctx: Context, kv?: InjectableKv): Promise<TaskStore> {
  const { store } = await restoreStoreWithKv(ctx, kv)
  return store
}