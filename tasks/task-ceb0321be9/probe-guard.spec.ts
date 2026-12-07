// 只读探针 v5：严格验证「文件路径守卫在真实启动顺序下从不生效，且不会被后续触发修复」。
// 不修改仓库任何文件。
import { describe, it, expect } from 'vitest'
import * as plugin from '../../src/index.ts'
import { makeTestCtx } from '../../tests/fake-ctx.ts'

describe('D. path guard never applies to a real Worker session', () => {
  it('classify runs before the session is attached, and no later trigger repairs it', async () => {
    const fake = makeTestCtx()
    // Give the global tool registry a `get` so guardFileTools CAN produce
    // definitions — this removes "the fake has no tools.get" as an explanation.
    ;(fake.ctx.tools as any).get = (name: string) => ({ name, execute: () => 'ok' })

    const classifyLog: Array<{ at: string; attached: boolean; workDirKnown: boolean }> = []
    // Real Host order: the Agent announces DURING sessionController.create,
    // i.e. before createWorkerSession resolves and before attachSession runs.
    ;(fake.ctx.sessionController.create as any).mockImplementation(async (request: any) => {
      const sessionId = `sess-${request.agentPreset ?? 'x'}`
      fake.ctx.__listeners.get('agent/created')?.forEach((fn: any) =>
        fn({ agent: { session: { id: sessionId }, ctx: fake.agentCtxFor(sessionId) } }))
      return { sessionId }
    })

    let runtime: any
    await plugin.apply(
      fake.ctx,
      { watchdog: { enabled: false, sweepMs: 60000, silenceMs: 900000, queueRemindMs: 1800000, noResponseMs: 300000 } },
      { onRuntime: (r) => { runtime = r; fake.ctx.__runtime = r } },
    )

    // Router first, as in a real session.
    fake.ctx.__listeners.get('agent/created')!.forEach((fn: any) =>
      fn({ agent: { session: { id: 'router-1' }, ctx: fake.agentCtxFor('router-1') } }))

    const task = runtime.store.createTask({ text: 'write a file', ref: 'r1' }, 'general')
    await runtime.workerManager.launch(task.id)

    const sessionId = task.assignments[0].workerSessionId
    const scope = fake.agentCtxFor(sessionId)
    const afterLaunch = (scope.tools.register as any).mock.calls.map((c: any[]) => (c[0] as { name?: string }).name)

    // A later trigger (agent/pre-step, the documented safety net) must repair it.
    fake.ctx.__listeners.get('agent/pre-step')?.forEach((fn: any) =>
      fn({ agent: { session: { id: sessionId }, ctx: scope } }, () => Promise.resolve({ kind: 'enter', messages: [] })))
    await Promise.resolve()
    const afterPreStep = (scope.tools.register as any).mock.calls.map((c: any[]) => (c[0] as { name?: string }).name)

    console.log(JSON.stringify({
      sessionId,
      workDirsHasTask: runtime.workDirs.has(task.id),
      restrictCalls: (scope.tools.restrict as any).mock.calls,
      guardToolsAfterLaunch: afterLaunch,
      guardToolsAfterPreStep: afterPreStep,
    }, null, 2))

    expect(runtime.workDirs.has(task.id)).toBe(true)
    // The guard never ran, and the pre-step safety net did not repair it.
    expect(afterLaunch).toEqual([])
    expect(afterPreStep).toEqual([])
  })
})
