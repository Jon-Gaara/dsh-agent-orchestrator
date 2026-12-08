import { describe, it, expect, vi } from 'vitest'
import { TaskStore } from '../src/core/store.ts'

/**
 * Deciding an approval from the panel.
 *
 * The shipped approval UI renders inside the conversation composer, so a Worker
 * session whose transcript cannot be opened has NO way to answer — the Task
 * stalls forever. The plugin therefore answers `approval/request` itself and
 * exposes that decision to the panel, racing the native answerer so both remain
 * usable.
 *
 * These tests drive the real plugin activation and the real event dispatch, so
 * the ledger/wiring is exercised, not a mock of it.
 */
import * as plugin from '../src/index.ts'
import { makeTestCtx } from './fake-ctx.ts'

const bootWithApprovals = async () => {
  const fake = makeTestCtx()
  await plugin.apply(fake.ctx, {}, { onRuntime: (r) => { fake.ctx.__runtime = r } })
  return fake
}

/**
 * Fire `approval/request` the way the host does.
 *
 * The chain is built bottom-up: `bottom` is the innermost fallback (what the
 * approval service supplies when no listener claims the request), and each
 * listener wraps the previous one so its `next()` calls downstream.
 *
 * @returns the outermost promise, i.e. the outcome the service would receive.
 */
const fireApproval = (
  fake: ReturnType<typeof makeTestCtx>,
  sessionId: string,
  toolName: string,
  bottom: () => Promise<unknown> = async () => 'unavailable',
): Promise<unknown> => {
  const listeners = fake.ctx.__listeners.get('approval/request') ?? []
  let downstream: () => Promise<unknown> = bottom
  for (const fn of listeners) {
    const previous = downstream
    downstream = () => Promise.resolve(fn({ agent: { id: sessionId }, toolName }, previous))
  }
  return downstream()
}

describe('panel approval answers', () => {
  it('answers an open request from the panel and clears the flag', async () => {
    const fake = await bootWithApprovals()
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r1' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments.length = 0
    task.assignments.push({ id: 'a1', taskId: task.id, state: 'running', workerSessionId: 'worker-1' } as never)

    // The approval hangs (the native UI nobody can reach never answers).
    let settled: string | undefined
    const pending = fireApproval(fake, 'worker-1', 'write').then((outcome) => {
      settled = String(outcome)
    })

    // The projection says a human is needed in the meantime.
    const snapshot = await fake.ctx.remote.routerWorkerPanel.snapshot()
    expect(snapshot.tasks[0].pendingApprovalTool).toBe('write')
    expect(snapshot.tasks[0].needsHuman).toBe(true)

    // The panel approves.
    const answer = await fake.ctx.remote.routerWorkerPanel.answerApproval(task.id, 'allow')
    expect(answer.answered).toBe(true)
    await pending
    expect(settled).toBe('allowed-once')

    // Settled: nothing is pending any more.
    const after = await fake.ctx.remote.routerWorkerPanel.snapshot()
    expect(after.tasks[0].pendingApprovalTool).toBeUndefined()
    expect(after.tasks[0].needsHuman).toBe(false)
  })

  it('rejects from the panel', async () => {
    const fake = await bootWithApprovals()
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r2' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments.length = 0
    task.assignments.push({ id: 'a2', taskId: task.id, state: 'running', workerSessionId: 'worker-2' } as never)

    let settled: string | undefined
    const pending = fireApproval(fake, 'worker-2', 'bash').then((outcome) => { settled = String(outcome) })
    await fake.ctx.remote.routerWorkerPanel.answerApproval(task.id, 'deny')
    await pending
    expect(settled).toBe('rejected')
  })

  it('reports that no request is open when the task has none', async () => {
    const fake = await bootWithApprovals()
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r3' }, 'general')

    const answer = await fake.ctx.remote.routerWorkerPanel.answerApproval(task.id, 'allow')
    expect(answer.answered).toBe(false)
  })

  it('leaves a Router approval to the shipped answerer', async () => {
    const fake = await bootWithApprovals()
    // No task owns this session, so the native path decides.
    const native = vi.fn(async () => 'allowed-once' as const)
    const outcome = await fireApproval(fake, 'router-session', 'write', native)
    expect(outcome).toBe('allowed-once')
    expect(native).toHaveBeenCalled()
  })
})
describe('approval timeout lifecycle', () => {
  // Each approval used to register a 10-minute timer and never cancel it, so a
  // request answered in one second still held a timer for ten minutes.
  it('cancels the timeout once the request is answered', async () => {
    const fake = makeTestCtx()
    await plugin.apply(fake.ctx, {}, { onRuntime: (r) => { fake.ctx.__runtime = r } })
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r-timer' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments.length = 0
    task.assignments.push({ id: 'a', taskId: task.id, state: 'running', workerSessionId: 'w-timer' } as never)

    const before = fake.timeouts.length
    let settled: string | undefined
    const pending = fireApproval(fake, 'w-timer', 'write').then((o) => { settled = String(o) })

    await runtime.relay ? undefined : undefined
    await fake.ctx.remote.routerWorkerPanel.answerApproval(task.id, 'deny')
    await pending

    expect(settled).toBe('rejected')
    const scheduled = fake.timeouts[before]
    expect(scheduled, 'a timeout was scheduled').toBeTruthy()
    expect(scheduled.canceled, 'and cancelled when the request settled').toBe(true)
  })
})
