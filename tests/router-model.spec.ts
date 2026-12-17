import { describe, it, expect, vi } from 'vitest'
import * as plugin from '../src/index.ts'
import { APPLIED_ROUTER_MODEL_SESSIONS_KEY } from '../src/host/router-model.ts'
import { makeTestCtx } from './fake-ctx.ts'

const fireAgentCreatedAsync = async (
  fake: ReturnType<typeof makeTestCtx>,
  sessionId: string,
  modelSelection?: { lastUsed: unknown; next: unknown } | undefined,
) => {
  const scope = fake.agentCtxFor(sessionId)
  const modelSelect = vi.fn()
  const session = { id: sessionId }
  const agent = { session, ctx: scope, model: { select: modelSelect } }
  ;(fake.ctx.sessionController as any).resolveAgent = vi.fn(async () => ({ agent }))
  ;(fake.ctx as any).sessionProjections = {
    getProjections: vi.fn(() =>
      modelSelection === undefined
        ? { asOfSeq: -1, values: {}, meta: {} }
        : { asOfSeq: 0, values: { modelSelection }, meta: {} },
    ),
  }
  const listeners = fake.listeners.get('agent/created') ?? []
  for (const fn of listeners) {
    await fn({ agent })
  }
  return { agent, modelSelect }
}

