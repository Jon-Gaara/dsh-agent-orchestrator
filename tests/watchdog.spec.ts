import { describe, it, expect, vi } from 'vitest'
import { Watchdog } from '../src/host/watchdog.ts'
import { TaskStore } from '../src/core/store.ts'

/**
 * The Watchdog exists because a silent Worker otherwise holds a slot forever:
 * the Task stays `running`, the pool fills, and every later accept queues
 * behind a Worker that will never report. These tests pin the judgement
 * (activity vs silence), the action (cancel + release + blocked), and the
 * refusals (no heartbeat requirement inversion, no touching other tasks).
 */
const makeHarness = (opts: { silenceMs?: number; queueRemindMs?: number; noResponseMs?: number } = {}) => {
  const store = new TaskStore()
  const cancel = vi.fn()
  const complete = vi.fn()
  const remind = vi.fn()
  // Start from the REAL clock: TaskStore stamps tasks with Date.now(), so a
  // fake clock on a different base would make every Task look ancient (or
  // unborn) instead of idle.
  let clock = Date.now()
  const now = () => clock

  const watchdog = new Watchdog(
    {
      store,
      bridge: { cancel },
      workerManager: { complete },
      onQueueRemind: remind,
      now,
    },
    {
      enabled: true,
      sweepMs: 60_000,
      silenceMs: opts.silenceMs ?? 900_000,
      queueRemindMs: opts.queueRemindMs ?? 1_800_000,
      noResponseMs: opts.noResponseMs ?? 300_000,
    },
  )

  /** Create a running Task that owns a Worker session. */
  const runningTask = (text = 'a', sessionId = 'sess-1'): string => {
    const task = store.createTask({ text, ref: `r-${text}` }, 'general')
    store.transition(task.id, 'running', 'router')
    // Replace the assignment createTask seeded: the Watchdog reads
    // `assignments[0]`, so the session must be the FIRST one.
    task.assignments.length = 0
    task.assignments.push({ id: `a-${task.id}`, taskId: task.id, state: 'running', workerSessionId: sessionId } as never)
    return task.id
  }

  const advance = (ms: number): void => { clock += ms }

  return { store, cancel, complete, remind, watchdog, now, advance, runningTask, clockNow: () => clock }
}

