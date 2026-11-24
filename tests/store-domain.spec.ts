// tests/store-domain.spec.ts
import { describe, it, expect } from 'vitest'
import { openStore, restoreStore, domainKv } from '../src/core/store-domain.ts'
import type { StorageDomainLike, StorageDomainHandleLike, StorageKvTableLike } from '../src/core/store-domain.ts'

/**
 * Fake storageDomain: in-memory Map implementing table/get/put/entries.
 * Matches the self-declared StorageDomainLike interface.
 */
function makeFakeDomain(): StorageDomainLike {
  const storage = new Map<string, Map<string, unknown>>()

  return {
    async open(_spec) {
      const handle: StorageDomainHandleLike = {
        table(name: string) {
          if (!storage.has(name)) storage.set(name, new Map())
          const tableMap = storage.get(name)!
          const table: StorageKvTableLike = {
            get: (key: string) => tableMap.get(key),
            put: (key: string, value: unknown) => { tableMap.set(key, value); return Promise.resolve() },
            entries: () => tableMap.entries(),
          }
          return table
        },
        close: () => {},
      }
      return handle
    },
  }
}

describe('store persistence with storageDomain', () => {
  it('restores tasks after disposing and reopening the domain', async () => {
    // Phase 1: open a store, create a task, persist it
    const fakeDomain = makeFakeDomain()
    const ctx1 = { storageDomain: fakeDomain } as any
    const store1 = await openStore(ctx1)
    const task = store1.createTask({ text: 'persist me', ref: 'r1' }, 'general')
    store1.transition(task.id, 'running', 'host')

    // Verify the task is running
    expect(store1.getTask(task.id)?.state).toBe('running')

    // Phase 2: dispose the domain (simulates plugin teardown)
    const { dispose } = await domainKv(ctx1, fakeDomain)
    await dispose()

    // Phase 3: reopen the domain and restore the store
    const ctx2 = { storageDomain: fakeDomain } as any
    const store2 = await restoreStore(ctx2)

    // Phase 4: verify the task survived the round-trip
    const restored = store2.getTask(task.id)
    expect(restored).toBeDefined()
    expect(restored?.source.text).toBe('persist me')
    expect(restored?.state).toBe('running')
  })

  it('degrades to in-memory when storageDomain is absent', async () => {
    const ctx = {} as any // no storageDomain
    const store = await openStore(ctx)
    const task = store.createTask({ text: 'ephemeral', ref: 'r2' }, 'general')
    expect(store.getTask(task.id)?.source.text).toBe('ephemeral')
  })

  it('preserves one-period test seam with explicit kv', async () => {
    const kv = {
      data: new Map<string, unknown>(),
      get: (k: string) => kv.data.get(k),
      set: (k: string, v: unknown) => { kv.data.set(k, v); return Promise.resolve() },
    }
    const ctx = {} as any
    const s1 = await openStore(ctx, kv)
    const t = s1.createTask({ text: 'x', ref: 'r1' }, 'general')
    const s2 = await restoreStore(ctx, kv)
    expect(s2.getTask(t.id)?.source.text).toBe('x')
  })
})