// 只读探针 v6：验证 Fast Path 的两条数据/状态缺陷。不修改仓库任何文件。
import { describe, it, expect } from 'vitest'
import * as plugin from '../../src/index.ts'
import { makeTestCtx } from '../../tests/fake-ctx.ts'

const boot = async () => {
  const fake = makeTestCtx()
  let runtime: any
  await plugin.apply(
    fake.ctx,
    { watchdog: { enabled: false, sweepMs: 60000, silenceMs: 900000, queueRemindMs: 1800000, noResponseMs: 300000 } },
    { onRuntime: (r) => { runtime = r; fake.ctx.__runtime = r } },
  )
  fake.ctx.__listeners.get('agent/created')!.forEach((fn: any) =>
    fn({ agent: { session: { id: 'router-1' }, ctx: fake.agentCtxFor('router-1') } }))
  return { fake, runtime }
}

describe('E. Fast Path delivery failure loses the user message', () => {
  it('the message is claimed (dropped from the Router step) before delivery is attempted', async () => {
    const { fake, runtime } = await boot()
    const store = runtime.store

    // A task with a live Worker session whose inject FAILS.
    const task = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'sess-worker-1'
    task.assignments[0].state = 'running'
    ;(fake.ctx.sessionController.prompt as any).mockRejectedValue(new Error('bridge down'))

    const message = { id: 'm-lost', role: 'user', content: [{ type: 'text', text: `@${task.id} 再改一下` }] }
    fake.ctx.__listeners.get('agent/inbox/inserted')!.forEach((fn: any) =>
      fn({ agent: { session: { id: 'router-1' } }, message }))

    // Let the async handleFastPath settle.
    await new Promise((r) => setTimeout(r, 20))

    // The Router's own step now drops the message as "already delivered".
    const runPreStep = async (): Promise<any> => {
      let decision: any = { kind: 'enter', messages: [message] }
      for (const fn of fake.ctx.__listeners.get('agent/pre-step') ?? []) {
        decision = await fn({ agent: { session: { id: 'router-1' } } }, () => Promise.resolve(decision))
      }
      return decision
    }
    const decision = await runPreStep()

    console.log(JSON.stringify({
      inputsRecorded: store.getTask(task.id)!.inputs.length,
      dispositions: store.listDispositions().map((d: any) => `${d.sourceRef}=${d.kind}`),
      routerStepDecision: decision.kind,
      routerSeesMessage: decision.kind === 'enter' ? decision.messages.map((m: any) => m.id) : [],
      deliveredToWorker: (fake.ctx.sessionController.prompt as any).mock.calls.length,
    }, null, 2))

    // Nothing was recorded, nothing was delivered, and the Router never sees it.
    expect(store.getTask(task.id)!.inputs.length).toBe(0)
    expect(decision.kind).toBe('reject')
  })
})

describe('F. Fast Path revives a finished Task but never moves it back to running', () => {
  it('a ready Task with a live session keeps state=ready while its Worker works', async () => {
    const { fake, runtime } = await boot()
    const store = runtime.store

    const task = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'sess-worker-1'
    task.assignments[0].state = 'running'
    // The Worker reports ready: the Task finishes but the session stays live.
    store.setReport(task.id, { kind: 'ready', summary: 'done', producedAt: Date.now() })
    const stateAfterReport = store.getTask(task.id)!.state

    // A follow-up arrives for that Task.
    const message = { id: 'm-follow', role: 'user', content: [{ type: 'text', text: `@${task.id} 再补两句` }] }
    fake.ctx.__listeners.get('agent/inbox/inserted')!.forEach((fn: any) =>
      fn({ agent: { session: { id: 'router-1' } }, message }))
    await new Promise((r) => setTimeout(r, 20))

    const after = store.getTask(task.id)!
    console.log(JSON.stringify({
      stateAfterReport,
      stateAfterFollowUp: after.state,
      deliveredToWorker: (fake.ctx.sessionController.prompt as any).mock.calls.length,
      watchdogWouldSweep: after.state === 'running',
    }, null, 2))

    // Delivered to the Worker, but the Task still reads "ready" — so the
    // Watchdog (which only sweeps `running`/`pending`) never checks it.
    expect(stateAfterReport).toBe('ready')
    expect(after.state).toBe('ready')
    expect((fake.ctx.sessionController.prompt as any).mock.calls.length).toBe(1)
  })
})
