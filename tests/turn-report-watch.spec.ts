import { describe, it, expect, vi } from 'vitest'
import { TaskStore } from '../src/core/store.ts'
import { TurnReportWatch, ASK_TEXT } from '../src/host/turn-report-watch.ts'

/**
 * Spec §11: "turn 结束无终态 Report → 向该 Worker 请求一次状态；仍无则 Task failed".
 *
 * The check leans on the state machine rather than bookkeeping reports: a
 * terminal report TRANSITIONS the Task out of `running`, so "the turn ended and
 * the state is still `running`" is exactly "no terminal report yet".
 */
const harness = (giveUpAfter?: number) => {
  const store = new TaskStore()
  const inject = vi.fn(async () => {})
  const watch = new TurnReportWatch({ store, bridge: { inject } as never, giveUpAfter })
  const running = (sessionId: string) => {
    const t = store.createTask({ text: 'x', ref: `r-${sessionId}` }, 'general')
    store.transition(t.id, 'running', 'router')
    t.assignments.length = 0
    t.assignments.push({ id: 'a', taskId: t.id, state: 'running', workerSessionId: sessionId } as never)
    return t.id
  }
  return { store, inject, watch, running }
}

describe('turn-report watch', () => {
  it('asks once when a worker turn ends without a terminal report', () => {
    const h = harness()
    const taskId = h.running('sess-1')

    expect(h.watch.onTurnStopping('sess-1')).toBe('asked')
    expect(h.inject).toHaveBeenCalledTimes(1)
    expect(h.inject).toHaveBeenCalledWith('sess-1', ASK_TEXT)
    // The ask does not change the state: only a REAL report does.
    expect(h.store.getTask(taskId)!.state).toBe('running')
    expect(h.watch.pendingAsks).toBe(1)
  })

  it('fails the task when a second turn ends and the ask went unanswered', () => {
    const h = harness()
    const taskId = h.running('sess-2')

    h.watch.onTurnStopping('sess-2')
    expect(h.watch.onTurnStopping('sess-2')).toBe('failed')

    const task = h.store.getTask(taskId)!
    expect(task.state).toBe('failed')
    expect(task.latestReport!.kind).toBe('failed')
    expect(task.latestReport!.summary).toMatch(/终态报告/)
    // Only the first turn produced an injection.
    expect(h.inject).toHaveBeenCalledTimes(1)
    expect(h.watch.pendingAsks).toBe(0)
  })

  it('leaves a task alone once it has a terminal report', () => {
    const h = harness()
    const taskId = h.running('sess-3')
    h.store.setReport(taskId, { kind: 'ready', summary: 'done', producedAt: Date.now() })

    expect(h.watch.onTurnStopping('sess-3')).toBe('ignored')
    expect(h.inject).not.toHaveBeenCalled()
    expect(h.store.getTask(taskId)!.state).toBe('ready')
  })

  it('ignores sessions that are not worker sessions', () => {
    const h = harness()
    expect(h.watch.onTurnStopping('router-session')).toBe('ignored')
    expect(h.inject).not.toHaveBeenCalled()
  })

  it('clears the strike when the task leaves running for another reason', () => {
    const h = harness()
    const taskId = h.running('sess-5')
    h.watch.onTurnStopping('sess-5')
    expect(h.watch.pendingAsks).toBe(1)

    // A human stops it: nothing left to ask about.
    h.store.transition(taskId, 'stopped', 'human')
    expect(h.watch.onTurnStopping('sess-5')).toBe('ignored')
    expect(h.watch.pendingAsks).toBe(0)
  })

  it('honours a more patient giveUpAfter', () => {
    const h = harness(3)
    const taskId = h.running('sess-6')
    expect(h.watch.onTurnStopping('sess-6')).toBe('asked')
    expect(h.watch.onTurnStopping('sess-6')).toBe('asked')
    expect(h.watch.onTurnStopping('sess-6')).toBe('failed')
    expect(h.store.getTask(taskId)!.state).toBe('failed')
  })

  it('never throws when the injection fails', () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r-boom' }, 'general')
    store.transition(t.id, 'running', 'router')
    t.assignments.push({ id: 'a', taskId: t.id, state: 'running', workerSessionId: 'sess-boom' } as never)
    const inject = vi.fn(() => { throw new Error('torn down') })
    const onError = vi.fn()
    const watch = new TurnReportWatch({ store, bridge: { inject } as never, onError })

    expect(() => watch.onTurnStopping('sess-boom')).not.toThrow()
    expect(onError).toHaveBeenCalled()
  })
})

describe('giving up hands the failure over', () => {
  // `setReport` alone changed the state and nothing else: the slot was never
  // released (three give-ups deadlocked a maxWorkers pool for good) and the
  // Router was never told. The hand-off is where the relay does all three.
  it('calls onGaveUp instead of writing the report itself', () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r-giveup' }, 'general')
    store.transition(t.id, 'running', 'router')
    t.assignments.push({ id: 'a', taskId: t.id, state: 'running', workerSessionId: 's1' } as never)
    const onGaveUp = vi.fn()
    const watch = new TurnReportWatch({
      store,
      bridge: { inject: async () => {} } as never,
      onGaveUp,
    })

    watch.onTurnStopping('s1')
    expect(watch.onTurnStopping('s1')).toBe('failed')
    expect(onGaveUp).toHaveBeenCalledTimes(1)
    const [taskId, report] = onGaveUp.mock.calls[0] as [string, { kind: string }]
    expect(taskId).toBe(t.id)
    expect(report.kind).toBe('failed')
    // The watcher must NOT have written it: doing both would double-record.
    expect(store.getTask(t.id)!.latestReport).toBeUndefined()
    expect(store.getTask(t.id)!.state).toBe('running')
  })

  it('attributes its own verdict to the host when no hand-off is configured', () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r-giveup2' }, 'general')
    store.transition(t.id, 'running', 'router')
    t.assignments.push({ id: 'a', taskId: t.id, state: 'running', workerSessionId: 's2' } as never)
    const watch = new TurnReportWatch({ store, bridge: { inject: async () => {} } as never })

    watch.onTurnStopping('s2')
    watch.onTurnStopping('s2')
    const task = store.getTask(t.id)!
    expect(task.state).toBe('failed')
    // Not 'worker': the Worker never said this.
    expect(task.ended?.by).toBe('host')
  })
})
