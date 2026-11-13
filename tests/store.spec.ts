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

  it('records each input once and marks it read', () => {
    const s = new TaskStore()
    const t = s.createTask(source, 'general')
    const i = s.addInput(t.id, 'fan-out', '追问')
    s.markInputRead(t.id, i.id)
    expect(s.getTask(t.id)!.inputs[0].readAt).toBeTypeOf('number')
  })
})
