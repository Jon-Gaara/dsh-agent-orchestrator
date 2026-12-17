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
    viewApprovalPreview: vi.fn(), startReview: vi.fn(),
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

describe('source drawer', () => {
  // The drawer used to appear the moment its text arrived and could never close:
  // `viewSource` only ever added. It is gated on an explicit open set now.
  const withSource = { id: 't1', state: 'ready', summary: 'done', truncated: false }

  it('stays hidden until it is opened', async () => {
    const { container } = await mount(
      { tasks: [task(withSource)] },
      { sources: { t1: '原始请求全文' } },
    )
    expect(container.querySelector('.dsrw-source-text')).toBeNull()
  })

  it('shows the text once it is in the open set', async () => {
    const { container } = await mount(
      { tasks: [task(withSource)] },
      { sources: { t1: '原始请求全文' }, openSources: new Set(['t1']) },
    )
    expect(container.querySelector('.dsrw-source-text')?.textContent).toBe('原始请求全文')
  })
})

describe('filter tabs', () => {
  const three = [
    task({ id: 'run', state: 'running' }),
    task({ id: 'wait', state: 'waiting', needsHuman: true }),
    task({ id: 'done', state: 'ready' }),
  ]

  it('shows every task under 全部', async () => {
    const { container } = await mount({ tasks: three }, { filter: 'all' })
    expect(container.querySelectorAll('.dsrw-task')).toHaveLength(3)
  })

  it('待处理 lists only what is waiting on a person', async () => {
    const { container } = await mount({ tasks: three }, { filter: 'needs' })
    const names = Array.from(container.querySelectorAll('.dsrw-task-name')).map((n) => n.textContent)
    expect(names).toEqual(['wait'])
  })

  it('进行中 lists what time will advance', async () => {
    const { container } = await mount({ tasks: three }, { filter: 'active' })
    expect(Array.from(container.querySelectorAll('.dsrw-task-name')).map((n) => n.textContent)).toEqual(['run'])
  })

  it('已结束 lists what nobody needs to touch', async () => {
    const { container } = await mount({ tasks: three }, { filter: 'done' })
    expect(Array.from(container.querySelectorAll('.dsrw-task-name')).map((n) => n.textContent)).toEqual(['done'])
  })

  it('a stopped task counts as finished even with a leftover question', async () => {
    const { container } = await mount(
      { tasks: [task({ id: 's', state: 'stopped', attentionQuestion: '旧问题', summary: 'x' })] },
      { filter: 'done' },
    )
    expect(container.querySelectorAll('.dsrw-task')).toHaveLength(1)
  })

  it('says the filter is what excluded everything', async () => {
    const { container } = await mount(
      { tasks: [task({ id: 'run', state: 'running' })] },
      { filter: 'needs' },
    )
    expect(container.textContent).toContain('当前筛选下暂无任务')
  })
})

describe('clearing a target', () => {
  // It could be armed but never disarmed — the same defect the session marking
  // had: a state you can enter and not leave eventually costs someone data.
  it('clicking an armed row asks the Host to toggle it off', async () => {
    const { container, actions } = await mount(
      { tasks: [task({ id: 't1', state: 'ready' })], selectedTargets: { '': 't1' } },
    )
    const button = Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent?.includes('取消追问目标'))
    expect(button, 'the armed row offers a way out').toBeTruthy()
    await act(async () => { (button as HTMLButtonElement).click() })
    // The id, always: the HOST toggles, because it is the side that knows which
    // Router holds this Task. Sending `undefined` from here cleared whichever
    // Router registered last.
    expect(actions.selectTarget).toHaveBeenCalledWith('t1')
  })
})

