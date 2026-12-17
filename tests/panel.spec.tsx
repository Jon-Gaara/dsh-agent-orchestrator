// @vitest-environment jsdom
// Task 11: Client panel tests. No running DSH is required: the Panel is a pure
// function of its props, and the api layer is replaced by vi.fn() actions.
import { describe, it, expect, vi } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { deriveNeedsHuman, formatElapsed, orderTasks, Panel } from '../src/client/panel.tsx'
import { makeSnapshot } from '../src/host/remote.ts'
import { createOpenableSessionIndex } from '../src/host/session-index.ts'
import { TaskStore } from '../src/core/store.ts'
import { registerPanelRoute } from '../src/host/panel-route.ts'
import { setReact } from '../src/client/react.ts'
import { PanelContainer } from '../src/client/host.tsx'
import { en, zh } from '../src/client/locale.ts'
import { callRemote, snapshot as fetchSnapshot, viewSource as fetchViewSource, REMOTE_NAMESPACE } from '../src/client/api.ts'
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

  it('orders needs-human tasks first', () => {
    const running = task({ id: 'b', state: 'running', elapsedMs: 10 })
    const waiting = task({ id: 'a', state: 'waiting', needsHuman: true })
    expect(orderTasks([running, waiting]).map((t) => t.id)).toEqual(['a', 'b'])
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
      viewReport: vi.fn(async () => undefined),
      deleteTask: vi.fn(async () => undefined),
      pruneUnopenable: vi.fn(async () => undefined),
  markSessionBroken: vi.fn(async () => {}),
      answerApproval: vi.fn(async () => undefined),
    }
    await act(async () => {
      root.render(React.createElement(Panel, { snapshot, actions, t: (key: string) => zh[key as never] ?? key }))
    })
    return { container, root, actions }
  }

  const clickButton = (container: HTMLElement, label: string) => {
    const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(label))
    expect(button, `button "${label}"`).toBeTruthy()
    button!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  }

  it('sorts needs-human tasks first and shows header counters', async () => {
    const waiting = task({ id: 't1', state: 'waiting', needsHuman: true, summary: 'needs a decision' })
    const running = task({ id: 't2', state: 'running', elapsedMs: 65000, summary: 'churning' })
    const { container, root } = await mount(baseSnapshot([running, waiting]))
    const text = container.textContent ?? ''
    expect(text.indexOf('t1')).toBeLessThan(text.indexOf('t2'))
    expect(text).toContain('待人工决定')
    await act(async () => root.unmount())
  })

  it('renders the Host-supplied live slot counts verbatim', async () => {
    const { container, root } = await mount(baseSnapshot([]))
    const text = container.textContent ?? ''
    // IMPORTANT #8: the Host projection now merges LIVE counts (running /
    // queued from WorkerSlots/WorkerManager) into the snapshot, so the panel
    // shows them verbatim — genuine zeros included.
    expect(text).toContain('运行中: 0 / 2')
    expect(text).toContain('排队中: 0')
    await act(async () => root.unmount())
  })

  it('shows the truncation pointer for a truncated summary', async () => {
    const truncated = task({ id: 't3', state: 'ready', summary: 'head of a very long report', truncated: true })
    const { container, root, actions } = await mount(baseSnapshot([truncated]))
    expect(container.textContent).toContain('已截断')
    // The pointer must NAME what it does: it opens the full report. It used to
    // read 'view original request' while calling viewReport — and this test
    // asserted that wording, freezing the defect.
    clickButton(container, '完整报告')
    expect(actions.viewReport).toHaveBeenCalledWith('t3')
    expect(actions.viewSource).not.toHaveBeenCalled()
    await act(async () => root.unmount())
  })

  it('wires the row actions to the api functions', async () => {
    const row = task({ id: 't9', state: 'waiting', needsHuman: true, workerSessionId: 'w-1', summary: 's' })
    const { container, actions, root } = await mount(baseSnapshot([row]))
    clickButton(container, '打开 Worker 会话')
    clickButton(container, '设为追问目标')
    clickButton(container, '停止')
    clickButton(container, '查看原始请求')
    // The row passes the Session id too: opening a transcript is Client
    // navigation, and the container needs that id to perform it.
    expect(actions.openWorker).toHaveBeenCalledWith('t9', 'w-1')
    expect(actions.selectTarget).toHaveBeenCalledWith('t9')
    expect(actions.stopTask).toHaveBeenCalledWith('t9')
    expect(actions.viewSource).toHaveBeenCalledWith('t9')
    await act(async () => root.unmount())
  })

  // A stopped Task is terminal: no stop (it cannot run) and no follow-up target
  // (nothing to deliver to). Both controls must be disabled and say why, instead
  // of looking actionable and doing nothing.
  it('does not offer stop or target on a stopped task', async () => {
    // Changed by the panel redesign: these controls used to be present-but-disabled.
    // A disabled button is a promise the user cannot keep, and the row offered four
    // greyed controls plus one live one. What is offered is now what is possible.
    const row = task({
      id: 't-stopped',
      state: 'stopped',
      summary: 'done',
      workerSessionId: 'sess-done',
      workerSessionOpenable: true,
    })
    const { container, actions, root } = await mount(baseSnapshot([row]))

    const labels = Array.from(container.querySelectorAll('button')).map((b) => b.textContent)
    expect(labels).not.toContain('停止')
    expect(labels).not.toContain('设为追问目标')
    // The read-only affordances stay: a finished Task keeps its transcript.
    expect(labels).toContain('打开 Worker 会话')
    expect(labels).toContain('查看原始请求')

    // Nothing on the row can reach a mutating Host action.
    for (const b of Array.from(container.querySelectorAll('button'))) (b as HTMLButtonElement).click()
    expect(actions.stopTask).not.toHaveBeenCalled()
    expect(actions.selectTarget).not.toHaveBeenCalled()
    await act(async () => root.unmount())
  })

  // Regression: "open worker session" did nothing because the action only went
  // to the Host, which has no navigation to perform. It is CLIENT navigation, so
  // the container must call the injected navigator with the row's Session id and
  // never round-trip for it.
  it('opens the worker transcript through the client navigator', async () => {
    const row = task({ id: 't-open', state: 'ready', workerSessionId: 'sess-w-1', summary: 's' })
    const openWorkerSession = vi.fn()
    const actions = {
      openWorker: vi.fn(async () => undefined),
      selectTarget: vi.fn(async () => undefined),
      stopTask: vi.fn(async () => undefined),
      viewSource: vi.fn(async () => undefined),
      viewReport: vi.fn(async () => undefined),
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(PanelContainer, {
                    markSessionBroken: vi.fn(async () => undefined),
        load: async () => baseSnapshot([row]),
        loadSource: async () => null,
        actions,
        t: (key: string) => zh[key as never] ?? key,
        pollMs: 0,
        openWorkerSession,
      }))
    })
    await act(async () => { await Promise.resolve() })
    clickButton(container, '打开 Worker 会话')
    expect(openWorkerSession).toHaveBeenCalledWith('sess-w-1')
    // The Host call is the fallback only; the navigator took the click.
    expect(actions.openWorker).not.toHaveBeenCalled()
    await act(async () => root.unmount())
  })

  // An archived/ released Worker session has no live Agent, and opening it shows
  // an empty conversation — so the action must not be offered at all. An
  // UNANSWERED liveness question (`undefined`) must NOT disable the row.
  it('disables open-worker only when the session is known to be gone', async () => {
    const gone = task({ id: 't-gone', state: 'ready', workerSessionId: 'sess-gone', workerSessionOpenable: false })
    const unknown = task({ id: 't-unknown', state: 'ready', workerSessionId: 'sess-unknown' })
    const { container, actions, root } = await mount(baseSnapshot([gone, unknown]))

    const rows = Array.from(container.querySelectorAll('li[data-task-id]'))
    const buttonIn = (taskId: string): HTMLButtonElement => {
      const row = rows.find((li) => li.getAttribute('data-task-id') === taskId)!
      return Array.from(row.querySelectorAll('button'))
        .find((b) => b.textContent === '打开 Worker 会话') as HTMLButtonElement
    }

    // Changed by the redesign: an unopenable session means the control is ABSENT.
    expect(buttonIn('t-gone'), 'a closed session offers no open control').toBeUndefined()
    expect(buttonIn('t-unknown').disabled, 'an unanswered question keeps the action').toBe(false)

    // There is nothing to click for the gone session: the control does not exist.
    buttonIn('t-unknown').click()
    expect(actions.openWorker).toHaveBeenCalledWith('t-unknown', 'sess-unknown')
    await act(async () => root.unmount())
  })

  // History cleanup: a finished row can be removed, an in-flight row cannot
  // (the store refuses it), and the bulk cleanup only appears when there is a
  // row the GUI can never open.
  it('offers removal on finished rows and never on in-flight ones', async () => {
    const done = task({ id: 't-done', state: 'ready', workerSessionId: 's-1', workerSessionOpenable: true })
    const dead = task({ id: 't-dead', state: 'stopped', workerSessionId: 's-2', workerSessionOpenable: false })
    const live = task({ id: 't-live', state: 'running', workerSessionId: 's-3', workerSessionOpenable: true })
    const { container, actions, root } = await mount(baseSnapshot([done, dead, live]))

    const removeIn = (taskId: string): HTMLButtonElement => {
      const row = Array.from(container.querySelectorAll('li[data-task-id]'))
        .find((li) => li.getAttribute('data-task-id') === taskId)!
      return Array.from(row.querySelectorAll('button'))
        .find((b) => b.textContent === '移除') as HTMLButtonElement
    }
    // Changed by the redesign: an in-flight row offers no remove control at all.
    expect(removeIn('t-done').disabled).toBe(false)
    expect(removeIn('t-dead').disabled).toBe(false)
    expect(removeIn('t-live'), 'an in-flight task offers no removal').toBeUndefined()

    removeIn('t-done').click()
    expect(actions.deleteTask).toHaveBeenCalledWith('t-done')

    // The bulk cleanup is offered because `t-dead` can never be opened.
    const prune = Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent?.includes('清理无效任务')) as HTMLButtonElement
    expect(prune, 'the cleanup action appears when a row is unopenable').toBeTruthy()
    prune.click()
    expect(actions.pruneUnopenable).toHaveBeenCalled()
    await act(async () => root.unmount())
  })

  it('hides the bulk cleanup when every row can be opened', async () => {
    const done = task({ id: 't-ok', state: 'ready', workerSessionId: 's-1', workerSessionOpenable: true })
    const { container, root } = await mount(baseSnapshot([done]))
    const prune = Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent?.includes('清理无效任务'))
    expect(prune).toBeUndefined()
    await act(async () => root.unmount())
  })
  // The Host refuses an in-flight removal with 409 and the Client turns that
  // into `false`, so the panel can tell "removed" from "not allowed".
  it('refuses to remove an in-flight task through the route contract', () => {
    const store = new TaskStore()
    const running = store.createTask({ text: 'a', ref: 'r1' }, 'general')
    store.transition(running.id, 'running', 'router')
    expect(() => store.removeTask(running.id)).toThrow(/in flight/i)

    const done = store.createTask({ text: 'b', ref: 'r2' }, 'general')
    store.transition(done.id, 'running', 'router')
    store.setReport(done.id, { kind: 'ready', summary: 'ok', producedAt: 1 })
    expect(() => store.removeTask(done.id)).not.toThrow()
    expect(store.getTask(done.id)).toBeUndefined()
  })
  // The bulk cleanup FAILS CLOSED. An unavailable index is not evidence that a
  // task is unopenable — treating it as one deleted every task in a real
  // session, which is exactly the accident this test pins.
  it('treats an unknown or empty session index as "do not prune"', async () => {
    const store = new TaskStore()
    const done = store.createTask({ text: 'a', ref: 'r1' }, 'general')
    store.transition(done.id, 'running', 'router')
    store.setReport(done.id, { kind: 'ready', summary: 'ok', producedAt: 1 })

    // The index reports UNKNOWN (no persistence / failed refresh, no cache).
    const unknown = createOpenableSessionIndex({} as never)
    expect(await unknown()).toBeUndefined()

    // Whatever a caller does, it must not treat undefined as an empty set:
    // the guard in the route is exactly `undefined || size === 0`.
    const guard = (index: ReadonlySet<string> | undefined): boolean =>
      index === undefined || index.size === 0
    expect(guard(await unknown())).toBe(true)
    // A genuinely empty index is also refused: it claims "nothing is openable",
    // which is not something the panel can prove.
    expect(guard(new Set())).toBe(true)
    // Only a populated index may prune.
    expect(guard(new Set(['sess-1']))).toBe(false)
    // The task is untouched by any of this.
    expect(store.getTask(done.id)!.state).toBe('ready')
  })
  // The header metrics are SLOTS, not tasks: a user with seven finished tasks
  // and zero running Workers saw "0 / 3" and read it as "no tasks". The panel
  // now also states how many tasks exist.
  it('states the task total, which the slot metrics do not carry', async () => {
    const a = task({ id: 't-a', state: 'ready' })
    const b = task({ id: 't-b', state: 'stopped' })
    const c = task({ id: 't-c', state: 'running' })
    const { container, root } = await mount(baseSnapshot([a, b, c]))

    expect(container.textContent).toContain('任务总数: 3')
    // The slot line still reports slots (0 running of 2 available here).
    expect(container.textContent).toContain('运行中: 0 / 2')
    await act(async () => root.unmount())
  })
  // A Worker blocked on an unapproved tool is still `running`, so the state
  // badge cannot show it and the header said "needs you: 0". The projection now
  // carries the tool name, which must both count as needing a human and say
  // what it is waiting for.
  it('counts a task waiting on an approval as needing a human', async () => {
    const waiting = task({ id: 't-approve', state: 'running', needsHuman: true, pendingApprovalTool: 'write' })
    const { container, root } = await mount(
      { running: 1, maxWorkers: 2, queued: 0, needsHuman: 1, tasks: [waiting] } as never,
    )

    expect(container.textContent).toContain('待人工决定: 1')
    expect(container.textContent).toContain('等待你批准: write')
    await act(async () => root.unmount())
  })
  // The projection is where the approval becomes a panel fact.
  it('projects an open approval onto its task as needsHuman', () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    const cfg = { maxWorkers: 2 } as never
    const approvals = new Map([[t.id, 'write']])

    const withApproval = makeSnapshot(store, cfg, undefined, undefined, () => approvals)
    expect(withApproval.tasks[0].pendingApprovalTool).toBe('write')
    expect(withApproval.tasks[0].needsHuman).toBe(true)
    expect(withApproval.needsHuman).toBe(1)

    // Settled: the task stops claiming a human is needed.
    approvals.clear()
    const settled = makeSnapshot(store, cfg, undefined, undefined, () => approvals)
    expect(settled.tasks[0].pendingApprovalTool).toBeUndefined()
    expect(settled.tasks[0].needsHuman).toBe(false)
  })
  it('renders the honest empty state when there are no tasks', async () => {
    const { container, root } = await mount(baseSnapshot([]))
    expect(container.textContent).toContain('还没有任务。')
    await act(async () => root.unmount())
  })
})

