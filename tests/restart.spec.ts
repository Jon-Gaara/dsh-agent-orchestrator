import { describe, it, expect, vi } from 'vitest'
import { TaskStore } from '../src/core/store.ts'
import { SessionBridge } from '../src/host/session-bridge.ts'
import { apply } from '../src/index.ts'
import { makeTestCtx, mapKv, persisted, seedStore } from './fake-ctx.ts'

describe('restart recovery', () => {
  it('marks a running worker blocked when its session cannot be confirmed alive', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    // A persisted session link that no longer resolves after the restart.
    store.getTask(t.id)!.assignments[0].workerSessionId = 'dead-session'
    const kv = await seedStore(store)

    vi.spyOn(SessionBridge.prototype, 'resolveAgent').mockRejectedValue(new Error('session not found'))
    const { ctx } = makeTestCtx()
    await apply(ctx, {}, { kv: mapKv(kv) })

    const task = persisted(kv).tasks.find((x: any) => x.id === t.id)!
    expect(task.state).toBe('blocked')
    // Blocked is recoverable and NOT a human stop. It DOES record when the work
    // stopped (`ended` drives the panel's duration), and that marker clears if
    // the task is revived.
    expect(task.ended?.outcome).toBe('blocked')
    // The reason distinguishes "the session went away" from "it never launched":
    // they looked identical before, and an unstarted Task read like a lost one.
    expect(task.ended?.by).toBe('host')
    expect(task.ended?.reason).toMatch(/no longer exists|never completed|owns no worker session/)
    expect(task.stoppedByHuman).toBe(false)
    expect(task.stoppedByHuman).toBe(false)
    vi.restoreAllMocks()
  })

  it('leaves a running task alone when its worker session is confirmed alive', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    store.getTask(t.id)!.assignments[0].workerSessionId = 'live-session'
    const kv = await seedStore(store)

    vi.spyOn(SessionBridge.prototype, 'resolveAgent').mockResolvedValue({})
    const { ctx } = makeTestCtx()
    await apply(ctx, {}, { kv: mapKv(kv) })

    const task = persisted(kv).tasks.find((x: any) => x.id === t.id)!
    expect(task.state).toBe('running')
    vi.restoreAllMocks()
  })

  it('a running task with no worker session at all is blocked, not left running', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    const kv = await seedStore(store)

    const { ctx } = makeTestCtx()
    await apply(ctx, {}, { kv: mapKv(kv) })
    const task = persisted(kv).tasks.find((x: any) => x.id === t.id)!
    expect(task.state).toBe('blocked')
  })

  it('a stopped task stays stopped: recovery never revives it', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    store.transition(t.id, 'stopped', 'human', '叫停')
    const kv = await seedStore(store)

    vi.spyOn(SessionBridge.prototype, 'resolveAgent').mockRejectedValue(new Error('gone'))
    const { ctx } = makeTestCtx()
    await apply(ctx, {}, { kv: mapKv(kv) })

    const task = persisted(kv).tasks.find((x: any) => x.id === t.id)!
    expect(task.state).toBe('stopped')
    expect(task.stoppedByHuman).toBe(true)
    vi.restoreAllMocks()
  })
})
