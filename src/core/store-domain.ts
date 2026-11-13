import type { Context } from '@deepseek-ai/cordis'
import { TaskStore } from './store.ts'
import type { Task, Disposition } from '../types.ts'

const KEY = 'dsh-router-worker/tasks-v1'

// Real DomainSpec fields (research/api-contract.md L161-171): name, version,
// layout?, compatibleVersions?, invalidRecords?, global?, tables (required,
// declared via domainTable(schema)). The owning package
// (@deepseek-ai/dsh-storage-domain) and zod are NOT declared dependencies of
// this bundle and are not resolvable from it, so `defineDomain` / `domainTable`
// / `descriptorOf` cannot be imported here. We pass a plain object carrying the
// exact documented fields instead of inventing storageDomain methods; see
// task-2-report.md (concerns) for this deviation.
const SPEC = {
  name: 'dsh-router-worker',
  version: 1,
  layout: 'single',
  tables: {},
} as const

// The KV surface supplied by the brief's `makeFakeDomain()` fake (and by the
// brief's illustrative openStore/restoreStore): get / set / commit. The real
// `Domain` interface uses `table(name).get/put` and `global.get/set` instead —
// this adapter is kept to the brief's contract; see report.
interface KvDomain {
  get(key: string): unknown
  set(key: string, value: unknown): void | Promise<void>
  commit?(): Promise<void>
}

interface DomainContext {
  storageDomain: { open(spec: unknown): Promise<KvDomain> }
}

function attachPersistence(store: TaskStore, domain: KvDomain): TaskStore {
  store.onPersist((tasks: Task[], dispositions: Disposition[]) =>
    domain.set(KEY, JSON.stringify({ tasks, dispositions })))
  return store
}

export async function openStore(ctx: Context): Promise<TaskStore> {
  const { storageDomain } = ctx as unknown as DomainContext
  const domain = await storageDomain.open(SPEC)
  return attachPersistence(new TaskStore(), domain)
}

export async function restoreStore(ctx: Context): Promise<TaskStore> {
  const { storageDomain } = ctx as unknown as DomainContext
  const domain = await storageDomain.open(SPEC)
  const store = new TaskStore()
  const raw = await domain.get(KEY)
  if (typeof raw === 'string') store.load(JSON.parse(raw))
  return attachPersistence(store, domain)
}