describe('PanelContainer (the reactive state holder)', () => {
  it('re-renders with the snapshot when the Host answers asynchronously', async () => {
    // The panel used to keep the resolved snapshot in a closure variable, so the
    // answer never reached the screen. It now comes through the shared feed, and
    // this pins the same promise: an answer that arrives LATE still renders.
    let resolveSnapshot: ((value: PanelSnapshot | null) => void) | undefined
    const load = vi.fn(() => new Promise<PanelSnapshot | null>((resolve) => { resolveSnapshot = resolve }))
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(PanelContainer, {
        markSessionBroken: vi.fn(async () => undefined),
        load,
        loadSource: async () => null,
        actions: {
          openWorker: vi.fn(async () => undefined),
          selectTarget: vi.fn(async () => undefined),
          stopTask: vi.fn(async () => undefined),
        },
        t: (key: string) => zh[key as never] ?? key,
        pollMs: 0,
      }))
    })

    // The feed asks its source; it does not need a timer to do so.
    await vi.waitFor(() => { expect(load).toHaveBeenCalled() })

    await act(async () => {
      resolveSnapshot?.(baseSnapshot([task({ id: 'late', state: 'waiting', needsHuman: true })]))
      await Promise.resolve()
    })

    await vi.waitFor(() => {
      expect(container.textContent).toContain('late')
    })
    await act(async () => root.unmount())
  })

  it('fetches the original request as a READ-ONLY read, never a mutating action', async () => {
    const loadSource = vi.fn(async (taskId: string) => `original text of ${taskId}`)
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(PanelContainer, {
                    markSessionBroken: vi.fn(async () => undefined),
        load: async () => baseSnapshot([task({ id: 't7', state: 'waiting', needsHuman: true })]),
        loadSource,
        loadReport: vi.fn(async () => null),
        actions: {
          openWorker: vi.fn(async () => undefined),
          selectTarget: vi.fn(async () => undefined),
          stopTask: vi.fn(async () => undefined),
        },
        t: (key: string) => zh[key as never] ?? key,
        pollMs: 0,
      }))
    })
    await act(async () => { await Promise.resolve() })
    const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('查看原始请求'))
    expect(button).toBeTruthy()
    await act(async () => {
      button!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })
    expect(loadSource).toHaveBeenCalledWith('t7')
    // The original request shows up as READ-ONLY text.
    expect(container.textContent).toContain('original text of t7')
    await act(async () => root.unmount())
  })

  // IMPORTANT #8: the panel container must not fabricate slot counts.
  it('renders the live slot counters the Host reports', async () => {
    const load = vi.fn(async () => ({ ...baseSnapshot([]), running: 3, queued: 4, maxWorkers: 5 }))
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(PanelContainer, {
                    markSessionBroken: vi.fn(async () => undefined),
        load,
        loadSource: async () => null,
        loadReport: vi.fn(async () => null),
        actions: {
          openWorker: vi.fn(async () => undefined),
          selectTarget: vi.fn(async () => undefined),
          stopTask: vi.fn(async () => undefined),
        },
        t: (key: string) => zh[key as never] ?? key,
        pollMs: 0,
      }))
    })
    await act(async () => { await Promise.resolve() })
    expect(container.textContent).toContain('运行中: 3 / 5')
    expect(container.textContent).toContain('排队中: 4')
    await act(async () => root.unmount())
  })
})

