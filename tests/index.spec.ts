import { describe, it, expect } from 'vitest'
import * as plugin from '../src/index.ts'
import { TaskStore } from '../src/core/store.ts'
import { makeTestCtx, mapKv, persisted, seedStore } from './fake-ctx.ts'

const fireAgentCreated = (fake: ReturnType<typeof makeTestCtx>, sessionId: string): void => {
  const ctx = fake.ctx
  ctx.__listeners.get('agent/created').forEach((fn: any) =>
    fn({ agent: { session: { id: sessionId }, ctx: fake.agentCtxFor(sessionId) } }))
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
    // 6 tools + prompt registration (2 sections via 1 effect) + panel Remote + slot-free listener.
    expect(ctx.effect).toHaveBeenCalledTimes(9)
    expect(ctx.systemPrompt.section).toHaveBeenCalledTimes(2)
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

  it('binds the panel Remote service to the typert remote namespace', async () => {
    // The Gateway's source-mode discovery only finds services that expose a
    // `typertRemote` binding; a plain Cordis Service registers fine but the
    // endpoint is refused and every Client call returns null.
    const { ctx } = await boot()
    const panel = ctx.remote.routerWorkerPanel
    expect(panel.typertRemote).toBeDefined()
    expect(panel.typertRemote.serviceKey).toBe('routerWorkerPanel')
    // The Client calls `ctx.remote.routerWorkerPanel` — the namespace MUST
    // match the service key exactly.
    expect(panel.typertRemote.namespace).toBe('routerWorkerPanel')
  })

  it('exposes the original request through a read-only Remote method', async () => {
    const { ctx } = await boot()
    const panel = ctx.remote.routerWorkerPanel
    expect(typeof panel.viewSource).toBe('function')
    // An unknown task has no original request.
    expect(await panel.viewSource('no-such-task')).toBeNull()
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
    const fake = await boot()
    const ctx = fake.ctx
    const runtime = fake.runtime
    expect(ctx.__listeners.get('agent/created')).toHaveLength(1)
    // A worker-preset agent must NOT be taken as the Router session.
    fireAgentCreated(fake, 'ws-1')
    expect(runtime()!.routerSessionId).toBe('')
    // A router-preset agent is: the id comes from the session, never hardcoded.
    fireAgentCreated(fake, 'router-42')
    expect(runtime()!.routerSessionId).toBe('router-42')
    // The first Router wins; a second one does not steal the role.
    fireAgentCreated(fake, 'router-99')
    expect(runtime()!.routerSessionId).toBe('router-42')
  })

  it('scopes tools per preset with tools.restrict on the agent own context', async () => {
    const fake = await boot()
    // The mask is applied on the AGENT's own scoped context: the runtime
    // resolves `restrict`'s scope from the context the service is read through,
    // so a plugin-global read would be rejected outright.
    fireAgentCreated(fake, 'ws-2')
    expect(fake.agentCtxFor('ws-2').tools.restrict)
      .toHaveBeenCalledWith({ deny: ['router_route', 'router_read', 'router_reply'] })
    fireAgentCreated(fake, 'router-7')
    expect(fake.agentCtxFor('router-7').tools.restrict)
      .toHaveBeenCalledWith({ deny: ['worker_ack', 'worker_report', 'worker_handback'] })
    // The plugin never restricts through its own (global) context.
    expect(fake.restrict).not.toHaveBeenCalled()
  })

  it('the panel selection becomes the Fast Path target', async () => {
    const fake = await boot()
    const ctx = fake.ctx
    const runtime = fake.runtime
    await ctx.remote.routerWorkerPanel.selectTarget('task-abc')
    expect(runtime()!.selectedTaskId).toBe('task-abc')
  })
})
