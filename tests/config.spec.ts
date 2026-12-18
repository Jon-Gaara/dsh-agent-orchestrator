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
  it('provides safe defaults and validation for journal and review config (v1.4)', () => {
    const defaults = Config({})
    expect(defaults.journal).toEqual({
      enabled: false,
      dir: '',
      filePattern: 'dsh-orchestrator-YYYY-MM-DD.md',
      recordEvents: ['terminal', 'decision'],
    })
    expect(defaults.review).toEqual({
      autoForTypes: [],
      requireHeterogeneous: true,
      toolAllowList: ['read', 'glob', 'grep', 'read_image'],
      promptFragment: '',
      slotPolicy: 'queue',
      timeoutMs: 1_800_000,
    })

    const custom = Config({
      journal: {
        enabled: true,
        dir: 'E:/notes/journal',
        filePattern: 'ops-YYYY-MM-DD.md',
        recordEvents: ['terminal', 'decision', 'approval'],
      },
      review: {
        autoForTypes: ['code'],
        modelTier: 'reviewer',
        requireHeterogeneous: false,
        toolAllowList: ['read', 'grep'],
        promptFragment: 'Check edge cases',
        slotPolicy: 'skip-if-busy',
        timeoutMs: 60_000,
      },
    })
    expect(custom.journal?.enabled).toBe(true)
    expect(custom.journal?.recordEvents).toEqual(['terminal', 'decision', 'approval'])
    expect(custom.review?.autoForTypes).toEqual(['code'])
    expect(custom.review?.slotPolicy).toBe('skip-if-busy')
    expect(custom.review?.timeoutMs).toBe(60_000)
    expect(() => Config({ review: { timeoutMs: 500 } })).toThrow()
  })
})
