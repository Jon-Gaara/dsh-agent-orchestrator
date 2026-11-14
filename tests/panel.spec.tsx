// @vitest-environment jsdom
// Task 11: Client panel tests. No running DSH is required: the Panel is a pure
// function of its props, and the api layer is replaced by vi.fn() actions.
import { describe, it, expect, vi } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { deriveNeedsHuman, formatElapsed, setReact, Panel } from '../src/client/panel.tsx'
import type { PanelSnapshot, PanelTask } from '../src/types.ts'

setReact(React as unknown as Parameters<typeof setReact>[0])

const task = (over: Partial<PanelTask> & Pick<PanelTask, 'id' | 'state'>): PanelTask => ({
  type: 'code',
  elapsedMs: 0,
  needsHuman: false,
  stoppedByHuman: false,
  ...over,
})

const baseSnapshot = (tasks: PanelTask[]): PanelSnapshot => ({
  running: 0,
  maxWorkers: 2,
  queued: 0,
  needsHuman: tasks.filter((t) => t.needsHuman).length,
  tasks,
})

describe('panel helpers', () => {
  it('flags waiting / attention / blocked / failed as needing a human', () => {
    expect(deriveNeedsHuman({ state: 'waiting', summary: '' } as never)).toBe(true)
    expect(deriveNeedsHuman({ state: 'ready', attention: { question: 'q' } } as never)).toBe(true)
    expect(deriveNeedsHuman({ state: 'blocked', summary: '' } as never)).toBe(true)
    expect(deriveNeedsHuman({ state: 'failed', summary: '' } as never)).toBe(true)
    expect(deriveNeedsHuman({ state: 'running', summary: '' } as never)).toBe(false)
  })

  it('respects a precomputed needsHuman when present', () => {
    expect(deriveNeedsHuman({ state: 'running', needsHuman: true } as never)).toBe(true)
    expect(deriveNeedsHuman({ state: 'failed', needsHuman: false } as never)).toBe(false)
  })

  it('formats elapsed time', () => {
    expect(formatElapsed(65000)).toBe('1m')
    expect(formatElapsed(5000)).toBe('5s')
    expect(formatElapsed(0)).toBe('0s')
    expect(formatElapsed(3661000)).toBe('1h')
    expect(formatElapsed(-3)).toBe('0s')
  })
})

describe('Panel render', () => {
  const mount = async (snapshot: PanelSnapshot) => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const actions = {
      openWorker: vi.fn(async () => undefined),
      selectTarget: vi.fn(async () => undefined),
      stopTask: vi.fn(async () => undefined),
      viewSource: vi.fn(async () => undefined),
    }
    await act(async () => {
      root.render(React.createElement(Panel, { snapshot, actions }))
    })
    return { container, root, actions }
  }

  const clickButton = (container: HTMLElement, label: string, within?: HTMLElement) => {
    const scope = within ?? container
    const button = Array.from(scope.querySelectorAll('button')).find(
      (b) => b.textContent?.includes(label),
    )
    expect(button, `button "${label}"`).toBeTruthy()
    button!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  }

  it('sorts needs-human tasks first and shows header counters', async () => {
    const waiting = task({ id: 't1', state: 'waiting', needsHuman: true, summary: 'needs a decision' })
    const running = task({ id: 't2', state: 'running', elapsedMs: 65000, summary: 'churning' })
    const { container, root } = await mount(baseSnapshot([running, waiting]))
    const text = container.textContent ?? ''
    expect(text.indexOf('t1')).toBeLessThan(text.indexOf('t2'))
    expect(text).toContain('2') // maxWorkers appears in the header
    await act(async () => root.unmount())
  })

  it('shows the truncation pointer for a truncated summary', async () => {
    const truncated = task({ id: 't3', state: 'ready', summary: 'head of a very long report', truncated: true })
    const { container, root } = await mount(baseSnapshot([truncated]))
    expect(container.textContent).toContain('已截断')
    await act(async () => root.unmount())
  })

  it('wires the row actions to the api functions', async () => {
    const row = task({ id: 't9', state: 'waiting', needsHuman: true, workerSessionId: 'w-1', summary: 's' })
    const { container, actions, root } = await mount(baseSnapshot([row]))
    clickButton(container, '打开 Worker 会话')
    clickButton(container, '设为追问目标')
    clickButton(container, '停止')
    clickButton(container, '查看原始请求')
    expect(actions.openWorker).toHaveBeenCalledWith('t9')
    expect(actions.selectTarget).toHaveBeenCalledWith('t9')
    expect(actions.stopTask).toHaveBeenCalledWith('t9')
    expect(actions.viewSource).toHaveBeenCalledWith('t9')
    await act(async () => root.unmount())
  })

  it('renders the honest empty state when there are no tasks', async () => {
    const { container, root } = await mount(baseSnapshot([]))
    expect(container.textContent).not.toBe('')
    await act(async () => root.unmount())
  })
})
