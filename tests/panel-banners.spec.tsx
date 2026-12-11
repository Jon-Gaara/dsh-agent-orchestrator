// @vitest-environment jsdom
/**
 * The two banners, and the two small guards that make them usable.
 *
 * Both were decided during the plan review: a decided approval must disable its
 * own buttons (the panel polls, so the banner outlives the click), and a `waiting`
 * banner must not restate the summary when the Worker wrote the same sentence into
 * both fields.
 */
import { describe, it, expect, vi } from 'vitest'
import React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Panel, sameText } from '../src/client/panel.tsx'
import { setReact } from '../src/client/panel.tsx'
import zh from '../locale/zh.json'

setReact(React as never)

const task = (over: Record<string, unknown>) => ({
  type: 'general', elapsedMs: 0, needsHuman: false, stoppedByHuman: false, ...over,
})

const mount = async (snapshot: Record<string, unknown>, props: Record<string, unknown> = {}) => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const actions = {
    openWorker: vi.fn(), selectTarget: vi.fn(), stopTask: vi.fn(),
    viewSource: vi.fn(), viewReport: vi.fn(), deleteTask: vi.fn(),
    pruneUnopenable: vi.fn(), markSessionBroken: vi.fn(), answerApproval: vi.fn(),
  }
  await act(async () => {
    root.render(React.createElement(Panel, {
      snapshot: { running: 0, maxWorkers: 2, queued: 0, needsHuman: 0, tasks: [], ...snapshot },
      actions,
      t: (key: string) => (zh as unknown as Record<string, string>)[key] ?? key,
      ...props,
    } as never))
  })
  return { container, root, actions }
}

describe('sameText', () => {
  it('matches ignoring surrounding whitespace', () => {
    expect(sameText('  用哪个配色？ ', '用哪个配色？')).toBe(true)
  })

  it('never matches when either side is empty', () => {
    expect(sameText('', '')).toBe(false)
    expect(sameText(undefined, 'x')).toBe(false)
    expect(sameText('x', undefined)).toBe(false)
  })

  it('does not match different text', () => {
    expect(sameText('用哪个配色？', '需要你确认字体')).toBe(false)
  })
})

describe('approval banner', () => {
  it('shows the tool and both decisions', async () => {
    const { container } = await mount({
      tasks: [task({ id: 't1', state: 'running', pendingApprovalTool: 'write' })],
    })
    expect(container.querySelector('.dsrw-approval-banner')).toBeTruthy()
    expect(container.textContent).toContain('write')
    expect(container.textContent).toContain('批准')
    expect(container.textContent).toContain('拒绝')
  })

  it('disables both buttons once a decision is in flight', async () => {
    // `decidingIds` is what the container sets the moment the person clicks; the
    // banner survives until the next poll, so without it a second press is easy.
    const { container } = await mount(
      { tasks: [task({ id: 't1', state: 'running', pendingApprovalTool: 'write' })] },
      { decidingIds: new Set(['t1']), onDeciding: vi.fn() },
    )
    const buttons = Array.from(container.querySelectorAll('.dsrw-approval-actions button'))
    expect(buttons).toHaveLength(2)
    for (const b of buttons) expect((b as HTMLButtonElement).disabled).toBe(true)
  })

  it('reports the click before the Host answers', async () => {
    const onDeciding = vi.fn()
    const { container, actions } = await mount(
      { tasks: [task({ id: 't1', state: 'running', pendingApprovalTool: 'write' })] },
      { onDeciding },
    )
    const approve = container.querySelector('.dsrw-btn-approve') as HTMLButtonElement
    await act(async () => { approve.click() })
    expect(onDeciding).toHaveBeenCalledWith('t1')
    expect(actions.answerApproval).toHaveBeenCalledWith('t1', 'allow')
  })
})

describe('attention banner', () => {
  it('shows the question in full', async () => {
    const { container } = await mount({
      tasks: [task({
        id: 't1', state: 'waiting', needsHuman: true,
        attentionQuestion: '用哪个配色？', summary: 'Worker 做完了布局',
      })],
    })
    expect(container.querySelector('.dsrw-attention-banner')).toBeTruthy()
    expect(container.querySelector('.dsrw-attention-question')?.textContent).toBe('用哪个配色？')
    // Different text: the summary is still useful context.
    expect(container.textContent).toContain('Worker 做完了布局')
  })

  it('omits the summary when it only repeats the question', async () => {
    const { container } = await mount({
      tasks: [task({
        id: 't1', state: 'waiting', needsHuman: true,
        attentionQuestion: '用哪个配色？', summary: '用哪个配色？',
      })],
    })
    expect(container.querySelector('.dsrw-attention-banner')).toBeTruthy()
    expect(container.querySelector('.dsrw-task-summary')).toBeNull()
  })
})
