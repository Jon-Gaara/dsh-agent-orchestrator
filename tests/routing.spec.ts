// tests/routing.spec.ts
import { describe, it, expect } from 'vitest'
import { TaskStore } from '../src/core/store.ts'
import { parseReference, decideFastPath, handback, routeDecision } from '../src/core/routing.ts'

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
    expect(routeDecision({ sourceRef: 'x1', kind: 'attach', targetTaskId: t.id, reason: 'q' }, s).refused).toBe(true)
    expect(routeDecision({ sourceRef: 'x2', kind: 'stop', targetTaskId: t.id }, s).decision).toBe('stopped')
  })
})