describe('regressions found by the closing review', () => {
  it('a pending approval counts as needing a human', async () => {
    // A Worker blocked on a tool approval is still `running`, so without this it
    // sat under "in progress" while the panel showed its banner.
    const { container } = await mount({
      tasks: [task({ id: 't1', state: 'running', pendingApprovalTool: 'write' })],
    }, { filter: 'needs' })
    expect(container.querySelectorAll('.dsrw-task')).toHaveLength(1)
  })

  it('the tabs never overlap, even with an approval in flight', async () => {
    // Counting each tab separately and then checking the sum catches the class of
    // bug that made the three numbers add to more than the total.
    const rows = [
      task({ id: 'a', state: 'running', pendingApprovalTool: 'write' }),
      task({ id: 'b', state: 'running' }),
      task({ id: 'c', state: 'ready' }),
    ]
    const counts: number[] = []
    for (const f of ['needs', 'active', 'done'] as const) {
      const { container } = await mount({ tasks: rows }, { filter: f })
      counts.push(container.querySelectorAll('.dsrw-task').length)
    }
    expect(counts.reduce((a, b) => a + b, 0), 'tabs partition the list').toBe(3)
    expect(counts).toEqual([1, 1, 1])
  })

  it('renders the slot strip', async () => {
    const { container } = await mount({ tasks: [], running: 2, maxWorkers: 3 })
    expect(container.querySelectorAll('.dsrw-slot-bar')).toHaveLength(3)
    expect(container.querySelectorAll('.dsrw-slot-bar-on')).toHaveLength(2)
  })

  it('draws no strip when the Host has not reported capacity', async () => {
    const { container } = await mount({ tasks: [], running: 0, maxWorkers: 0 })
    expect(container.querySelector('.dsrw-slot-bars')).toBeNull()
    expect(container.querySelector('.dsrw-slot-track')).toBeNull()
    expect(container.textContent).not.toContain('NaN')
  })

  it('the report drawer can be closed, like the source one', async () => {
    const { container } = await mount(
      { tasks: [task({ id: 't1', state: 'ready' })] },
      { reports: { t1: '完整报告正文' } },
    )
    // Not in the open set: hidden even though its text is cached.
    expect(container.querySelector('.dsrw-source-text')).toBeNull()

    const { container: open } = await mount(
      { tasks: [task({ id: 't1', state: 'ready' })] },
      { reports: { t1: '完整报告正文' }, openReports: new Set(['t1']) },
    )
    expect(open.querySelector('.dsrw-source-text')?.textContent).toBe('完整报告正文')
    expect(open.querySelector('.dsrw-drawer-close'), 'and has a way out').toBeTruthy()
  })

  it('never repeats "already selected" twice on one card', async () => {
    const { container } = await mount({
      tasks: [task({ id: 't1', state: 'ready' })],
      selectedTargets: { '': 't1' },
    })
    expect(container.querySelector('.dsrw-selected-note')).toBeNull()
    expect(container.querySelectorAll('.dsrw-badge-target')).toHaveLength(1)
  })

  it('the open button names the session when it IS openable', async () => {
    const { container } = await mount({
      tasks: [task({ id: 't1', state: 'ready', workerSessionId: 'ses_42', workerSessionOpenable: true })],
    })
    const open = Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent?.includes('打开 Worker 会话'))
    // It used to say "the session has ended, cannot open" on a live button.
    expect(open?.getAttribute('title')).toContain('ses_42')
  })

  it('the cleanup count does not follow the filter', async () => {
    const dead = task({ id: 'dead', state: 'stopped', workerSessionId: 's1', workerSessionOpenable: false })
    const run = task({ id: 'run', state: 'running', workerSessionId: 's2', workerSessionOpenable: true })
    // Under "active" the dead row is hidden, but the cleanup button still counts it.
    const { container } = await mount({ tasks: [dead, run] }, { filter: 'active' })
    expect(container.textContent).toContain('清理无效任务 (1)')
  })
})

describe('visual symmetry', () => {
  it('shows the worker session id once, on the control that uses it', async () => {
    const { container } = await mount({
      tasks: [task({ id: 't1', state: 'ready', workerSessionId: 'ses_abcdef', workerSessionOpenable: true })],
    })
    // It used to appear twice: once as a card line, once in the tooltip.
    const occurrences = (container.textContent ?? '').split('ses_abcdef').length - 1
    expect(occurrences, 'the id is on the tooltip only').toBe(0)
    const open = Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent?.includes('打开 Worker 会话'))
    expect(open?.getAttribute('title')).toContain('ses_abcdef')
  })

  it('puts every button icon before its label', async () => {
    const { container } = await mount({ tasks: [task({ id: 't1', state: 'running' })] })
    for (const b of Array.from(container.querySelectorAll('.dsrw-task-actions button'))) {
      const first = b.firstElementChild
      // Either an svg, or a text-only control with no icon at all.
      expect(first?.tagName.toLowerCase()).toBe('svg')
    }
  })

  it('both drawers offer the same header and a way out', async () => {
    const { container } = await mount(
      { tasks: [task({ id: 't1', state: 'ready' })] },
      { sources: { t1: '原文' }, openSources: new Set(['t1']),
        reports: { t1: '报告' }, openReports: new Set(['t1']) },
    )
    expect(container.querySelectorAll('.dsrw-source-head')).toHaveLength(2)
    expect(container.querySelectorAll('.dsrw-drawer-close')).toHaveLength(2)
  })
})