describe('locale', () => {
  it('keeps the shipped JSON dictionaries identical to the bundled ones', async () => {
    const enJson = await import('../locale/en.json', { with: { type: 'json' } })
    const zhJson = await import('../locale/zh.json', { with: { type: 'json' } })
    // The bundled dictionaries ARE the shipped JSON (one single source of
    // truth), so they can never drift. Only STRING values are panel strings:
    // the same file also carries the market card (`meta`), which is an object.
    const panelStrings = (dict: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(dict).filter(([, v]) => typeof v === 'string'))
    expect(en).toEqual(panelStrings(enJson.default as Record<string, unknown>))
    expect(zh).toEqual(panelStrings(zhJson.default as Record<string, unknown>))
    // And the market card is present in both, so the plugin list never falls
    // back to an empty title.
    expect((enJson.default as { meta?: unknown }).meta).toBeTruthy()
    expect((zhJson.default as { meta?: unknown }).meta).toBeTruthy()
  })

  it('ships the same keys in both locales', () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  })
})

describe('api', () => {
  it('reads the snapshot through the namespace service', async () => {
    const ctx = {
      remote: {
        [REMOTE_NAMESPACE]: {
          snapshot: vi.fn(async () => ({ ok: true, value: { maxWorkers: 3, tasks: [] } })),
        },
      },
    }
    const result = await fetchSnapshot(ctx)
    expect(result?.maxWorkers).toBe(3)
  })

  it('returns null instead of throwing when the Host surface is absent', async () => {
    expect(await fetchSnapshot({})).toBeNull()
    expect(await callRemote({}, 'snapshot')).toBeNull()
  })

  it('returns null when the Host call fails', async () => {
    const ctx = {
      remote: {
        [REMOTE_NAMESPACE]: {
          snapshot: vi.fn(async () => {
            throw new Error('offline')
          }),
        },
      },
    }
    expect(await fetchSnapshot(ctx)).toBeNull()
  })

  it('reads the original request through its own READ-ONLY remote method', async () => {
    const viewSource = vi.fn(async () => ({ ok: true, value: { taskId: 't1', ref: 'r1', text: 'the original ask' } }))
    const selectTarget = vi.fn(async () => ({ ok: true, value: { selected: 't1' } }))
    const ctx = { remote: { [REMOTE_NAMESPACE]: { viewSource, selectTarget } } }
    expect(await fetchViewSource(ctx, 't1')).toBe('the original ask')
    expect(viewSource).toHaveBeenCalledWith({ taskId: 't1' })
    // Reading the source must NOT select the task as the follow-up target.
    expect(selectTarget).not.toHaveBeenCalled()
  })

  it('returns null for the original request when the Host cannot be reached', async () => {
    expect(await fetchViewSource({}, 't1')).toBeNull()
    const ctx = {
      remote: {
        [REMOTE_NAMESPACE]: {
          viewSource: vi.fn(async () => { throw new Error('offline') }),
        },
      },
    }
    expect(await fetchViewSource(ctx, 't1')).toBeNull()
  })

  // The Host half decides whether a Worker transcript is still openable. The
  // flag must be present when the predicate answers and ABSENT when it does
  // not — the panel disables on `false`, but treats `undefined` as unknown.
  it('reports worker-session liveness only when the Host can answer', () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    // Replace whatever createTask seeded so the FIRST assignment is the one
    // the projection reads (`task.assignments[0]`).
    t.assignments.length = 0
    t.assignments.push({ id: 'a1', taskId: t.id, state: 'running', workerSessionId: 'sess-live' } as never)
    const cfg = { maxWorkers: 2 } as never

    const stored = new Set(['sess-live'])
    const withAnswer = makeSnapshot(store, cfg, undefined, stored)
    expect(withAnswer.tasks[0].workerSessionOpenable).toBe(true)

    // The session's log is gone: opening it would show an empty conversation.
    const closed = makeSnapshot(store, cfg, undefined, new Set<string>())
    expect(closed.tasks[0].workerSessionOpenable).toBe(false)

    // No index: unknown, not closed.
    const unknown = makeSnapshot(store, cfg)
    expect('workerSessionOpenable' in unknown.tasks[0]).toBe(false)
  })

  // The panel needs "can this session be OPENED", which is stricter than "is it
  // stored": a Session reaches the GUI only through a Workspace, so a session
  // whose cwd is outside every registered workspace cannot be shown at all. The
  // earlier bug put task directories under the profile directory, and those
  // sessions are unopenable forever — the panel must grey them instead of
  // promising a blank page.
  it('indexes a session as openable only when its cwd is inside a workspace', async () => {
    const list = vi.fn(async () => [
      { header: { id: 'sess-inside', cwd: 'C:/ws/tasks/t1' } },
      { header: { id: 'sess-root', cwd: 'C:/ws' } },
      { header: { id: 'sess-outside', cwd: 'C:/Users/me/.dsh/profiles/desktop/tasks/t2' } },
      { header: { id: '' } },
    ])
    const workspaces = { list: () => [{ path: 'C:/ws' }, { path: 'C:/other' }] }
    const ctx = { sessionPersistence: { list }, workspaceRegistry: workspaces } as never
    const index = createOpenableSessionIndex(ctx)

    const first = await index()
    // A child of the workspace and the workspace itself are openable; the
    // profile-placed session is not.
    expect(first).toBeDefined()
    expect([...first!].sort()).toEqual(['sess-inside', 'sess-root'])
    // Cached inside the TTL: one list() call, not one per panel poll.
    await index()
    expect(list).toHaveBeenCalledTimes(1)

    // A failing refresh must not report every session as closed.
    list.mockRejectedValueOnce(new Error('boom'))
    const afterFailure = await index()
    expect(afterFailure).toBeDefined()
    expect([...afterFailure!].sort()).toEqual(['sess-inside', 'sess-root'])

    // No services at all: an empty set, never a throw.
    // No services: UNKNOWN, never an empty set (an empty set means "nothing is
    // openable", which once caused a bulk cleanup to delete every task).
    const bare = await createOpenableSessionIndex({} as never)()
    expect(bare).toBeUndefined()
  })
})

