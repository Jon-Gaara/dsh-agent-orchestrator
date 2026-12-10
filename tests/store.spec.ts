// tests/store.spec.ts
import { describe, it, expect } from 'vitest'
import { TaskStore } from '../src/core/store.ts'

const source = { text: '帮我加个暗色模式', ref: 'msg-1' }

describe('TaskStore state machine', () => {
  it('creates a task with threadId === id and 1 assignment', () => {
    const s = new TaskStore()
    const t = s.createTask(source, 'general')
    expect(t.id).toMatch(/^task-/)
    expect(t.threadId).toBe(t.id)
    expect(t.state).toBe('pending')
    expect(t.assignments).toHaveLength(1)
    expect(t.source.text).toBe('帮我加个暗色模式')
  })

  it('is idempotent by sourceRef', () => {
    const s = new TaskStore()
    const a = s.createTask(source, 'general')
    const b = s.createTask(source, 'general')
    expect(b.id).toBe(a.id)
    expect(s.listTasks()).toHaveLength(1)
  })

  it('rejects illegal transitions and refuses recovery after human stop', () => {
    const s = new TaskStore()
    const t = s.createTask(source, 'general')
    s.transition(t.id, 'running', 'router')
    s.transition(t.id, 'stopped', 'human')
    expect(() => s.transition(t.id, 'running', 'router')).toThrow(/stopped/)
    expect(() => s.addInput(t.id, 'fan-out', '继续')).toThrow(/terminal/)
  })

  it('keeps only the latest report and derives attention from a field', () => {
    const s = new TaskStore()
    const t = s.createTask(source, 'general')
    s.setReport(t.id, { kind: 'progress', summary: 'doing', producedAt: 1 })
    s.setReport(t.id, { kind: 'waiting', summary: '需要确认', attention: { question: '用哪个色值?' }, producedAt: 2 })
    const r = s.getTask(t.id)!.latestReport!
    expect(r.kind).toBe('waiting')
    expect(r.attention?.question).toBe('用哪个色值?')
  })

  // The report IS the outcome. Recording a `ready` report without moving the
  // Task left a finished Worker looking `running` forever in a real session
  // (panel showed work in progress; `attach` revival ran against a stale
  // state). Each outcome kind maps to its own state, and `progress` leaves the
  // live state alone.
  it('applies the state each report kind implies', () => {
    const s = new TaskStore()
    const t = s.createTask(source, 'general')
    s.transition(t.id, 'running', 'router')

    s.setReport(t.id, { kind: 'progress', summary: 'doing', producedAt: 1 })
    expect(s.getTask(t.id)!.state).toBe('running')

    s.setReport(t.id, { kind: 'waiting', summary: 'q', attention: { question: '?' }, producedAt: 2 })
    expect(s.getTask(t.id)!.state).toBe('waiting')

    // waiting -> ready is a real sequence: the Worker answers and finishes.
    s.setReport(t.id, { kind: 'ready', summary: 'done', producedAt: 3 })
    expect(s.getTask(t.id)!.state).toBe('ready')

    // A revived Task can report again, and a late report never resurrects a
    // human stop (叫停优先).
    s.transition(t.id, 'running', 'router')
    s.setReport(t.id, { kind: 'failed', summary: 'boom', producedAt: 4 })
    expect(s.getTask(t.id)!.state).toBe('failed')
    s.transition(t.id, 'stopped', 'human')
    // A late report on a stopped Task is REFUSED (not silently dropped, not a
    // resurrection): the Worker tool surface is closed for that Task.
    expect(() => s.setReport(t.id, { kind: 'ready', summary: 'late', producedAt: 5 }))
      .toThrow(/terminal|stopped/)
    expect(s.getTask(t.id)!.state).toBe('stopped')
  })

  // Cleaning up history: a finished Task can be REMOVED, and removing it must
  // also drop the dispositions that point at it — a stale `accept` row would
  // keep claiming that source message was routed to a Task that no longer
  // exists, so re-sending it would be silently swallowed.
  it('removes a finished task together with the dispositions that name it', () => {
    const s = new TaskStore()
    const t = s.createTask(source, 'general')
    s.transition(t.id, 'running', 'router')
    s.setReport(t.id, { kind: 'ready', summary: 'done', producedAt: 1 })
    expect(s.listDispositions().length).toBeGreaterThan(0)

    s.removeTask(t.id)

    expect(s.getTask(t.id)).toBeUndefined()
    expect(s.listTasks()).toHaveLength(0)
    expect(s.listDispositions().filter(d => d.taskId === t.id)).toHaveLength(0)
  })

  it('refuses to remove a task that is still in flight', () => {
    const s = new TaskStore()
    const running = s.createTask({ text: 'a', ref: 'r1' }, 'general')
    s.transition(running.id, 'running', 'router')
    expect(() => s.removeTask(running.id)).toThrow(/in flight|cannot remove/i)

    const pending = s.createTask({ text: 'b', ref: 'r2' }, 'general')
    expect(() => s.removeTask(pending.id)).toThrow(/in flight|cannot remove/i)
  })

  it('removing an unknown task is a no-op', () => {
    const s = new TaskStore()
    expect(() => s.removeTask('task-nope')).not.toThrow()
  })
  // A Worker session that already exists can be re-attached: the link is cleared
  // by `detachSession` on stop and never written when a crash lands between
  // creating the Session and recording it, but the Session itself survives.
  it('relinks an existing worker session, never overwriting a live link', () => {
    const s = new TaskStore()
    const t = s.createTask({ text: 'x', ref: 'r1' }, 'general')
    s.transition(t.id, 'running', 'router')

    expect(s.relinkWorkerSession(t.id, 'sess-found')).toBe(true)
    expect(s.getTask(t.id)!.assignments[0].workerSessionId).toBe('sess-found')

    // A second relink must not steal a link that already exists.
    expect(s.relinkWorkerSession(t.id, 'sess-other')).toBe(false)
    expect(s.getTask(t.id)!.assignments[0].workerSessionId).toBe('sess-found')

    // Unknown tasks and empty ids are refused, not thrown.
    expect(s.relinkWorkerSession('task-nope', 'sess-x')).toBe(false)
    expect(s.relinkWorkerSession(t.id, '')).toBe(false)
  })
  it('records each input once and marks it read', () => {
    const s = new TaskStore()
    const t = s.createTask(source, 'general')
    const i = s.addInput(t.id, 'fan-out', '追问')
    s.markInputRead(t.id, i.id)
    expect(s.getTask(t.id)!.inputs[0].readAt).toBeTypeOf('number')
  })

  // Fix round 1 / CRITICAL: a queued (pending) Task must be stoppable by a
  // human, and must still refuse recovery afterwards (spec §8 「叫停优先」,
  // spec §11 slot-full queued Tasks).
  it('allows a pending task to be human-stopped and still refuses recovery', () => {
    const s = new TaskStore()
    const t = s.createTask(source, 'general')
    expect(t.state).toBe('pending')
    s.transition(t.id, 'stopped', 'human')
    expect(s.getTask(t.id)!.state).toBe('stopped')
    expect(s.getTask(t.id)!.stoppedByHuman).toBe(true)
    expect(s.getTask(t.id)!.ended).toBeDefined()
    expect(() => s.transition(t.id, 'running', 'router')).toThrow(/stopped/)
    expect(() => s.addInput(t.id, 'fan-out', '继续')).toThrow(/terminal/)
  })

  // Fix round 1 / IMPORTANT #1: onPersist must actually fire on a write.
  it('calls onPersist on every write', () => {
    const s = new TaskStore()
    const calls: { tasks: number; dispositions: number }[] = []
    s.onPersist((tasks, dispositions) => {
      calls.push({ tasks: tasks.length, dispositions: dispositions.length })
    })
    const t = s.createTask(source, 'general')
    s.transition(t.id, 'running', 'router')
    s.addInput(t.id, 'fan-out', '追问')
    expect(calls.length).toBeGreaterThanOrEqual(3)
    expect(calls[0]).toEqual({ tasks: 1, dispositions: 1 })
    expect(calls.at(-1)!.tasks).toBe(1)
  })

  // Fix round 1 / IMPORTANT #2: persistence failures are observable, not
  // swallowed, and do not abort the in-memory mutation.
  it('surfaces a synchronous persist failure without aborting the mutation', () => {
    const s = new TaskStore()
    const boom = new Error('persist failed')
    const seen: unknown[] = []
    s.onPersist(() => { throw boom })
    s.onPersistError((e) => seen.push(e))
    const t = s.createTask(source, 'general')
    expect(t.state).toBe('pending')
    expect(s.getTask(t.id)).toBeDefined()
    expect(s.lastPersistError).toBe(boom)
    expect(seen).toEqual([boom])
  })

  it('surfaces an async persist rejection and clears it after a later success', async () => {
    const s = new TaskStore()
    const boom = new Error('async persist failed')
    const seen: unknown[] = []
    let fail = true
    s.onPersist(() => fail ? Promise.reject(boom) : Promise.resolve())
    s.onPersistError((e) => seen.push(e))
    s.createTask(source, 'general')
    await Promise.resolve()
    await Promise.resolve()
    expect(seen).toContain(boom)
    expect(s.lastPersistError).toBe(boom)

    fail = false
    s.upsertDisposition('msg-2', 'ignore')
    await Promise.resolve()
    await Promise.resolve()
    expect(s.lastPersistError).toBeUndefined()
  })
})