describe('routerModelTier', () => {
  it('applies configured routerModelTier in agent/created when modelSelection is empty', async () => {
    const fake = makeTestCtx()
    ;(fake.ctx as any).llm = { resolveCallConfig: vi.fn(async () => ({})) }
    await plugin.apply(
      fake.ctx,
      {
        modelTiers: {
          router: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
        },
        routerModelTier: 'router',
      },
      { kv: { get: (k) => fake.kv.get(k), set: (k, v) => { fake.kv.set(k, v) } } },
    )

    const { modelSelect } = await fireAgentCreatedAsync(fake, 'router-1', { lastUsed: null, next: null })
    expect(modelSelect).toHaveBeenCalledTimes(1)
    expect(modelSelect).toHaveBeenCalledWith({
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high',
    })
    const persisted = JSON.parse(String(fake.kv.get(APPLIED_ROUTER_MODEL_SESSIONS_KEY)))
    expect(persisted).toEqual(['router-1'])
  })

  it('skips when snapshot.values.modelSelection is undefined (fail-closed)', async () => {
    const fake = makeTestCtx()
    await plugin.apply(
      fake.ctx,
      {
        modelTiers: { router: { provider: 'deepseek', model: 'deepseek-chat' } },
        routerModelTier: 'router',
      },
      { kv: { get: (k) => fake.kv.get(k), set: (k, v) => { fake.kv.set(k, v) } } },
    )

    const { modelSelect } = await fireAgentCreatedAsync(fake, 'router-unready', undefined)
    expect(modelSelect).not.toHaveBeenCalled()
    expect(fake.kv.get(APPLIED_ROUTER_MODEL_SESSIONS_KEY)).toBeUndefined()
  })

  it('skips when lastUsed or next is already non-null', async () => {
    const fake = makeTestCtx()
    await plugin.apply(
      fake.ctx,
      {
        modelTiers: { router: { provider: 'deepseek', model: 'deepseek-chat' } },
        routerModelTier: 'router',
      },
      { kv: { get: (k) => fake.kv.get(k), set: (k, v) => { fake.kv.set(k, v) } } },
    )

    const r1 = await fireAgentCreatedAsync(fake, 'router-used', {
      lastUsed: { provider: 'p', model: 'm' },
      next: null,
    })
    const r2 = await fireAgentCreatedAsync(fake, 'router-next', {
      lastUsed: null,
      next: { provider: 'p', model: 'm' },
    })
    expect(r1.modelSelect).not.toHaveBeenCalled()
    expect(r2.modelSelect).not.toHaveBeenCalled()
  })

  it('does not record applied marker or fail agent/created when selectModel fails', async () => {
    const fake = makeTestCtx()
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let llmFail = true
    const origGet = fake.ctx.get
    fake.ctx.get = vi.fn((name: string) => {
      if (name === 'llm') {
        return {
          resolveCallConfig: vi.fn(async () => {
            if (llmFail) throw new Error('unknown model')
            return {}
          }),
        }
      }
      return origGet(name)
    })
    const kvMedium = { get: (k: string) => fake.kv.get(k), set: (k: string, v: unknown) => { fake.kv.set(k, v) } }
    await plugin.apply(
      fake.ctx,
      {
        modelTiers: { router: { provider: 'bad', model: 'missing' } },
        routerModelTier: 'router',
      },
      { kv: kvMedium },
    )

    // Should resolve without throwing out of serial agent/created listener.
    const first = await fireAgentCreatedAsync(fake, 'router-retry', { lastUsed: null, next: null })
    expect(first.modelSelect).not.toHaveBeenCalled()
    expect(fake.kv.get(APPLIED_ROUTER_MODEL_SESSIONS_KEY)).toBeUndefined()

    // Once config/provider recovers, it can apply cleanly.
    llmFail = false
    const second = await fireAgentCreatedAsync(fake, 'router-retry', { lastUsed: null, next: null })
    expect(second.modelSelect).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(fake.kv.get(APPLIED_ROUTER_MODEL_SESSIONS_KEY)))).toEqual(['router-retry'])
    errSpy.mockRestore()
  })

  it('remembers applied sessions across plugin restarts and never overwrites them again', async () => {
    const sharedKv = new Map<string, unknown>()
    const kvMedium = { get: (k: string) => sharedKv.get(k), set: (k: string, v: unknown) => { sharedKv.set(k, v) } }

    const fake1 = makeTestCtx({ kv: sharedKv })
    await plugin.apply(
      fake1.ctx,
      {
        modelTiers: { router: { provider: 'deepseek', model: 'deepseek-chat' } },
        routerModelTier: 'router',
      },
      { kv: kvMedium },
    )
    const first = await fireAgentCreatedAsync(fake1, 'router-persist', { lastUsed: null, next: null })
    expect(first.modelSelect).toHaveBeenCalledTimes(1)

    // Restart with the same persisted KV: even if modelSelection looks empty, do not re-apply.
    const fake2 = makeTestCtx({ kv: sharedKv })
    await plugin.apply(
      fake2.ctx,
      {
        modelTiers: { router: { provider: 'deepseek', model: 'deepseek-reasoner' } },
        routerModelTier: 'router',
      },
      { kv: kvMedium },
    )
    const second = await fireAgentCreatedAsync(fake2, 'router-persist', { lastUsed: null, next: null })
    expect(second.modelSelect).not.toHaveBeenCalled()
  })

  it('applies routerModelTier in agent/pre-step before next() when creation missed preset classification', async () => {
    const presets = new Map<string, string>()
    const fake = makeTestCtx({ presets })
    await plugin.apply(
      fake.ctx,
      {
        modelTiers: { router: { provider: 'deepseek', model: 'deepseek-reasoner' } },
        routerModelTier: 'router',
      },
      { kv: { get: (k) => fake.kv.get(k), set: (k, v) => { fake.kv.set(k, v) } } },
    )

    // 1. At agent/created, preset is not yet committed -> not classified as Router yet.
    const scope = fake.agentCtxFor('router-late')
    const modelSelect = vi.fn()
    const session = { id: 'router-late' }
    const agent = { session, ctx: scope, model: { select: modelSelect } }
    ;(fake.ctx.sessionController as any).resolveAgent = vi.fn(async () => ({ agent }))
    ;(fake.ctx as any).sessionProjections = {
      getProjections: vi.fn(() => ({
        asOfSeq: 0,
        values: { modelSelection: { lastUsed: null, next: null } },
        meta: {},
      })),
    }
    for (const fn of fake.listeners.get('agent/created') ?? []) {
      await fn({ agent })
    }
    expect(modelSelect).not.toHaveBeenCalled()

    // 2. Preset commits later and agent/pre-step runs (the safety net): must apply BEFORE next().
    presets.set('router-late', 'dsh-agent-orchestrator-router')
    let selectedBeforeNext = false
    const preStepListeners = fake.listeners.get('agent/pre-step') ?? []
    await preStepListeners[0]({ agent }, async () => {
      selectedBeforeNext = modelSelect.mock.calls.length === 1
      return { kind: 'enter', messages: [] }
    })
    expect(selectedBeforeNext).toBe(true)
    expect(modelSelect).toHaveBeenCalledWith({ provider: 'deepseek', model: 'deepseek-reasoner' })
  })
})
