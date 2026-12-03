import { describe, it, expect } from 'vitest'
import { countSessionTasks } from '../src/client/session-badge.tsx'
import type { PanelSnapshot, PanelTask } from '../src/types.ts'

/**
 * The sidebar badge answers one question per Session row: how many tasks belong
 * to THIS session, and are any of them waiting on a human? It must stay silent
 * for a session with no tasks — the shipped row must look untouched — and it
 * must never attribute another session's tasks to this row.
 */
const task = (over: Partial<PanelTask> & Pick<PanelTask, 'id' | 'state'>): PanelTask => ({
  type: 'general',
  elapsedMs: 0,
  needsHuman: false,
  stoppedByHuman: false,
  ...over,
})

const snap = (tasks: PanelTask[]): PanelSnapshot => ({
  running: 0,
  maxWorkers: 3,
  queued: 0,
  needsHuman: tasks.filter((t) => t.needsHuman).length,
  tasks,
})

describe('sidebar session badge', () => {
  it('counts only the tasks that belong to the row session', () => {
    const snapshot = snap([
      task({ id: 'a', state: 'running', routerSessionId: 'router-1' }),
      task({ id: 'b', state: 'ready', routerSessionId: 'router-1' }),
      task({ id: 'c', state: 'running', routerSessionId: 'router-2' }),
      // A task with no recorded router session (pre-upgrade record) belongs to
      // nobody's row.
      task({ id: 'd', state: 'running' }),
    ])

    expect(countSessionTasks(snapshot, 'router-1')).toEqual({ total: 2, needsHuman: 0, active: 1 })
    expect(countSessionTasks(snapshot, 'router-2')).toEqual({ total: 1, needsHuman: 0, active: 1 })
    expect(countSessionTasks(snapshot, 'router-3')).toEqual({ total: 0, needsHuman: 0, active: 0 })
  })

  it('separates "active" from "finished" and surfaces work waiting on a human', () => {
    const snapshot = snap([
      task({ id: 'a', state: 'pending', routerSessionId: 'r' }),
      task({ id: 'b', state: 'waiting', routerSessionId: 'r', needsHuman: true }),
      task({ id: 'c', state: 'ready', routerSessionId: 'r' }),
      task({ id: 'd', state: 'failed', routerSessionId: 'r', needsHuman: true }),
    ])

    expect(countSessionTasks(snapshot, 'r')).toEqual({ total: 4, needsHuman: 2, active: 2 })
  })

  it('is silent before the first pull and for an empty session id', () => {
    expect(countSessionTasks(null, 'r')).toEqual({ total: 0, needsHuman: 0, active: 0 })
    expect(countSessionTasks(snap([]), 'r')).toEqual({ total: 0, needsHuman: 0, active: 0 })
    expect(countSessionTasks(snap([task({ id: 'a', state: 'running', routerSessionId: 'r' })]), undefined))
      .toEqual({ total: 0, needsHuman: 0, active: 0 })
  })
})