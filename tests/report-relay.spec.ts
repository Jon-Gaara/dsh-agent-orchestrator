import { describe, it, expect, vi } from 'vitest'
import { TaskStore, TaskTerminalError } from '../src/core/store.ts'
import { ReportRelay } from '../src/host/report-relay.ts'
import type { SessionBridge } from '../src/host/session-bridge.ts'
import type { WorkerManager } from '../src/host/worker-manager.ts'
import type { Report } from '../src/types.ts'

const makeBridge = () =>
  ({ inject: vi.fn(async () => {}), createWorkerSession: vi.fn(), cancel: vi.fn(), resolveAgent: vi.fn() }) as unknown as SessionBridge & {
    inject: ReturnType<typeof vi.fn>
  }

const makeWorkerManager = () =>
  ({ complete: vi.fn() }) as unknown as WorkerManager & { complete: ReturnType<typeof vi.fn> }

const report = (kind: Report['kind'], producedAt = 1): Report => ({ kind, summary: 's', producedAt })

describe('ReportRelay', () => {
  it('writes the report to the store and injects one Router inbox message', async () => {
    const store = new TaskStore()
    const bridge = makeBridge()
    const relay = new ReportRelay(store, bridge, 'router-session')
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    await relay.submit(t.id, report('ready', 1))
    expect(store.getTask(t.id)!.latestReport!.kind).toBe('ready')
    expect(bridge.inject).toHaveBeenCalledTimes(1)
    expect(bridge.inject.mock.calls[0][0]).toBe('router-session')
  })

  it('injects a readable notice naming the task and its state', async () => {
    const store = new TaskStore()
    const bridge = makeBridge()
    const relay = new ReportRelay(store, bridge, 'router-session')
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    await relay.submit(t.id, report('blocked', 7))
    const content = bridge.inject.mock.calls[0][1] as string
    // One short line: the Router needs the id and the kind to react, and the
    // user should not have to read a protocol dump or a summary they can see
    // in the panel.
    expect(content).toContain(t.id)
    expect(content).toContain('blocked')
    expect(content.startsWith('[')).toBe(true)
    expect(content.split('\n')).toHaveLength(1)
  })

  it('includes headline in the single-line notice when provided', async () => {
    const store = new TaskStore()
    const bridge = makeBridge()
    const relay = new ReportRelay(store, bridge, 'router-session')
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    await relay.submit(t.id, { kind: 'ready', summary: 'long details', headline: '已修复鉴权竞态并通过测试', producedAt: 1 })
    const content = bridge.inject.mock.calls[0][1] as string
    expect(content).toContain('已修复鉴权竞态并通过测试')
    expect(content.split('\n')).toHaveLength(1)
  })

  it('never makes the Router wait: no job_output / sleep / polling', async () => {
    const store = new TaskStore()
    const bridge = makeBridge()
    const relay = new ReportRelay(store, bridge, 'router-session')
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    await relay.submit(t.id, report('waiting'))
    expect(bridge.inject.mock.calls[0][0]).toBe('router-session')
  })

  it('does not emit a second terminal notification for the same task+kind', async () => {
    const store = new TaskStore()
    const bridge = makeBridge()
    const relay = new ReportRelay(store, bridge, 'router-session')
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    await relay.submit(t.id, report('ready', 1))
    await relay.submit(t.id, report('ready', 2))
    expect(store.getTask(t.id)!.latestReport!.producedAt).toBe(2)
    expect(bridge.inject).toHaveBeenCalledTimes(1)
  })

  it('treats two different terminal kinds on the same task as two notifications', async () => {
    const store = new TaskStore()
    const bridge = makeBridge()
    const relay = new ReportRelay(store, bridge, 'router-session')
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    await relay.submit(t.id, report('blocked', 1))
    await relay.submit(t.id, report('failed', 2))
    expect(bridge.inject).toHaveBeenCalledTimes(2)
  })

  // Spec §9.2: `progress` is an internal note. Recording it is the point;
  // announcing it put a message in the transcript for every intermediate step.
  it('records progress reports without announcing any of them', async () => {
    const store = new TaskStore()
    const bridge = makeBridge()
    const relay = new ReportRelay(store, bridge, 'router-session')
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    await relay.submit(t.id, report('progress', 1))
    await relay.submit(t.id, report('progress', 2))
    await relay.submit(t.id, report('progress', 3))
    expect(bridge.inject).not.toHaveBeenCalled()
    expect(store.getTask(t.id)!.latestReport!.producedAt).toBe(3)
  })

  it('calls workerManager.complete(taskId) exactly once per terminal report kind', async () => {
    const store = new TaskStore()
    const bridge = makeBridge()
    const wm = makeWorkerManager()
    const relay = new ReportRelay(store, bridge, 'router-session', wm)
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    await relay.submit(t.id, report('ready', 1))
    await relay.submit(t.id, report('ready', 2))
    expect(wm.complete).toHaveBeenCalledTimes(1)
    expect(wm.complete).toHaveBeenCalledWith(t.id)
  })

  it('does not call complete for non-terminal reports', async () => {
    const store = new TaskStore()
    const bridge = makeBridge()
    const wm = makeWorkerManager()
    const relay = new ReportRelay(store, bridge, 'router-session', wm)
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    await relay.submit(t.id, report('progress'))
    await relay.submit(t.id, report('waiting'))
    expect(wm.complete).not.toHaveBeenCalled()
  })

  it('refuses a report for an already-terminal task without injecting', async () => {
    const store = new TaskStore()
    const bridge = makeBridge()
    const wm = makeWorkerManager()
    const relay = new ReportRelay(store, bridge, 'router-session', wm)
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'stopped', 'human', '叫停')
    await expect(relay.submit(t.id, report('ready'))).rejects.toBeInstanceOf(TaskTerminalError)
    expect(bridge.inject).not.toHaveBeenCalled()
    expect(wm.complete).not.toHaveBeenCalled()
  })

  it('surfaces injection failures instead of swallowing them', async () => {
    const store = new TaskStore()
    const bridge = makeBridge()
    vi.mocked(bridge.inject).mockRejectedValueOnce(new Error('inbox down'))
    const relay = new ReportRelay(store, bridge, 'router-session')
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    await expect(relay.submit(t.id, report('ready'))).rejects.toThrow('inbox down')
  })

  it('records the report and releases the slot when the Router session is not identified yet', async () => {
    const store = new TaskStore()
    const bridge = makeBridge()
    const wm = makeWorkerManager()
    // An empty reader: the Router session is learned at `agent/created` time,
    // so a Worker can report before it is identified.
    const relay = new ReportRelay(store, bridge, () => '', wm)
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    await relay.submit(t.id, report('ready', 5))
    // The report is durable and the slot is freed...
    expect(store.getTask(t.id)!.latestReport!.producedAt).toBe(5)
    expect(wm.complete).toHaveBeenCalledWith(t.id)
    // ...but nothing was injected into the empty session id.
    expect(bridge.inject).not.toHaveBeenCalled()
  })

  it('notifies once the Router session becomes known, with the dedup key unconsumed', async () => {
    const store = new TaskStore()
    const bridge = makeBridge()
    const wm = makeWorkerManager()
    let routerSessionId = ''
    const relay = new ReportRelay(store, bridge, () => routerSessionId, wm, { enabled: true, delaysMs: [1000], maxAttempts: 3 })
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    await relay.submit(t.id, report('ready', 1))
    expect(bridge.inject).not.toHaveBeenCalled()
    // The Router Agent is announced; the queued terminal report is delivered.
    routerSessionId = 'router-42'
    await relay.flushPending()
    expect(bridge.inject).toHaveBeenCalledTimes(1)
    expect(bridge.inject.mock.calls[0][0]).toBe('router-42')
  })

  it('still notifies the same terminal kind once the Router session is known', async () => {
    const store = new TaskStore()
    const bridge = makeBridge()
    const wm = makeWorkerManager()
    let routerSessionId = ''
    const relay = new ReportRelay(store, bridge, () => routerSessionId, wm, { enabled: true, delaysMs: [1000], maxAttempts: 3 })
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    // Terminal report before identification: recorded + slot released, no inject,
    // and the dedup key is NOT consumed.
    await relay.submit(t.id, report('ready', 1))
    expect(bridge.inject).not.toHaveBeenCalled()
    expect(wm.complete).toHaveBeenCalledTimes(1)
    routerSessionId = 'router-42'
    // The Router is known now: the queued report is delivered exactly once.
    relay.flushPending()
    await vi.waitFor(() => { expect(bridge.inject).toHaveBeenCalledTimes(1) })
    expect(bridge.inject.mock.calls[0][0]).toBe('router-42')
    expect(bridge.inject.mock.calls[0][1] as string).toContain('ready')
    // A second identical terminal report is deduped: the key was claimed when
    // the first one was queued, and nothing new reaches the session.
    await relay.submit(t.id, report('ready', 2))
    expect(bridge.inject).toHaveBeenCalledTimes(1)
    // `complete` is idempotent and runs per terminal submit.
    expect(wm.complete).toHaveBeenCalledWith(t.id)
  })
})
