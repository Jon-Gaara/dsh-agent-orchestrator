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
