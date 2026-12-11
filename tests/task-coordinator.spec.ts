/**
 * The coordinator exists because three separate bugs had the same shape: a
 * module recorded a Task's outcome and forgot one of the consequences (the slot,
 * the Router, the de-duplication key). Every sequence now exists once, here.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { TaskStore } from '../src/core/store.ts'
import { RouterRegistry } from '../src/host/router-registry.ts'
import { TaskCoordinator } from '../src/host/task-coordinator.ts'

const harness = () => {
  const store = new TaskStore()
  const routerRegistry = new RouterRegistry()
  routerRegistry.register('router-1')
  const workerManager = {
    launch: vi.fn(async () => {}),
    deliverRevived: vi.fn(async () => 'delivered' as const),
    stop: vi.fn(),
    complete: vi.fn(),
  }
  const relay = {
    notify: vi.fn(async () => {}),
    clearTerminalDedup: vi.fn(),
    cancelPending: vi.fn(),
  }
  const turnReportWatch = { reset: vi.fn() }
  const wake = vi.fn()
  const coordinator = new TaskCoordinator({
    store, routerRegistry, workerManager, relay, turnReportWatch, wake,
    onError: () => {},
  })
  return { store, routerRegistry, workerManager, relay, turnReportWatch, wake, coordinator }
}

const runningTask = (store: TaskStore, id = 'task-a') => {
  const t = store.createTask({ text: 'x', ref: `r-${id}` }, 'general')
  store.transition(t.id, 'running', 'router')
  t.assignments.push({ id: `a-${id}`, taskId: t.id, state: 'running', workerSessionId: `ws-${t.id}` } as never)
  return t.id
}

describe('report: one call, every consequence', () => {
  it('records, releases the slot, and notifies the Task own Router', async () => {
    const h = harness()
    const taskId = runningTask(h.store)
    h.store.getTask(taskId)!.routerSessionId = 'router-1'

    await h.coordinator.report(taskId, { kind: 'ready', summary: 'done', producedAt: 1 })

    expect(h.store.getTask(taskId)!.state).toBe('ready')
    expect(h.workerManager.complete).toHaveBeenCalledWith(taskId)
    expect(h.relay.notify).toHaveBeenCalledWith(taskId, expect.anything(), 'router-1', false)
  })

  it('releases the slot for blocked and failed too, not just ready', async () => {
    for (const kind of ['blocked', 'failed'] as const) {
      const h = harness()
      const taskId = runningTask(h.store)
      await h.coordinator.report(taskId, { kind, summary: 'x', producedAt: 1 })
      expect(h.workerManager.complete).toHaveBeenCalledWith(taskId)
    }
  })

  it('records progress without announcing it or releasing the slot', async () => {
    const h = harness()
    const taskId = runningTask(h.store)
    await h.coordinator.report(taskId, { kind: 'progress', summary: 'working', producedAt: 1 })
    expect(h.relay.notify).not.toHaveBeenCalled()
    expect(h.workerManager.complete).not.toHaveBeenCalled()
    expect(h.store.getTask(taskId)!.state).toBe('running')
  })

  it('attributes the report to whoever sent it', async () => {
    const h = harness()
    const taskId = runningTask(h.store)
    await h.coordinator.report(taskId, { kind: 'blocked', summary: 'x', producedAt: 1 }, 'watchdog')
    expect(h.store.getTask(taskId)!.ended?.by).toBe('watchdog')
  })

  it('clears the give-up counter: the Task is talking again', async () => {
    const h = harness()
    const taskId = runningTask(h.store)
    await h.coordinator.report(taskId, { kind: 'progress', summary: 'x', producedAt: 1 })
    expect(h.turnReportWatch.reset).toHaveBeenCalledWith(taskId)
  })
})

describe('attach: revive, record, deliver', () => {
  it('revives a finished Task and delivers the message', async () => {
    const h = harness()
    const taskId = runningTask(h.store)
    await h.coordinator.report(taskId, { kind: 'ready', summary: 'done', producedAt: 1 })
    expect(h.store.getTask(taskId)!.state).toBe('ready')

    const result = await h.coordinator.attach({
      taskId, content: '再补一句', sourceRef: 'msg-2', via: 'fast-path',
    })

    expect(result.attached).toBe(true)
    expect(result.delivery).toBe('delivered')
    expect(h.store.getTask(taskId)!.state).toBe('running')
    expect(h.workerManager.deliverRevived).toHaveBeenCalledWith(taskId, '再补一句', 'fast-path')
    // The revival must also clear what the previous run consumed.
    expect(h.relay.clearTerminalDedup).toHaveBeenCalledWith(taskId)
    expect(h.turnReportWatch.reset).toHaveBeenCalledWith(taskId)
  })

  it('records exactly one Input for the follow-up', async () => {
    const h = harness()
    const taskId = runningTask(h.store)
    await h.coordinator.attach({ taskId, content: 'hello', sourceRef: 'msg-3', via: 'slow-path' })
    const inputs = h.store.getTask(taskId)!.inputs
    expect(inputs).toHaveLength(1)
    expect(inputs[0]!.content).toBe('hello')
  })

  it('refuses an attach with no message', async () => {
    const h = harness()
    const taskId = runningTask(h.store)
    const result = await h.coordinator.attach({ taskId, content: '   ', sourceRef: 'm', via: 'slow-path' })
    expect(result.attached).toBe(false)
    expect(h.workerManager.deliverRevived).not.toHaveBeenCalled()
  })

  it('refuses a stopped Task', async () => {
    const h = harness()
    const taskId = runningTask(h.store)
    h.store.transition(taskId, 'stopped', 'human')
    const result = await h.coordinator.attach({ taskId, content: 'x', sourceRef: 'm', via: 'slow-path' })
    expect(result.attached).toBe(false)
  })

  it('queues when the pool is full instead of losing the message', async () => {
    const h = harness()
    const taskId = runningTask(h.store)
    h.workerManager.deliverRevived.mockResolvedValue('queued' as never)
    const result = await h.coordinator.attach({ taskId, content: 'x', sourceRef: 'm', via: 'slow-path' })
    expect(result.delivery).toBe('queued')
    expect(h.store.getTask(taskId)!.inputs).toHaveLength(1)
  })
})

describe('stop', () => {
  it('clears the watcher, the retries and the selection', () => {
    const h = harness()
    const taskId = runningTask(h.store)
    h.routerRegistry.setSelectedTarget(taskId, 'router-1')
    h.coordinator.stop(taskId, 'human')
    expect(h.workerManager.stop).toHaveBeenCalledWith(taskId, 'human')
    expect(h.turnReportWatch.reset).toHaveBeenCalledWith(taskId)
    expect(h.relay.cancelPending).toHaveBeenCalledWith(taskId)
    expect(h.routerRegistry.getSelectedTarget('router-1')).toBeUndefined()
  })
})

describe('handback', () => {
  it('hands an input back at most once, per coordinator instance', () => {
    const h = harness()
    const taskId = runningTask(h.store)
    const input = h.store.addInput(taskId, 'fan-out', 'the message')
    const first = h.coordinator.handback(taskId, input.id, 'out of scope')
    expect(first.requeue).toBe(true)
    const second = h.coordinator.handback(taskId, input.id, 'again')
    expect(second.requeue).toBe(false)
    // A fresh instance has its own ledger: the module-level Set leaked across
    // reloads, so an input stayed "already handed back" forever.
    const other = harness()
    const otherTask = runningTask(other.store)
    const otherInput = other.store.addInput(otherTask, 'fan-out', 'x')
    expect(other.coordinator.handback(otherTask, otherInput.id, 'r').requeue).toBe(true)
  })
})

describe('the coordinator is what the tools call', () => {
  // The tools used to call `relay.submit`, `workerManager.stop` and the
  // module-level `handback` directly, each remembering its own subset of the
  // consequences. Once a coordinator is wired they delegate, so the sequence
  // exists in one place.
  it('records a worker report through report()', async () => {
    const { makeWorkerTools } = await import('../src/host/worker-tools.ts')
    const h = harness()
    const taskId = runningTask(h.store)
    const report = vi.fn(async () => {})
    const defs = Object.fromEntries(makeWorkerTools({
      ...h,
      // A class instance's methods live on the prototype, so spreading the real
      // coordinator would leave this stub with no methods at all.
      coordinator: { report } as never,
      slots: {} as never,
      bridge: {} as never,
      config: { roleMap: {} } as never,
      routerSessionId: () => 'router-1',
    } as never).defs.map((d) => [d.name, d])) as Record<string, { execute: (a: unknown, e: unknown) => Promise<unknown> }>

    await defs.worker_report!.execute(
      { taskId, kind: 'ready', summary: 'done' },
      { agent: { session: { id: `ws-${taskId}` } } },
    )
    expect(report).toHaveBeenCalled()
  })
})

describe('Slow Path attach writes exactly one Input', () => {
  // `routeDecision` records the Input itself and `coordinator.attach` records it
  // too, so routing an attach through BOTH wrote two rows for one message — the
  // invariant IMPORTANT #6 exists to protect (a handback then returns one and
  // leaves its twin behind).
  it('does not duplicate the Input when the coordinator is wired', async () => {
    const { makeRouterTools } = await import('../src/host/router-tools.ts')
    const h = harness()
    const taskId = runningTask(h.store)
    const attach = vi.fn(async () => {
      // Model what the real coordinator does: exactly one Input.
      h.store.addInput(taskId, 'fan-out', 'follow up')
      return { attached: true, delivery: 'delivered' as const }
    })
    const defs = Object.fromEntries(makeRouterTools({
      store: h.store,
      slots: {} as never,
      bridge: {} as never,
      relay: h.relay as never,
      workerManager: h.workerManager as never,
      config: { roleMap: {} } as never,
      routerSessionId: 'router-1',
      coordinator: { attach } as never,
    } as never).defs.map((d) => [d.name, d]))

    const out: any = await defs.router_route!.execute({
      items: [{ sourceRef: 'm1', kind: 'attach', targetTaskId: taskId, request: 'follow up' }],
    }, {} as never)

    expect(out.results[0].decision).toBe('attached')
    expect(attach).toHaveBeenCalledTimes(1)
    // One row, not two.
    expect(h.store.getTask(taskId)!.inputs).toHaveLength(1)
  })
})