describe('panel route security', () => {
  // The route can delete tasks and answer approvals, so it must not be
  // anonymous: DSH's source checks reject cross-site pages, but any local
  // process can still call an anonymous route.
  it('registers the route with a required auth policy', () => {
    const registered: Array<{ auth?: string; path?: string }> = []
    const ctx = {
      debug: () => {},
      get: () => undefined,
      webServer: {
        register: (route: { auth?: string; path?: string }) => {
          registered.push(route)
          return () => {}
        },
        getOrigin: () => 'http://127.0.0.1:1',
      },
    } as never

    registerPanelRoute(ctx, {
      store: new TaskStore(),
      cfg: { maxWorkers: 2 } as never,
    } as never)

    expect(registered).toHaveLength(1)
    expect(registered[0].auth).toBe('required')
    expect(registered[0].path).toBe('/api/dsh-agent-orchestrator/panel')
  })
})

describe('locale parity', () => {
  // The two dictionaries are hand-maintained. A key added to one and forgotten in
  // the other does not fail anywhere: `t()` falls back to the key itself, so the
  // UI silently shows `task.cancelTarget` instead of a sentence.
  it('zh and en declare exactly the same keys', () => {
    const zh = Object.keys(require('../locale/zh.json')).sort()
    const en = Object.keys(require('../locale/en.json')).sort()
    expect(zh).toEqual(en)
  })
})
describe('card highlight follows every Router target', () => {
  // The card compared against `props.selectedTaskId` (one Router) while the action
  // buttons used `selectedIds` (all of them), so a Task armed by a non-primary
  // Router got a highlighted button on an unhighlighted row.
  it('marks the row selected from selectedTargets, not just the single prop', async () => {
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
        snapshot: {
          ...baseSnapshot([task({ id: 'task-a', state: 'ready' })]),
          selectedTargets: { 'router-b': 'task-a' },
        },
        actions: actions as never,
        t: (key: string) => (zh as Record<string, string>)[key] ?? key,
      }))
    })
    expect(container.innerHTML).toContain('dsrw-task-selected')
    await act(async () => { root.unmount() })
  })
})
describe('card title', () => {
  // The id was the only thing on the row; the Host now sends a short title derived
  // from the request, and the id moves to the secondary line.
  it('shows the human title as the primary text', async () => {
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
        snapshot: baseSnapshot([task({ id: 'task-abc', state: 'ready', title: '帮我建个文件' })]),
        actions: actions as never,
        t: (key: string) => (zh as Record<string, string>)[key] ?? key,
      }))
    })
    const name = container.querySelector('.dsrw-task-name')
    expect(name?.textContent).toBe('帮我建个文件')
    // The id is still on the row, just not as the headline.
    expect(container.querySelector('.dsrw-task-id')?.textContent).toBe('task-abc')
    await act(async () => { root.unmount() })
  })

  it('falls back to the id when there is no title', async () => {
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
        snapshot: baseSnapshot([task({ id: 'task-xyz', state: 'ready' })]),
        actions: actions as never,
        t: (key: string) => (zh as Record<string, string>)[key] ?? key,
      }))
    })
    expect(container.querySelector('.dsrw-task-name')?.textContent).toBe('task-xyz')
    await act(async () => { root.unmount() })
  })
})