describe('report state machine', () => {
  // A Worker can report `ready`, the Router can read it, and a later `waiting`
  // (with a question) must be recordable: the finished states did not allow it,
  // so the report and the state diverged silently.
  it('lets a finished task ask a question', () => {
    for (const from of ['ready', 'blocked', 'failed'] as const) {
      const s = new TaskStore()
      const t = s.createTask({ text: 'x', ref: `r-${from}` }, 'general')
      s.transition(t.id, 'running', 'router')
      s.transition(t.id, from, 'worker')
      s.transition(t.id, 'waiting', 'worker')
      expect(s.getTask(t.id)!.state).toBe('waiting')
    }
  })
})

describe('a Worker session the person reports as blank', () => {
  // The projection check cannot detect this: the session's data is complete and
  // the GUI still renders nothing, so the only reliable witness is the person
  // who opened it.
  it('records the mark once and keeps it idempotent', () => {
    const store = new TaskStore()
    const task = store.createTask({ text: 'x', ref: 'r-broken' }, 'general')
    expect(store.getTask(task.id)!.workerSessionBroken).toBeUndefined()

    store.markWorkerSessionBroken(task.id)
    expect(store.getTask(task.id)!.workerSessionBroken).toBe(true)

    // A second click must not rewrite the timestamp.
    const before = store.getTask(task.id)!.updatedAt
    store.markWorkerSessionBroken(task.id)
    expect(store.getTask(task.id)!.updatedAt).toBe(before)
  })
})
