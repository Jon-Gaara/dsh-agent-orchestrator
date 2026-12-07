// 只读探针 v8：验证「注入 Router 收件箱的消息（报告/回复/提醒）会被 Fast Path 误判」。
// 依据：dsh-agent-loop 的 inbox.mutate 对每条插入消息 emit("agent/inbox/inserted")，
//       而 sessionController.prompt → agent.inject/send → inbox.splice，
//       所以插件自己的 bridge.inject 也会触发 Fast Path 判定。
// 不修改仓库任何文件。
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

const fireInbox = (fake: any, sessionId: string, message: unknown): void => {
  fake.ctx.__listeners.get('agent/inbox/inserted')!.forEach((fn: any) =>
    fn({ agent: { session: { id: sessionId } }, message }))
}

describe('H. an injected worker-report is diverted to another Worker when a target is selected', () => {
  it('the report never reaches the Router and is delivered to the selected Worker instead', async () => {
    const { fake, runtime } = await boot()
    const store = runtime.store

    // Task A (finished, has a live session) and Task B (the one that will report).
    const a = store.createTask({ text: 'A', ref: 'ra' }, 'general')
    store.transition(a.id, 'running', 'router')
    a.assignments[0].workerSessionId = 'sess-worker-A'
    a.assignments[0].state = 'running'
    store.setReport(a.id, { kind: 'ready', summary: 'A done', producedAt: Date.now() })

    const b = store.createTask({ text: 'B', ref: 'rb' }, 'general')
    store.transition(b.id, 'running', 'router')
    b.assignments[0].workerSessionId = 'sess-worker-B'
    b.assignments[0].state = 'running'

    // The user clicked "set as follow-up target" on Task A in the panel.
    fake.ctx.__listeners.get('agent/inbox/inserted') // ensure listener exists
    await fake.ctx.remote.routerWorkerPanel.selectTarget(a.id)
    expect(runtime.selectedTaskId).toBe(a.id)

    // Task B's Worker reports `ready`. ReportRelay injects ONE message into the
    // Router session — which, in the real Host, fires agent/inbox/inserted for it.
    const reportText = JSON.stringify({
      type: 'worker-report',
      taskId: b.id,
      report: { kind: 'ready', summary: 'B is finished', producedAt: Date.now() },
    })
    const reportMessage = { id: 'injected-report-1', role: 'user', content: [{ type: 'text', text: reportText }] }
    fireInbox(fake, 'router-1', reportMessage)
    await new Promise((r) => setTimeout(r, 20))

    // Where did the report text go?
    const prompts = (fake.ctx.sessionController.prompt as any).mock.calls
      .map((c: any[]) => ({ sessionId: c[0]?.sessionId, text: c[0]?.content?.[0]?.text }))

    // And what does the Router's own step now see?
    const runPreStep = async (): Promise<any> => {
      let decision: any = { kind: 'enter', messages: [reportMessage] }
      for (const fn of fake.ctx.__listeners.get('agent/pre-step') ?? []) {
        decision = await fn({ agent: { session: { id: 'router-1' } } }, () => Promise.resolve(decision))
      }
      return decision
    }
    const decision = await runPreStep()

    console.log(JSON.stringify({
      selectedTargetBefore: a.id,
      prompts,
      routerStepDecision: decision.kind,
      routerSees: decision.kind === 'enter' ? decision.messages.map((m: any) => m.id) : [],
      taskAInputs: store.getTask(a.id)!.inputs.map((i: any) => i.content.slice(0, 60)),
      selectionCleared: runtime.selectedTaskId === undefined,
    }, null, 2))

    // The report was delivered to Worker A, not to the Router.
    expect(prompts.some((p: any) => p.sessionId === 'sess-worker-A')).toBe(true)
    expect(prompts.some((p: any) => p.sessionId === 'router-1')).toBe(false)
    // And the Router's step dropped it entirely.
    expect(decision.kind).toBe('reject')
  })
})

describe('I. a report whose summary mentions another task id is fanned out to that task', () => {
  it('no panel selection needed — an @task-id inside a Worker summary is enough', async () => {
    const { fake, runtime } = await boot()
    const store = runtime.store

    const a = store.createTask({ text: 'A', ref: 'ra' }, 'general')
    store.transition(a.id, 'running', 'router')
    a.assignments[0].workerSessionId = 'sess-worker-A'
    a.assignments[0].state = 'running'

    const b = store.createTask({ text: 'B', ref: 'rb' }, 'general')
    store.transition(b.id, 'running', 'router')
    b.assignments[0].workerSessionId = 'sess-worker-B'
    b.assignments[0].state = 'running'

    // Worker B's summary quotes the other task id (it read it from a file, a
    // log, or a web page — content the Worker does not control).
    const reportText = JSON.stringify({
      type: 'worker-report',
      taskId: b.id,
      report: { kind: 'ready', summary: `和 @${a.id} 一样处理完了`, producedAt: Date.now() },
    })
    fireInbox(fake, 'router-1', { id: 'injected-report-2', role: 'user', content: [{ type: 'text', text: reportText }] })
    await new Promise((r) => setTimeout(r, 20))

    const prompts = (fake.ctx.sessionController.prompt as any).mock.calls
      .map((c: any[]) => ({ sessionId: c[0]?.sessionId }))
    console.log(JSON.stringify({ prompts, taskAInputs: store.getTask(a.id)!.inputs.length }, null, 2))

    expect(prompts.some((p: any) => p.sessionId === 'sess-worker-A')).toBe(true)
  })
})