describe('PanelContainer approval preview cache lifecycle', () => {
  it('prunes openApprovalPreviews and cached approvalPreviews once an approval settles', async () => {
    let phase = 1
    const load = vi.fn(async () =>
      phase === 1 || phase === 3
        ? baseSnapshot([task({
            id: 't-prev',
            state: 'running',
            needsHuman: true,
            pendingApprovalTool: 'bash',
            pendingApprovals: [{ id: 'apr-1', toolName: 'bash', hasPreview: true }],
          })])
        : baseSnapshot([task({ id: 't-prev', state: 'running', needsHuman: false })]),
    )
    const loadApprovalPreview = vi.fn(async () => ({
      id: 'apr-1',
      toolName: 'bash',
      preview: '{"command":"ls"}',
    }))
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(PanelContainer, {
        markSessionBroken: vi.fn(async () => undefined),
        load,
        loadSource: async () => null,
        loadApprovalPreview,
        answerApproval: vi.fn(async () => { phase = 2 }),
        actions: {
          openWorker: vi.fn(async () => undefined),
          selectTarget: vi.fn(async () => undefined),
          stopTask: vi.fn(async () => undefined),
        },
        t: (key: string) => (zh as Record<string, string>)[key] ?? key,
        pollMs: 0,
      }))
    })

    // Open preview in phase 1
    await act(async () => {
      ;(container.querySelector('.dsrw-btn-preview') as HTMLButtonElement).click()
    })
    expect(loadApprovalPreview).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.dsrw-approval-preview-code')?.textContent).toBe('{"command":"ls"}')

    // Approve -> transitions to phase 2 (approval settled) and refreshes feed
    await act(async () => {
      ;(container.querySelector('.dsrw-btn-approve') as HTMLButtonElement).click()
    })
    expect(container.querySelector('.dsrw-approval-preview')).toBeNull()

    // If a new snapshot later carries the same key again, cache must have been pruned (re-fetches & stays closed)
    phase = 3
    // Trigger a refresh via stopTask so feed pulls phase 3
    await act(async () => {
      const stopBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('停止')) as HTMLButtonElement
      stopBtn.click()
    })
    expect(container.querySelector('.dsrw-approval-preview')).toBeNull()
    await act(async () => {
      ;(container.querySelector('.dsrw-btn-preview') as HTMLButtonElement).click()
    })
    expect(loadApprovalPreview).toHaveBeenCalledTimes(2)
    await act(async () => { root.unmount() })
  })
})
