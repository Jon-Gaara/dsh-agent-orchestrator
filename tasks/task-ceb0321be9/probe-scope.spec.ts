// 只读探针 v7：验证「任务被删除后，仍存活的 Worker 会话可以改写任意任务」。
// 不修改仓库任何文件。
import { describe, it, expect } from 'vitest'
import * as plugin from '../../src/index.ts'
import { makeTestCtx } from '../../tests/fake-ctx.ts'

describe('G. a Worker whose Task was deleted can act on ANY task', () => {
  it('worker_report accepts a foreign taskId once the link is gone', async () => {
    const fake = makeTestCtx()
    let runtime: any
    await plugin.apply(
      fake.ctx,
      { watchdog: { enabled: false, sweepMs: 60000, silenceMs: 900000, queueRemindMs: 1800000, noResponseMs: 300000 } },
      { onRuntime: (r) => { runtime = r; fake.ctx.__runtime = r } },
    )
    const store = runtime.store

    // Two unrelated tasks; A is owned by the Worker session under test.
    const a = store.createTask({ text: 'A', ref: 'ra' }, 'general')
    store.transition(a.id, 'running', 'router')
    a.assignments[0].workerSessionId = 'sess-worker-A'
    a.assignments[0].state = 'running'

    const b = store.createTask({ text: 'B', ref: 'rb' }, 'general')
    store.transition(b.id, 'running', 'router')

    // Register the tools so we can call them the way the model would.
    const defs = (fake.ctx.tools.register as any).mock.calls.map((c: any[]) => c[0])
    const report = defs.find((d: any) => d.name === 'worker_report')
    const read = defs.find((d: any) => d.name === 'router_read')
    expect(report).toBeDefined()

    const exec = { agent: { session: { id: 'sess-worker-A' } } }

    // While the link exists, a foreign taskId is refused (the intended guard).
    const before = await report.execute({ taskId: b.id, kind: 'ready', summary: 'hijack' }, exec)

    // The panel removes finished Task A (prune / delete), so the link is gone.
    store.transition(a.id, 'ready', 'worker')
    store.removeTask(a.id)

    // The Worker session is still alive; it now names Task B.
    const after = await report.execute({ taskId: b.id, kind: 'ready', summary: 'hijack' }, exec)
    const bState = store.getTask(b.id)!.state

    const foreignRead = await read.execute({ resource: 'tasks' }, exec)

    console.log(JSON.stringify({
      beforeRemoval: before,
      afterRemoval: after,
      taskBStateAfter: bState,
      routerReadTasksAfterRemoval: Array.isArray((foreignRead as any)?.tasks)
        ? (foreignRead as any).tasks.length
        : foreignRead,
    }, null, 2))

    // The guard worked while linked...
    expect((before as any).refused).toBe(true)
    // ...and stopped working once the Task was removed.
    expect((after as any).submitted).toBe(true)
    expect(bState).toBe('ready')
  })
})
