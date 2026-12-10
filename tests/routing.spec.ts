// tests/routing.spec.ts
import { describe, it, expect } from 'vitest'
import { TaskStore } from '../src/core/store.ts'
import {
  parseReference,
  decideFastPath,
  handback,
  handbackOrigin,
  handbackOriginKey,
  recordFanOut,
  routeDecision,
  type RouteItem,
} from '../src/core/routing.ts'

describe('two-level routing', () => {
  it('parses @taskId and panel selection', () => {
    expect(parseReference('@task-abc123 继续')).toBe('task-abc123')
    expect(parseReference('普通问题')).toBeNull()
    expect(decideFastPath('普通问题', 'task-abc123', new TaskStore()).taskId).toBe('task-abc123')
  })

  it('Fast Path goes straight to the Worker and never triggers router_route', () => {
    const s = new TaskStore()
    const t = s.createTask({ text: 'x', ref: 'r1' }, 'general')
    const d = decideFastPath(`@${t.id} 继续`, undefined, s)
    expect(d.kind).toBe('fan-out')
    expect(d.taskId).toBe(t.id)
    expect(d.kind).not.toBe('slow')
  })

  it('does not deliver to a human-stopped task', () => {
    const s = new TaskStore()
    const t = s.createTask({ text: 'x', ref: 'r1' }, 'general')
    s.transition(t.id, 'running', 'router')
    s.transition(t.id, 'stopped', 'human')
    expect(decideFastPath(`@${t.id} 继续`, undefined, s).kind).toBe('stopped')
  })

  it('an un-referenced message goes to Slow Path', () => {
    expect(decideFastPath('帮我加个暗色模式', undefined, new TaskStore()).kind).toBe('slow')
  })

  it('handback requeues exactly once and never returns to the same task', () => {
    const s = new TaskStore()
    const t = s.createTask({ text: 'x', ref: 'r1' }, 'general')
    const i = s.addInput(t.id, 'fan-out', '超出范围')
    expect(handback(t.id, i.id, '不属于本任务', s).requeue).toBe(true)
    expect(handback(t.id, i.id, 'again', s).requeue).toBe(false)
  })

  // Hardening: a router-stopped (terminal) task is never delivered to either.
  it('does not deliver to a router-stopped task', () => {
    const s = new TaskStore()
    const t = s.createTask({ text: 'x', ref: 'r1' }, 'general')
    s.transition(t.id, 'running', 'router')
    s.transition(t.id, 'stopped', 'router')
    expect(decideFastPath(`@${t.id} 继续`, undefined, s).kind).toBe('stopped')
  })

  // Hardening: routingNote over 30 words is refused without aborting a batch.
  it('refuses an over-long routingNote and keeps accept idempotent', () => {
    const s = new TaskStore()
    const refused = routeDecision({ sourceRef: 'r2', kind: 'accept', routingNote: 'x '.repeat(31) }, s)
    expect(refused.refused).toBe(true)
    expect(s.listTasks()).toHaveLength(0)
    const a = routeDecision({ sourceRef: 'r1', kind: 'accept', title: '任务一' }, s)
    const b = routeDecision({ sourceRef: 'r1', kind: 'accept', title: '任务一' }, s)
    expect(a.taskId).toBe(b.taskId)
    expect(s.listTasks()).toHaveLength(1)
  })

  // Hardening: attach/stop never throw on a terminal target and refuse attaches.
  it('refuses attach to a stopped task and re-stopping is idempotent', () => {
    const s = new TaskStore()
    const t = s.createTask({ text: 'x', ref: 'r1' }, 'general')
    s.transition(t.id, 'running', 'router')
    s.transition(t.id, 'stopped', 'human')
    expect(routeDecision({ sourceRef: 'x1', kind: 'attach', targetTaskId: t.id, request: 'follow-up', reason: 'q' }, s).refused).toBe(true)
    expect(routeDecision({ sourceRef: 'x2', kind: 'stop', targetTaskId: t.id }, s).decision).toBe('stopped')
  })

  // Fix round 1 / CRITICAL #2 (spec §8): a completed but NOT human-stopped Task
  // revives to `running` on attach, and the message is delivered as an Input.
  // Before the fix `ready`/`failed` could only go to `stopped`, so attach was
  // impossible while Fast Path still fanned out to them — the two disagreed.
  it('attach revives a ready task to running and delivers the input', () => {
    const s = new TaskStore()
    const t = s.createTask({ text: 'x', ref: 'r1' }, 'general')
    s.transition(t.id, 'running', 'router')
    s.transition(t.id, 'ready', 'worker')
    const r = routeDecision({ sourceRef: 'x1', kind: 'attach', targetTaskId: t.id, request: 'follow-up', reason: '补充一句' }, s)
    expect(r.refused).toBeUndefined()
    expect(r.decision).toBe('attached')
    expect(r.taskId).toBe(t.id)
    expect(s.getTask(t.id)!.state).toBe('running')
    expect(s.getTask(t.id)!.inputs).toHaveLength(1)
    expect(s.getTask(t.id)!.inputs[0].kind).toBe('fan-out')
    expect(s.getTask(t.id)!.inputs[0].content).toBe('follow-up')
  })

  it('attach revives a failed task to running', () => {
    const s = new TaskStore()
    const t = s.createTask({ text: 'x', ref: 'r1' }, 'general')
    s.transition(t.id, 'running', 'router')
    s.transition(t.id, 'failed', 'worker')
    const r = routeDecision({ sourceRef: 'x1', kind: 'attach', targetTaskId: t.id, request: 'follow-up', reason: '再试一次' }, s)
    expect(r.decision).toBe('attached')
    expect(s.getTask(t.id)!.state).toBe('running')
    expect(s.getTask(t.id)!.inputs[0].content).toBe('follow-up')
  })

  // Revival must not resurrect `stopped` (terminal) nor a human-stopped Task.
  it('still refuses attach to a router-stopped task', () => {
    const s = new TaskStore()
    const t = s.createTask({ text: 'x', ref: 'r1' }, 'general')
    s.transition(t.id, 'running', 'router')
    s.transition(t.id, 'stopped', 'router')
    const r = routeDecision({ sourceRef: 'x1', kind: 'attach', targetTaskId: t.id, request: 'follow-up', reason: 'q' }, s)
    expect(r.refused).toBe(true)
    expect(s.getTask(t.id)!.state).toBe('stopped')
    expect(s.getTask(t.id)!.inputs).toHaveLength(0)
  })

  it('still refuses attach to a human-stopped task', () => {
    const s = new TaskStore()
    const t = s.createTask({ text: 'x', ref: 'r1' }, 'general')
    s.transition(t.id, 'running', 'router')
    s.transition(t.id, 'stopped', 'human')
    const r = routeDecision({ sourceRef: 'x1', kind: 'attach', targetTaskId: t.id, request: 'follow-up', reason: 'q' }, s)
    expect(r.refused).toBe(true)
    expect(s.getTask(t.id)!.stoppedByHuman).toBe(true)
    expect(s.getTask(t.id)!.inputs).toHaveLength(0)
  })

  // Fix round 1 / IMPORTANT #1: a hallucinated `kind` must be refused, not
  // returned as `undefined`, so Task 8 never aborts the whole 1..20 batch.
  it('refuses an unknown kind without aborting the batch', () => {
    const s = new TaskStore()
    const items: RouteItem[] = [
      { sourceRef: 'r1', kind: 'accept', title: '任务一' },
      { sourceRef: 'r2', kind: 'bogus' as RouteItem['kind'] },
      { sourceRef: 'r3', kind: 'accept', title: '任务三' },
    ]
    const results = items.map(i => routeDecision(i, s))
    expect(results).toHaveLength(3)
    expect(results[0].refused).toBeUndefined()
    expect(results[0].taskId).toBeTruthy()
    expect(results[1].refused).toBe(true)
    expect(results[1].reason).toBe('unknown kind')
    expect(results[2].refused).toBeUndefined()
    expect(results[2].taskId).toBeTruthy()
    expect(s.listTasks()).toHaveLength(2)
  })

  it('never throws on a non-object route item', () => {
    const s = new TaskStore()
    let r: ReturnType<typeof routeDecision> | undefined
    expect(() => { r = routeDecision(null as unknown as RouteItem, s) }).not.toThrow()
    expect(r).toBeDefined()
    expect(r!.refused).toBe(true)
    expect(s.listTasks()).toHaveLength(0)
  })

  // IMPORTANT #9: an accept that carries no original request text is refused —
  // the Task's "original request" must never be the Router's own summary.
  it('refuses an accept without original request text', () => {
    const s = new TaskStore()
    const r = routeDecision({ sourceRef: 'r1', kind: 'accept', reason: 'router summary', type: 'general' }, s)
    expect(r.refused).toBe(true)
    expect(r.reason).toMatch(/original request/i)
    // `request` is the canonical field; `title` is its alias.
    const ok = routeDecision({ sourceRef: 'r2', kind: 'accept', request: '用户原话', type: 'general' }, s)
    expect(ok.refused).toBeUndefined()
    expect(ok.decision).toBe('accepted')
    expect(s.getTask(ok.taskId!)!.source.text).toBe('用户原话')
  })

  // IMPORTANT #10: sourceRef is the idempotency key — without it two accept
  // items collapse into ONE Task while both look accepted.
  it('refuses items that omit the sourceRef idempotency key', () => {
    const s = new TaskStore()
    const a = routeDecision({ kind: 'accept', title: '任务一' } as RouteItem, s)
    const b = routeDecision({ kind: 'accept', title: '任务二' } as RouteItem, s)
    expect(a.refused).toBe(true)
    expect(b.refused).toBe(true)
    expect(s.listTasks()).toHaveLength(0)
  })

  // Fix round 1 / IMPORTANT #3: `disposition: fan-out` needs an implementation
  // site; decideFastPath stays pure, so delivery goes through recordFanOut.
  it('records both the fan-out input and the fan-out disposition', () => {
    const s = new TaskStore()
    const t = s.createTask({ text: 'x', ref: 'r1' }, 'general')
    s.transition(t.id, 'running', 'router')
    const input = recordFanOut('msg-9', t.id, '继续', s)
    expect(input.taskId).toBe(t.id)
    expect(input.kind).toBe('fan-out')
    expect(input.content).toBe('继续')
    const stored = s.getTask(t.id)!.inputs.find(i => i.id === input.id)
    expect(stored).toBeDefined()
    expect(stored!.kind).toBe('fan-out')
    const d = s.listDispositions().find(x => x.sourceRef === 'msg-9')
    expect(d).toBeDefined()
    expect(d!.kind).toBe('fan-out')
    expect(d!.taskId).toBe(t.id)
  })

  // Fix round 1 / IMPORTANT #4: the requeued message keeps its own sourceRef, so
  // the origin Task is reported (and durably marked on the input id) — attach
  // must not be able to re-attach it to originTaskId.
  it('handback reports its origin task and only requeues once', () => {
    const s = new TaskStore()
    const t = s.createTask({ text: 'x', ref: 'r1' }, 'general')
    const i = s.addInput(t.id, 'fan-out', '超出范围')

    const first = handback(t.id, i.id, '不属于本任务', s)
    expect(first).toEqual({ requeue: true, originTaskId: t.id })
    expect(handbackOrigin(i.id, s)).toBe(t.id)

    const rows = s.listDispositions()
    expect(rows.find(d => d.sourceRef === i.id)!.kind).toBe('handback')
    const origin = rows.find(d => d.sourceRef === handbackOriginKey(i.id))!
    expect(origin.kind).toBe('handback-origin')
    expect(origin.taskId).toBe(t.id)

    const second = handback(t.id, i.id, 'again', s)
    expect(second).toEqual({ requeue: false })
    expect('originTaskId' in second).toBe(false)
  })

  it('ignores a task id that is not a real mention', () => {
    // An address, and a pasted log line, both used to route the message.
    expect(parseReference('mail someone@task-abc for details')).toBeNull()
    expect(parseReference('see task-abc in the log')).toBeNull()
    // A genuine mention still parses, in every position that matters.
    expect(parseReference('@task-abc 看一下')).toBe('task-abc')
    expect(parseReference('看下 (@task-abc)')).toBe('task-abc')
  })
})
