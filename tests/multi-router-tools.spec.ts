/**
 * Two Routers, through the real tool layer.
 *
 * `router-registry.spec.ts` proves the registry bookkeeping. This proves the part
 * that was actually broken at runtime: the TOOLS must accept BOTH Routers once a
 * second one registers.
 *
 * The regression it pins is specific. Tool authorisation used to compare the
 * caller's session id against the single compatibility id (`runtime.routerSessionId`,
 * which answers with the most recently registered Router). So the moment Router B
 * registered, Router A stopped being recognised as a Router — `router_read` threw
 * `forbidden` at it, and its messages were no longer intercepted as Fast Path.
 * Both conversations were open; only one worked.
 */
import { describe, it, expect, vi } from 'vitest'
import { TaskStore } from '../src/core/store.ts'
import { WorkerSlots } from '../src/core/slots.ts'
import { RouterRegistry } from '../src/host/router-registry.ts'
import { makeRouterTools } from '../src/host/router-tools.ts'
import { handleFastPath } from '../src/index.ts'

/** A deps bag whose compatibility id points at the NEWEST Router — the trap. */
const harness = () => {
  const store = new TaskStore()
  const registry = new RouterRegistry()
  const bridge = {
    inject: vi.fn(async () => ({ accepted: true })),
    createWorkerSession: vi.fn(async () => 'ws'),
    cancel: vi.fn(),
    resolveAgent: vi.fn(async () => ({})),
  }
  const workerManager = {
    launch: vi.fn(async () => {}),
    deliver: vi.fn(async () => {}),
    deliverRevived: vi.fn(async () => 'delivered' as const),
    stop: vi.fn(),
    complete: vi.fn(),
  }
  const relay = {
    submit: vi.fn(async () => {}),
    notify: vi.fn(async () => {}),
    forgetTask: vi.fn(),
    clearTerminalDedup: vi.fn(),
    cancelPending: vi.fn(),
  }
  const coordinator = {
    // Model the real coordinator closely enough for the Fast Path: one Input,
    // the Disposition written by the caller, delivery through deliverRevived.
    attach: vi.fn(async ({ taskId, content }: { taskId: string; content: string }) => {
      store.addInput(taskId, 'fan-out', content)
      return { attached: true, delivery: 'delivered' as const }
    }),
    stop: vi.fn(),
    report: vi.fn(async () => {}),
    handback: vi.fn(() => ({ requeue: true })),
  }

  const deps = {
    store,
    slots: new WorkerSlots(2),
    bridge,
    relay,
    workerManager,
    config: { maxWorkers: 2, routerPreset: 'r', workerPreset: 'w', roleMap: {} },
    // The compatibility view answers with the NEWEST Router, exactly like the
    // real runtime getter. A tool that compares against this denies Router A.
    routerSessionId: () => registry.primaryRouterId(),
    routerRegistry: registry,
    coordinator,
    onError: () => {},
  }

  const defs = Object.fromEntries(
    makeRouterTools(deps as never).defs.map((d) => [d.name, d]),
  ) as Record<string, { execute: (a: unknown, e: unknown) => Promise<unknown> }>

  const caller = (sessionId: string) => ({ agent: { session: { id: sessionId } } })
  return { store, registry, deps, defs, caller, coordinator }
}

describe('two Routers through the tool layer', () => {
  it('both can router_read after the second one registers', async () => {
    const h = harness()
    h.registry.register('router-a')
    expect(h.registry.primaryRouterId()).toBe('router-a')

    // Router B registers; the compatibility id now answers 'router-b'.
    h.registry.register('router-b')
    expect(h.registry.primaryRouterId()).toBe('router-b')

    const a = await h.defs.router_read!.execute({ resource: 'tasks' }, h.caller('router-a')) as { tasks?: unknown[] }
    const b = await h.defs.router_read!.execute({ resource: 'tasks' }, h.caller('router-b')) as { tasks?: unknown[] }

    // Before the fix, `a` threw `forbidden: caller is not the Router`.
    expect(Array.isArray(a.tasks)).toBe(true)
    expect(Array.isArray(b.tasks)).toBe(true)
  })

  it('still refuses a session that is not a Router', async () => {
    const h = harness()
    h.registry.register('router-a')
    h.registry.register('router-b')
    // A worker session is not a Router and serves no Task here.
    await expect(h.defs.router_read!.execute({ resource: 'tasks' }, h.caller('some-worker')))
      .rejects.toThrow(/forbidden/)
  })

  // NOTE on scope: this drives `handleFastPath` directly, so it pins the
  // DELIVERY (the right Task, the right owning Router, one call each). The
  // per-Router ADMISSION of an inbox message lives in the entry's
  // `agent/inbox/inserted` listener (`routerRegistry.isRouter`), which needs the
  // fake-ctx harness — `index.spec.ts` covers that half.
  it('both can Fast Path to their own selected Task', async () => {
    const h = harness()
    h.registry.register('router-a')
    h.registry.register('router-b')

    const taskA = h.store.createTask({ text: 'a', ref: 'r-a' }, 'general')
    const taskB = h.store.createTask({ text: 'b', ref: 'r-b' }, 'general')
    h.store.transition(taskA.id, 'running', 'router')
    h.store.transition(taskB.id, 'running', 'router')
    // Each Router arms its OWN Task.
    h.registry.setSelectedTarget(taskA.id, 'router-a')
    h.registry.setSelectedTarget(taskB.id, 'router-b')

    // A message in Router A's inbox resolves to Router A's Task…
    const fromA = h.registry.getSelectedTarget('router-a')
    expect(fromA).toBe(taskA.id)
    const deliveredA = await handleFastPath('go', fromA, h.deps as never, 'router-a')
    expect(deliveredA).toBe('fan-out')

    // …and Router B's to Router B's, without either stealing the other's.
    const fromB = h.registry.getSelectedTarget('router-b')
    expect(fromB).toBe(taskB.id)
    const deliveredB = await handleFastPath('go', fromB, h.deps as never, 'router-b')
    expect(deliveredB).toBe('fan-out')

    // One delivery per Task, addressed to the Router that asked.
    expect(h.coordinator.attach).toHaveBeenCalledTimes(2)
    expect(h.coordinator.attach).toHaveBeenNthCalledWith(1, expect.objectContaining({ taskId: taskA.id, routerSessionId: 'router-a' }))
    expect(h.coordinator.attach).toHaveBeenNthCalledWith(2, expect.objectContaining({ taskId: taskB.id, routerSessionId: 'router-b' }))
  })

  it('files each accepted Task under the Router that accepted it', async () => {
    const h = harness()
    h.registry.register('router-a')
    h.registry.register('router-b')

    // Router A accepts while B is the compatibility id.
    await h.defs.router_route!.execute({
      items: [{ sourceRef: 'm1', kind: 'accept', request: 'from A', type: 'general' }],
    }, h.caller('router-a'))

    const byA = h.store.listTasks().find((t) => t.source.text === 'from A')
    expect(byA?.routerSessionId).toBe('router-a')
  })
})