describe('v1.3 concurrent approvals, preview, and align display', () => {
  it('renders multiple concurrent approvals with summary, reason, preview drawer + disclaimer, and exact approvalId', async () => {
    const { container, actions } = await mount(
      {
        tasks: [task({
          id: 't1',
          state: 'running',
          needsHuman: true,
          pendingApprovalTool: 'bash',
          pendingApprovals: [
            { id: 'apr-1', toolName: 'bash', summary: 'npm test', reason: 'Run tests', hasPreview: true },
            { id: 'apr-2', toolName: 'write', summary: 'out.txt', hasPreview: false },
          ],
        })],
      },
      {
        openApprovalPreviews: new Set(['t1:apr-1']),
        approvalPreviews: {
          't1:apr-1': { id: 'apr-1', toolName: 'bash', preview: '{\n  "command": "npm test"\n}' },
        },
        decidingIds: new Set(['t1:apr-2']),
      },
    )
    const banners = container.querySelectorAll('.dsrw-approval-banner')
    expect(banners).toHaveLength(2)
    expect(banners[0].textContent).toContain('npm test')
    expect(banners[0].textContent).toContain('原因: Run tests')
    expect(banners[0].textContent).toContain('"command": "npm test"')
    expect(banners[0].textContent).toContain('已尽力脱敏常见凭据，不保证覆盖全部敏感内容')
    expect((banners[0].querySelector('.dsrw-btn-approve') as HTMLButtonElement).disabled).toBe(false)
    expect((banners[1].querySelector('.dsrw-btn-approve') as HTMLButtonElement).disabled).toBe(true)

    await act(async () => {
      ;(banners[0].querySelector('.dsrw-btn-preview') as HTMLButtonElement).click()
      ;(banners[0].querySelector('.dsrw-btn-approve') as HTMLButtonElement).click()
    })
    expect(actions.viewApprovalPreview).toHaveBeenCalledWith('t1', 'apr-1')
    expect(actions.answerApproval).toHaveBeenCalledWith('t1', 'allow', 'apr-1')
  })

  it('renders headline, all 5 align items, and trimmedFields notice directing to Worker session', async () => {
    const { container } = await mount({
      tasks: [task({
        id: 't2',
        state: 'ready',
        needsHuman: true,
        headline: '修复完成，待确认发布',
        summary: '详细修复说明',
        align: {
          goal: '完成 v1.3 审批与对齐能力',
          status: '主路径已实现',
          approach: ['单次叶子脱敏', '按需预览缓存'],
          verification: '全量测试与构建通过',
          actionNeeded: { required: true, text: '请拍板是否发布 v1.3' },
        },
        actionNeeded: { required: true, text: '请拍板是否发布 v1.3' },
        trimmedFields: ['align.status'],
      })],
    }, { filter: 'needs' })
    expect(container.querySelector('.dsrw-task-headline')?.textContent).toBe('修复完成，待确认发布')
    const alignText = container.querySelector('.dsrw-align')?.textContent ?? ''
    expect(alignText).toContain('目标: 完成 v1.3 审批与对齐能力')
    expect(alignText).toContain('现状: 主路径已实现')
    expect(alignText).toContain('做法:')
    expect(alignText).toContain('单次叶子脱敏')
    expect(alignText).toContain('按需预览缓存')
    expect(alignText).toContain('验证: 全量测试与构建通过')
    expect(container.querySelector('.dsrw-action-needed-banner')?.textContent).toContain('请拍板是否发布 v1.3')
    expect(container.querySelector('.dsrw-trimmed-note')?.textContent).toContain('部分字段已截断，完整内容请查看 Worker 会话')
  })

  it('offers startReview on ready tasks and renders review findings and heterogeneous badge (v1.4)', async () => {
    const { container, actions } = await mount({
      tasks: [task({
        id: 't-rev',
        state: 'ready',
        review: {
          runId: 'rev-1',
          state: 'issues',
          report: {
            runId: 'rev-1',
            verdict: 'issues',
            summary: '发现一处边界遗漏',
            findings: [{ severity: 'major', file: 'src/index.ts', line: 12, summary: '缺少空值保护', evidence: 'line 12 deref' }],
            model: { provider: 'anthropic', model: 'claude-sonnet' },
            heterogeneous: true,
            producedAt: 1,
          },
        },
      })],
    })
    const rev = container.querySelector('.dsrw-review')
    expect(rev).toBeTruthy()
    expect(rev?.textContent).toContain('独立终审')
    expect(rev?.textContent).toContain('发现问题')
    expect(rev?.textContent).toContain('anthropic/claude-sonnet')
    expect(rev?.textContent).toContain('异构模型')
    expect(rev?.textContent).toContain('发现一处边界遗漏')
    expect(rev?.textContent).toContain('src/index.ts:12')
    expect(rev?.textContent).toContain('缺少空值保护')

    const startBtn = Array.from(container.querySelectorAll('.dsrw-actions-left button'))
      .find((b) => b.textContent?.includes('独立终审')) as HTMLButtonElement | undefined
    expect(startBtn).toBeTruthy()
    await act(async () => { startBtn!.click() })
    expect(actions.startReview).toHaveBeenCalledWith('t-rev')

    // Running review hides the startReview button.
    const running = await mount({
      tasks: [task({ id: 't-rev-2', state: 'ready', review: { runId: 'rev-2', state: 'running' } })],
    })
    const startBtnWhileRunning = Array.from(running.container.querySelectorAll('.dsrw-actions-left button'))
      .find((b) => b.textContent?.includes('独立终审'))
    expect(startBtnWhileRunning).toBeUndefined()
  })
})
