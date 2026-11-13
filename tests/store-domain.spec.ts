// tests/store-domain.spec.ts
import { describe, it, expect } from 'vitest'
import { openStore, restoreStore } from '../src/core/store-domain.ts'

// Fix round 1 / controller ruling: the factories no longer call
// ctx.storageDomain.open (real Domain instance methods are undocumented and the
// owning package is not installed). The brief's makeFakeDomain() is passed
// directly as the optional injectable KV so the round-trip test still works.
describe('store persistence', () => {
  it('restores tasks after reopening the domain', async () => {
    const kv = makeFakeDomain()
    const ctx = {} as any
    const s1 = await openStore(ctx, kv)
    const t = s1.createTask({ text: 'x', ref: 'r1' }, 'general')
    const s2 = await restoreStore(ctx, kv)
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
