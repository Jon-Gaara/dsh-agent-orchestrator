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
  it('defaults modelTiers to empty and validates configured entries', () => {
    expect(Config({}).modelTiers).toEqual({})
    const configured = Config({ modelTiers: { strong: { provider: 'deepseek', model: 'deepseek-chat' } } })
    expect(configured.modelTiers?.strong).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(() => Config({ modelTiers: { strong: { provider: 'deepseek' } } } as never)).toThrow()
  })
  it('allows arbitrary custom modelTier names in roleMap and optional routerModelTier', () => {
    const c = Config({
      roleMap: {
        planner: { promptFragment: 'plan', toolAllowList: ['read'], modelTier: 'reasoning-xl' },
      },
      modelTiers: {
        'reasoning-xl': { provider: 'deepseek', model: 'deepseek-reasoner' },
        'router-fast': { provider: 'deepseek', model: 'deepseek-chat' },
      },
      routerModelTier: 'router-fast',
    })
    expect(c.roleMap.planner.modelTier).toBe('reasoning-xl')
    expect(c.routerModelTier).toBe('router-fast')
  })
})
