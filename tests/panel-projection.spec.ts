/**
 * The projection fields the redesign depends on, and the one guard it exposed.
 *
 * Both were established by inspection during the plan review, and one of them is
 * a real bug rather than a convenience: `needsHuman` counted a STOPPED Task as
 * needing a human whenever its last report still carried an `attention`
 * question — which it does, because stopping a Task does not clear the report.
 */
import { describe, it, expect } from 'vitest'
import { TaskStore } from '../src/core/store.ts'
import { makeSnapshot } from '../src/host/remote.ts'
import { shortTitle, SHORT_TITLE_MAX } from '../src/core/short-title.ts'

const cfg = { maxWorkers: 3 } as never

const snapshotOf = (store: TaskStore) => makeSnapshot(store, cfg)

describe('shortTitle', () => {
  it('takes the first non-empty line', () => {
    expect(shortTitle('\n\n  帮我建个文件\n第二行', 40)).toBe('帮我建个文件')
  })

  it('truncates to the budget INCLUDING the ellipsis', () => {
    const long = 'a'.repeat(80)
    const out = shortTitle(long, 10)
    expect(out).toHaveLength(10)
    expect(out.endsWith('…')).toBe(true)
  })

  it('falls back when there is no text at all', () => {
    expect(shortTitle('   \n  ', 40, 'task-abc')).toBe('task-abc')
  })

  it('defaults to 40 characters', () => {
    expect(shortTitle('a'.repeat(80))).toHaveLength(SHORT_TITLE_MAX)
  })
})

describe('panel projection: title', () => {
  it('carries a short title derived from the request', () => {
    const store = new TaskStore()
    store.createTask({ text: '帮我新建个 strome24.txt 文件，在文件里写 hello world', ref: 'r1' }, 'general')
    expect(snapshotOf(store).tasks[0]!.title).toBe('帮我新建个 strome24.txt 文件，在文件里写 hello world')
  })

  it('falls back to the task id when the request has no text', () => {
    const store = new TaskStore()
    const t = store.createTask({ text: '   ', ref: 'r2' }, 'general')
    expect(snapshotOf(store).tasks[0]!.title).toBe(t.id)
  })

  it('truncates a very long request instead of shipping it in every poll', () => {
    const store = new TaskStore()
    store.createTask({ text: 'x'.repeat(500), ref: 'r3' }, 'general')
    expect(snapshotOf(store).tasks[0]!.title).toHaveLength(SHORT_TITLE_MAX)
  })
})

describe('panel projection: attentionQuestion', () => {
  it('carries the structured question', () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r4' }, 'general')
    store.transition(t.id, 'running', 'router')
    store.setReport(t.id, {
      kind: 'waiting',
      summary: 'need a decision',
      attention: { question: '用哪个配色？' },
      producedAt: 1,
    })
    expect(snapshotOf(store).tasks[0]!.attentionQuestion).toBe('用哪个配色？')
  })

  it('omits an empty question rather than rendering a banner about nothing', () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r5' }, 'general')
    store.transition(t.id, 'running', 'router')
    store.setReport(t.id, {
      kind: 'waiting',
      summary: 'need a decision',
      attention: { question: '   ' },
      producedAt: 1,
    })
    expect(snapshotOf(store).tasks[0]!.attentionQuestion).toBeUndefined()
  })
})

describe('needsHuman fails closed on stopped', () => {
  // Stopping a Task does not clear `latestReport`, so the old check kept counting
  // a stopped Task as needing a human — it then appeared under BOTH "needs you"
  // and "finished" in the panel's filters.
  it('a stopped task is never "needs human", even with a leftover question', () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r6' }, 'general')
    store.transition(t.id, 'running', 'router')
    store.setReport(t.id, {
      kind: 'waiting',
      summary: 'need a decision',
      attention: { question: '用哪个配色？' },
      producedAt: 1,
    })
    expect(snapshotOf(store).tasks[0]!.needsHuman, 'waiting does need a human').toBe(true)

    store.transition(t.id, 'stopped', 'human')
    const after = snapshotOf(store).tasks[0]!
    expect(after.state).toBe('stopped')
    expect(after.needsHuman, 'a stopped task needs nobody').toBe(false)
    // The question stays on the record; it just stops demanding attention.
    expect(after.attentionQuestion).toBe('用哪个配色？')
  })

  it('the header count follows the same rule', () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r7' }, 'general')
    store.transition(t.id, 'running', 'router')
    store.setReport(t.id, { kind: 'waiting', summary: 'q', attention: { question: 'q' }, producedAt: 1 })
    expect(snapshotOf(store).needsHuman).toBe(1)
    store.transition(t.id, 'stopped', 'human')
    expect(snapshotOf(store).needsHuman).toBe(0)
  })

  it('treats ready + align.actionNeeded.required=true as needsHuman (and stopped still overrides)', () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r-action' }, 'general')
    store.transition(t.id, 'running', 'router')
    store.setReport(t.id, {
      kind: 'ready',
      summary: 'done',
      headline: '已完成验证，等待你确认是否合并',
      align: {
        goal: '修复并发审批覆盖问题',
        status: '已修复并补齐单测',
        approach: ['改为按 approvalId 索引', '前端按 id 精确回答'],
        verification: 'vitest 499/499 通过',
        actionNeeded: { required: true, text: '请确认是否合并 PR #42' },
      },
      trimmedFields: ['align.status'],
      producedAt: 1,
    })
    const row = snapshotOf(store).tasks[0]!
    expect(row.state).toBe('ready')
    expect(row.needsHuman).toBe(true)
    expect(row.headline).toBe('已完成验证，等待你确认是否合并')
    expect(row.align).toEqual({
      goal: '修复并发审批覆盖问题',
      status: '已修复并补齐单测',
      approach: ['改为按 approvalId 索引', '前端按 id 精确回答'],
      verification: 'vitest 499/499 通过',
      actionNeeded: { required: true, text: '请确认是否合并 PR #42' },
    })
    expect(row.actionNeeded).toEqual({ required: true, text: '请确认是否合并 PR #42' })
    expect(row.trimmedFields).toEqual(['align.status'])

    store.transition(t.id, 'stopped', 'human')
    expect(snapshotOf(store).tasks[0]!.needsHuman).toBe(false)
  })

  it('projects task.review onto PanelTask when present', () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'review me', ref: 'r-rev' }, 'code')
    store.transition(t.id, 'running', 'router')
    store.setReport(t.id, { kind: 'ready', summary: 'done', producedAt: 1 })
    store.setReview(t.id, {
      runId: 'rev-1',
      state: 'issues',
      reviewSessionId: 'rev-s1',
      report: {
        runId: 'rev-1',
        verdict: 'issues',
        summary: 'Found a missing check',
        findings: [{ severity: 'major', file: 'a.ts', line: 10, summary: 'Check missing' }],
        model: { provider: 'anthropic', model: 'claude-sonnet' },
        heterogeneous: true,
        producedAt: 2,
      },
    })
    const row = snapshotOf(store).tasks[0]!
    expect(row.review?.state).toBe('issues')
    expect(row.review?.report?.heterogeneous).toBe(true)
    expect(row.review?.report?.findings).toHaveLength(1)
  })
})