import { describe, it, expect } from 'vitest'
import * as plugin from '../src/index.ts'
import { TaskStore } from '../src/core/store.ts'
import { makeTestCtx, mapKv, persisted, seedStore } from './fake-ctx.ts'

const fireAgentCreated = (ctx: any, sessionId: string): void => {
  ctx.__listeners.get('agent/created').forEach((fn: any) =>
    fn({ agent: { session: { id: sessionId }, ctx: {} } }))
}

describe('plugin entry', () => {
  /** Boot the plugin over the fake context and keep the runtime it built. */
  const boot = async (opts: { kv?: ReturnType<typeof mapKv> } = {}) => {
    const fake = makeTestCtx()
    await plugin.apply(fake.ctx, {}, { ...opts, onRuntime: (r) => { fake.ctx.__runtime = r } })
    return fake
  }

  it('exports the plugin identity, inject list and Config', () => {
    expect(plugin.name).toBe('dsh-router-worker')
    expect(typeof plugin.apply).toBe('function')
    expect(typeof plugin.Config).toBe('function')
    for (const dep of ['agents', 'tools', 'systemPrompt', 'sessionPersistence', 'storageDomain', 'webServer', 'llm', 'sessionController', 'workingDirectory']) {
      expect(plugin.inject).toContain(dep)
    }
  })

  it('registers 6 tools, the prompt section, the panel Remote and the slot listener', async () => {
    const { ctx } = await boot()
    expect(ctx.tools.register).toHaveBeenCalledTimes(6)
    // 6 tools + prompt section + panel Remote + slot-free listener.
    expect(ctx.effect).toHaveBeenCalledTimes(9)
    expect(ctx.systemPrompt.section).toHaveBeenCalledTimes(1)
    expect(ctx.remote.routerWorkerPanel).toBeDefined()
  })

  it('exposes the four panel Remote methods over a real snapshot', async () => {
    const { ctx } = await boot()
    const panel = ctx.remote.routerWorkerPanel
    for (const method of ['snapshot', 'selectTarget', 'stopTask', 'openWorker']) {
      expect(typeof panel[method]).toBe('function')
    }
    const snapshot = await panel.snapshot()
    expect(snapshot.maxWorkers).toBe(3)
    expect(snapshot.needsHuman).toBe(0)
    expect(snapshot.tasks).toEqual([])
  })

  it('restores the store and marks unconfirmable running tasks blocked', async () => {
    const seed = new TaskStore()
    const t = seed.createTask({ text: 'x', ref: 'r1' }, 'general')
    seed.transition(t.id, 'running', 'router')
    const kv = await seedStore(seed)

    await boot({ kv: mapKv(kv) })
    const task = persisted(kv).tasks.find((x: any) => x.id === t.id)!
    // No worker session to confirm → blocked (spec §11 简单恢复).
    expect(task.state).toBe('blocked')
    expect(task.ended).toBeUndefined()
    expect(task.stoppedByHuman).toBe(false)
  })

  it('identifies the Router session from agent/created by preset, not a hardcoded id', async () => {
    const { ctx, runtime } = await boot()
    expect(ctx.__listeners.get('agent/created')).toHaveLength(1)
    // A worker-preset agent must NOT be taken as the Router session.
    fireAgentCreated(ctx, 'ws-1')
    expect(runtime()!.routerSessionId).toBe('')
    // A router-preset agent is: the id comes from the session, never hardcoded.
    fireAgentCreated(ctx, 'router-42')
    expect(runtime()!.routerSessionId).toBe('router-42')
    // The first Router wins; a second one does not steal the role.
    fireAgentCreated(ctx, 'router-99')
    expect(runtime()!.routerSessionId).toBe('router-42')
  })

  it('scopes tools per preset with tools.restrict on the agent own context', async () => {
    const { ctx, restrict } = await boot()
    fireAgentCreated(ctx, 'ws-2')
    expect(restrict).toHaveBeenCalledWith({ deny: ['router_route', 'router_read', 'router_reply'] })
    fireAgentCreated(ctx, 'router-7')
    expect(restrict).toHaveBeenCalledWith({ deny: ['worker_ack', 'worker_report', 'worker_handback'] })
  })

  it('the panel selection becomes the Fast Path target', async () => {
    const { ctx, runtime } = await boot()
    await ctx.remote.routerWorkerPanel.selectTarget('task-abc')
    expect(runtime()!.selectedTaskId).toBe('task-abc')
  })
})