describe('Watchdog: silent Worker recovery', () => {
  it('cancels a silent Worker, frees its slot and blocks the Task', () => {
    const h = makeHarness({ silenceMs: 900_000 })
    const taskId = h.runningTask()

    // It DID work once (a heartbeat), then went quiet: this is the silence case,
    // distinct from a session that never spoke at all.
    h.watchdog.touch('sess-1')
    h.advance(910_000)
    const actions = h.watchdog.sweep()

    expect(h.cancel).toHaveBeenCalledWith('sess-1')
    expect(h.complete).toHaveBeenCalledWith(taskId)
    expect(h.store.getTask(taskId)!.state).toBe('blocked')
    // The verdict is recorded as the WATCHDOG's, not the Worker's: storing it
    // as a worker report made the panel show a `blocked` the Worker never sent.
    expect(h.store.getTask(taskId)!.ended?.by).toBe('watchdog')
    expect(h.store.getTask(taskId)!.latestReport?.summary).toMatch(/silent/i)

    // The Session still exists, so the assignment keeps its id — only its state
    // changes. `sessionOf()` ignores an ended assignment, so nothing is delivered
    // to a Worker the Watchdog has already given up on.
    expect(h.store.getTask(taskId)!.assignments[0]?.state).toBe('ended')
    expect(h.store.getTask(taskId)!.assignments[0]?.workerSessionId).toBeTruthy()
    // The action also carries how long it had been silent; assert the part
    // that identifies the decision, not the exact millisecond.
    expect(actions).toHaveLength(1)
    expect(actions[0]).toMatchObject({ kind: 'silenced', taskId })
  })

  it('keeps a Worker alive while it keeps producing events', () => {
    const h = makeHarness({ silenceMs: 900_000 })
    const taskId = h.runningTask('a', 'sess-live')

    // Events arrive every 10 minutes: the Task is older than the silence limit
    // in total, but never silent for it.
    for (let i = 0; i < 5; i++) {
      h.advance(600_000)
      h.watchdog.touch('sess-live')
      h.watchdog.sweep()
    }

    expect(h.cancel).not.toHaveBeenCalled()
    expect(h.store.getTask(taskId)!.state).toBe('running')
  })

  it('does not judge a Task that has not had time to produce an event yet', () => {
    const h = makeHarness({ silenceMs: 900_000 })
    // Created just now: no events yet, but not silent either.
    const taskId = h.runningTask('fresh', 'sess-fresh')
    h.advance(1_000)

    h.watchdog.sweep()

    expect(h.cancel).not.toHaveBeenCalled()
    expect(h.store.getTask(taskId)!.state).toBe('running')
  })

  it('recovers a running task that owns no Worker session at all', () => {
    const h = makeHarness({ silenceMs: 900_000 })
    const pending = h.store.createTask({ text: 'queued', ref: 'r-q' }, 'general')
    // `running` with no Worker session: the launch died before recording one
    // (a crash during the create retries), so nothing can ever drive it and no
    // heartbeat will ever arrive — the silence rule alone could never catch it.
    const noSession = h.store.createTask({ text: 'n', ref: 'r-n' }, 'general')
    h.store.transition(noSession.id, 'running', 'router')

    h.advance(910_000)
    h.watchdog.sweep()

    expect(h.cancel).not.toHaveBeenCalled()
    // A queued task is still untouched.
    expect(h.store.getTask(pending.id)!.state).toBe('pending')
    // The orphan is surfaced instead of sitting `running` forever.
    expect(h.store.getTask(noSession.id)!.state).toBe('blocked')
    expect(h.store.getTask(noSession.id)!.latestReport?.summary).toMatch(/no Worker session/i)
  })

  // A Task that was (re)delivered but whose session NEVER spoke is a different
  // failure from silence: nothing started, so waiting the full silence window
  // only delays a recovery the user is already staring at.
  it('recovers a delivered task whose session never produced anything, sooner', () => {
    const h = makeHarness({ silenceMs: 900_000, noResponseMs: 300_000 })
    const taskId = h.runningTask('a', 'sess-mute')

    // Five minutes, no heartbeat at all.
    h.advance(310_000)
    const actions = h.watchdog.sweep()

    expect(actions).toHaveLength(1)
    expect(actions[0]).toMatchObject({ kind: 'silenced', taskId })
    expect(h.store.getTask(taskId)!.state).toBe('blocked')
    // The report names the real problem instead of calling it silence.
    expect(h.store.getTask(taskId)!.latestReport?.summary).toMatch(/no activity/i)

    // Under the short window nothing happens yet.
    const other = makeHarness({ silenceMs: 900_000, noResponseMs: 300_000 })
    const fresh = other.runningTask('b', 'sess-fresh')
    other.advance(120_000)
    expect(other.watchdog.sweep()).toHaveLength(0)
    expect(other.store.getTask(fresh)!.state).toBe('running')
  })
  it('reclaims the slot so a queued task can start', () => {
    const h = makeHarness({ silenceMs: 900_000, queueRemindMs: 60_000, noResponseMs: 300_000 })
    const a = h.runningTask('a', 'sess-a')
    const b = h.store.createTask({ text: 'b', ref: 'r-b' }, 'general')

    h.advance(910_000)
    h.watchdog.sweep()

    // The slot was returned, so the owner (WorkerManager.complete) is what the
    // queue drain hangs off; the Watchdog must call exactly that.
    expect(h.complete).toHaveBeenCalledTimes(1)
    expect(h.store.getTask(a)!.state).toBe('blocked')
    // The queued Task is untouched by the Watchdog itself.
    expect(h.store.getTask(b.id)!.state).toBe('pending')
  })

  it('reminds an over-long queue once per Task', () => {
    const h = makeHarness({ queueRemindMs: 300_000, noResponseMs: 300_000 })
    const queued = h.store.createTask({ text: 'q', ref: 'r-q' }, 'general')

    h.advance(300_001)
    h.watchdog.sweep()
    h.advance(300_001)
    h.watchdog.sweep()

    expect(h.remind).toHaveBeenCalledTimes(1)
    expect(h.remind).toHaveBeenCalledWith(queued.id, expect.any(Number))
  })

  it('does nothing at all when disabled', () => {
    const h = makeHarness({ silenceMs: 900_000 })
    const taskId = h.runningTask()
    const disabled = new Watchdog(
      { store: h.store, bridge: { cancel: h.cancel }, workerManager: { complete: h.complete }, now: h.now },
      { enabled: false, sweepMs: 60_000, silenceMs: 1, queueRemindMs: 1, noResponseMs: 1 },
    )

    h.advance(10_000_000)
    const actions = disabled.sweep()

    expect(actions).toEqual([])
    expect(h.cancel).not.toHaveBeenCalled()
    expect(h.complete).not.toHaveBeenCalled()
    expect(h.store.getTask(taskId)!.state).toBe('running')
  })

  it('forgets activity for a Task that reached a terminal report', () => {
    const h = makeHarness({ silenceMs: 900_000 })
    const taskId = h.runningTask('a', 'sess-done')
    h.watchdog.touch('sess-done')
    h.store.setReport(taskId, { kind: 'ready', summary: 'done', producedAt: h.clockNow() })

    h.advance(10_000_000)
    h.watchdog.sweep()

    // `ready` is not `running`: a finished Task is never "silent".
    expect(h.cancel).not.toHaveBeenCalled()
    expect(h.store.getTask(taskId)!.state).toBe('ready')
  })
})