// tests/worker-manager.spec.ts
//
// Every test uses a FAKE ctx / bridge and a throwaway temp root; no real DSH
// session is ever created and nothing is written outside the temp directory
// (created in beforeEach, removed in afterEach).
//
// Retry semantics: spec §「建 Worker 会话失败」says 「按 5s 起、翻倍至 300s、
// 最多 3 次重试」, so `retry.attempts` counts RETRIES — total create attempts is
// `attempts + 1` (4 calls for the default attempts: 3).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { TaskStore } from '../src/core/store.ts'
import { WorkerSlots } from '../src/core/slots.ts'
import type { SessionBridge } from '../src/host/session-bridge.ts'
import type { PluginConfig } from '../src/config.ts'
import {
  WorkerManager,
  buildAssignment,
  retryDelays,
  isTransientFailure,
} from '../src/host/worker-manager.ts'

const TRANSIENT = (): Error =>
  Object.assign(new Error('connect ECONNRESET'), { code: 'ECONNRESET' })

const makeConfig = (overrides: Partial<PluginConfig> = {}): PluginConfig => ({
  maxWorkers: 1,
  routerPreset: 'dsh-agent-orchestrator-router',
  workerPreset: 'dsh-agent-orchestrator-worker',
  roleMap: {
    general: { promptFragment: '你是通用执行者，只做被要求的改动。', toolAllowList: [], modelTier: 'strong' },
  },
  retry: { baseMs: 1, maxMs: 2, attempts: 3 },
  watchdog: { enabled: false, sweepMs: 60000, silenceMs: 900000, queueRemindMs: 1800000, noResponseMs: 300000 },
  relay: { enabled: false, delaysMs: [1000, 5000, 30000, 300000], maxAttempts: 10 },
  ...overrides,
})

let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-wm-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const makeHarness = (opts: { maxWorkers?: number; config?: Partial<PluginConfig> } = {}) => {
  const maxWorkers = opts.maxWorkers ?? 1
  const store = new TaskStore()
  const slots = new WorkerSlots(maxWorkers)
  const bridge = {
    createWorkerSession: vi.fn(async (taskId: string, _preset: string, _cwd: string) => `sess-${taskId}`),
    inject: vi.fn(async (_sessionId: string, _content: string, _mode?: 'queue' | 'steer') => {}),
    cancel: vi.fn((_sessionId: string) => {}),
    resolveAgent: vi.fn(async (_sessionId: string) => ({})),
    // The real bridge reads the session header for its cwd; the harness has no
    // persistence, so the manager falls back to the configured root.
    sessionCwd: vi.fn(async (_sessionId: string) => undefined),
    // The manager titles the new session from the original request.
    rename: vi.fn(async (_sessionId: string, _title: string) => {}),
    selectModel: vi.fn(async (
      _sessionId: string,
      _selection: { provider: string; model: string; reasoningEffort?: string },
    ) => {}),
  }
  const config = makeConfig({ maxWorkers, ...opts.config })
  // The fake Context only answers the one optional-service read WorkerManager
  // performs (`ctx.get('workingDirectory')`), pointing at the temp root so the
  // per-task directories land inside a disposable directory.
  const ctx = {
    get: (name: string) =>
      name === 'workingDirectory' ? { defaultDirectory: root } : undefined,
  } as unknown as Context
  const manager = new WorkerManager({
    ctx,
    store,
    slots,
    bridge: bridge as unknown as SessionBridge,
    config,
  })
  return { store, slots, bridge, config, manager }
}

describe('WorkerManager.launch', () => {
  it('creates exactly one isolated session per task and delivers the original request', async () => {
    const h = makeHarness()
    const t = h.store.createTask({ text: '加个暗色模式', ref: 'r1' }, 'general')

    await h.manager.launch(t.id)

    expect(h.bridge.createWorkerSession).toHaveBeenCalledTimes(1)
    const [taskArg, presetArg, cwdArg] = h.bridge.createWorkerSession.mock.calls[0]
    expect(taskArg).toBe(t.id)
    expect(presetArg).toBe('dsh-agent-orchestrator-worker')
    // The session starts in the WORKSPACE ROOT (sidebar grouping), while the
    // Task keeps its own directory, named in the assignment.
    expect(cwdArg).toBe(root)

    expect(h.store.getTask(t.id)!.state).toBe('running')
    expect(h.store.getTask(t.id)!.assignments[0].workerSessionId).toBe(`sess-${t.id}`)

    expect(h.bridge.inject).toHaveBeenCalledTimes(1)
    const [sessionArg, content] = h.bridge.inject.mock.calls[0]
    expect(sessionArg).toBe(`sess-${t.id}`)
    expect(content).toContain('加个暗色模式')
    expect(content).toContain('r1')
    expect(content).toContain('你是通用执行者')
    // No plan / acceptance / test checklist wording may leak into an assignment.
    expect(content).not.toMatch(/验收|清单|实施计划|实现步骤|需求扩写/)
  })

  it('never reuses or duplicates a session for the same task', async () => {
    const h = makeHarness({ maxWorkers: 2 })
    const t = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')

    await h.manager.launch(t.id)
    await h.manager.launch(t.id)

    expect(h.bridge.createWorkerSession).toHaveBeenCalledTimes(1)
    expect(h.bridge.inject).toHaveBeenCalledTimes(1)
  })

  it('gives two tasks two separate directories', async () => {
    const h = makeHarness({ maxWorkers: 2 })
    const a = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const b = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')

    await h.manager.launch(a.id)
    await h.manager.launch(b.id)

    // Sessions share the workspace cwd (grouping), but each Task still gets its
    // OWN directory, and that directory is what the assignment names — the
    // isolation moved from the session cwd into the handed-over work dir.
    const dirA = join(root, 'tasks', a.id)
    const dirB = join(root, 'tasks', b.id)
    expect(dirA).not.toBe(dirB)
    expect(existsSync(dirA)).toBe(true)
    expect(existsSync(dirB)).toBe(true)
    const assignments = h.bridge.inject.mock.calls.map(([, content]) => String(content))
    expect(assignments.some((text) => text.includes(dirA))).toBe(true)
    expect(assignments.some((text) => text.includes(dirB))).toBe(true)
  })

  it('does not exceed maxWorkers and leaves the queued task pending', async () => {
    const h = makeHarness({ maxWorkers: 1 })
    const a = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const b = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')

    await h.manager.launch(a.id)
    await h.manager.launch(b.id)

    expect(h.bridge.createWorkerSession).toHaveBeenCalledTimes(1)
    expect(h.manager.pendingCount()).toBe(1)
    expect(h.store.getTask(a.id)!.state).toBe('running')
    expect(h.store.getTask(b.id)!.state).toBe('pending')
    expect(existsSync(join(root, 'tasks', b.id))).toBe(false)
  })

  it('retries a transient failure with exponential backoff, then marks the task failed and frees the slot', async () => {
    const h = makeHarness()
    const t = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    h.bridge.createWorkerSession.mockRejectedValue(TRANSIENT())

    await expect(h.manager.launch(t.id)).rejects.toThrow(/ECONNRESET/)

    // 1 initial attempt + 3 retries (retry.attempts = 3), never more.
    expect(h.bridge.createWorkerSession).toHaveBeenCalledTimes(4)
    expect(h.store.getTask(t.id)!.state).toBe('failed')
    expect(h.store.getTask(t.id)!.assignments[0].workerSessionId).toBeUndefined()
    expect(h.bridge.inject).not.toHaveBeenCalled()

    // Slot was released, so the next task can start.
    h.bridge.createWorkerSession.mockImplementation(async (taskId: string) => `sess-${taskId}`)
    const other = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')
    await h.manager.launch(other.id)
    expect(h.store.getTask(other.id)!.state).toBe('running')
  })

  it('fails loudly instead of creating task directories inside the process cwd', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const slots = new WorkerSlots(1)
    const bridge = {
      createWorkerSession: vi.fn(async (taskId: string) => `sess-${taskId}`),
      inject: vi.fn(async () => {}),
      cancel: vi.fn(),
      resolveAgent: vi.fn(async () => ({})),
    }
    const manager = new WorkerManager({
      ctx: {} as unknown as Context,
      store,
      slots,
      bridge: bridge as unknown as SessionBridge,
      config: makeConfig(),
    })

    await expect(manager.launch(t.id)).rejects.toThrow(/workspace root/)
    expect(bridge.createWorkerSession).not.toHaveBeenCalled()
    expect(slots.runningCount()).toBe(0)
  })

  it('resolves the root from ctx.workingDirectory as well as ctx.get', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const slots = new WorkerSlots(1)
    const bridge = {
      createWorkerSession: vi.fn(async (taskId: string) => `sess-${taskId}`),
      inject: vi.fn(async () => {}),
      cancel: vi.fn(),
      resolveAgent: vi.fn(async () => ({})),
    }
    const manager = new WorkerManager({
      ctx: { workingDirectory: { defaultDirectory: root } } as unknown as Context,
      store,
      slots,
      bridge: bridge as unknown as SessionBridge,
      config: makeConfig(),
    })

    await manager.launch(t.id)

    // Three arguments, and the cwd is the WORKSPACE ROOT: DSH groups sessions by
    // workspace, and the task directory is delivered inside the assignment.
    expect(bridge.createWorkerSession).toHaveBeenCalledWith(
      t.id,
      'dsh-agent-orchestrator-worker',
      root,
    )
  })

  it('succeeds on the second attempt after a transient hiccup', async () => {
    const h = makeHarness()
    const t = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    h.bridge.createWorkerSession.mockRejectedValueOnce(TRANSIENT())

    await h.manager.launch(t.id)

    expect(h.bridge.createWorkerSession).toHaveBeenCalledTimes(2)
    expect(h.store.getTask(t.id)!.state).toBe('running')
    expect(h.bridge.inject).toHaveBeenCalledTimes(1)
  })

  it('fails immediately on a non-transient error without retrying', async () => {
    const h = makeHarness()
    const t = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    h.bridge.createWorkerSession.mockRejectedValue(new Error('unknown agent preset'))

    await expect(h.manager.launch(t.id)).rejects.toThrow(/unknown agent preset/)

    expect(h.bridge.createWorkerSession).toHaveBeenCalledTimes(1)
    expect(h.store.getTask(t.id)!.state).toBe('failed')
    expect(existsSync(join(root, 'tasks', t.id))).toBe(true)

    // The slot is free again despite the failure.
    h.bridge.createWorkerSession.mockImplementation(async (taskId: string) => `sess-${taskId}`)
    const other = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')
    await h.manager.launch(other.id)
    expect(h.store.getTask(other.id)!.state).toBe('running')
  })

  it('keeps a human stop that lands while the session is being created', async () => {
    const h = makeHarness()
    const t = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    // The Host is mid-create when the human stops the Task.
    h.bridge.createWorkerSession.mockImplementationOnce(async (taskId: string) => {
      h.manager.stop(t.id, 'human')
      return `sess-${taskId}`
    })

    await h.manager.launch(t.id)

    const after = h.store.getTask(t.id)!
    expect(after.state).toBe('stopped')
    expect(after.stoppedByHuman).toBe(true)
    // The Session created after the stop must be cancelled, not leaked.
    expect(h.bridge.cancel).toHaveBeenCalledWith(`sess-${t.id}`)
    expect(h.bridge.inject).not.toHaveBeenCalled()
    expect(h.slots.runningCount()).toBe(0)
  })

  it('keeps a human stop that lands during the retry backoff', async () => {
    const h = makeHarness({ config: { retry: { baseMs: 5, maxMs: 5, attempts: 3 } } })
    const t = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    h.bridge.createWorkerSession.mockImplementation(async () => {
      h.manager.stop(t.id, 'human')
      throw TRANSIENT()
    })

    await h.manager.launch(t.id)

    expect(h.store.getTask(t.id)!.state).toBe('stopped')
    expect(h.store.getTask(t.id)!.stoppedByHuman).toBe(true)
    // Only the first attempt ran; the backoff saw the stop and bailed out.
    expect(h.bridge.createWorkerSession).toHaveBeenCalledTimes(1)
    expect(h.slots.runningCount()).toBe(0)
  })

  it('leaves a stopped task untouched when the queue drain offers it again', async () => {
    const h = makeHarness({ maxWorkers: 1 })
    const a = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    await h.manager.launch(a.id)
    h.manager.stop(a.id, 'human')

    await h.manager.launch(a.id)

    expect(h.bridge.createWorkerSession).toHaveBeenCalledTimes(1)
    expect(h.store.getTask(a.id)!.state).toBe('stopped')
  })

  it('cancels the orphan session and frees the slot when the assignment cannot be injected', async () => {
    const h = makeHarness()
    const t = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    h.bridge.inject.mockRejectedValue(TRANSIENT())

    await expect(h.manager.launch(t.id)).rejects.toThrow(/ECONNRESET/)

    expect(h.bridge.inject).toHaveBeenCalledTimes(4)
    expect(h.bridge.cancel).toHaveBeenCalledWith(`sess-${t.id}`)
    expect(h.store.getTask(t.id)!.state).toBe('failed')

    h.bridge.inject.mockImplementation(async () => {})
    const other = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')
    await h.manager.launch(other.id)
    expect(h.store.getTask(other.id)!.state).toBe('running')
  })
})

describe('WorkerManager.stop', () => {
  it('cancels a running worker, records the human stop and frees the slot', async () => {
    const h = makeHarness()
    const t = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    await h.manager.launch(t.id)

    h.manager.stop(t.id, 'human')

    expect(h.bridge.cancel).toHaveBeenCalledWith(`sess-${t.id}`)
    const after = h.store.getTask(t.id)!
    expect(after.state).toBe('stopped')
    expect(after.stoppedByHuman).toBe(true)
    expect(after.ended).toMatchObject({ by: 'human', outcome: 'stopped' })

    // Slot freed: the next task starts.
    const other = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')
    await h.manager.launch(other.id)
    expect(h.store.getTask(other.id)!.state).toBe('running')
  })

  it('stops a queued pending task that has no session: no cancel, no slot corruption', async () => {
    const h = makeHarness({ maxWorkers: 1 })
    const a = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const b = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')
    await h.manager.launch(a.id)
    await h.manager.launch(b.id)
    expect(h.manager.pendingCount()).toBe(1)

    h.manager.stop(b.id, 'human')

    expect(h.bridge.cancel).not.toHaveBeenCalled()
    expect(h.store.getTask(b.id)!.state).toBe('stopped')
    expect(h.store.getTask(b.id)!.stoppedByHuman).toBe(true)
    // The stale queue entry is gone: a stopped Task can never start.
    expect(h.manager.pendingCount()).toBe(0)
    // b never owned a slot, so a's slot must still be held.
    expect(h.slots.runningCount()).toBe(1)

    // A later drain must not resurrect the stopped task.
    for (const id of h.slots.drain()) await h.manager.launch(id)
    expect(h.bridge.createWorkerSession).toHaveBeenCalledTimes(1)
    expect(h.store.getTask(b.id)!.state).toBe('stopped')
    expect(h.slots.runningCount()).toBe(1)
  })

  it('is idempotent: a second stop cancels nothing and releases nothing', async () => {
    const h = makeHarness()
    const a = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    await h.manager.launch(a.id)
    const b = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')
    await h.manager.launch(b.id) // queued, no slot
    expect(h.manager.pendingCount()).toBe(1)

    h.manager.stop(a.id, 'human')
    // The first stop freed a's slot and the internal drain started b.
    expect(h.manager.pendingCount()).toBe(0)
    expect(h.slots.runningCount()).toBe(1)

    h.manager.stop(a.id, 'human')

    expect(h.bridge.cancel).toHaveBeenCalledTimes(1)
    // The second stop must not steal b's slot.
    expect(h.slots.runningCount()).toBe(1)
    expect(h.store.getTask(b.id)!.state).toBe('running')
  })

  it('surfaces a cancel failure but still records the stop', async () => {
    const h = makeHarness()
    const t = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    await h.manager.launch(t.id)
    h.bridge.cancel.mockImplementation(() => {
      throw new Error('no such session')
    })

    expect(() => h.manager.stop(t.id, 'human')).toThrow(/no such session/)
    expect(h.store.getTask(t.id)!.state).toBe('stopped')
    expect(h.slots.runningCount()).toBe(0)
  })
})

describe('WorkerManager.onSlotFree', () => {
  it('notifies listeners after a release and unsubscribes on dispose', async () => {
    const h = makeHarness()
    const a = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    await h.manager.launch(a.id)

    const seen: string[] = []
    const off = h.manager.onSlotFree(() => seen.push('freed'))
    h.manager.stop(a.id, 'human')
    expect(seen).toEqual(['freed'])

    off()
    const b = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')
    await h.manager.launch(b.id)
    h.manager.stop(b.id, 'human')
    expect(seen).toEqual(['freed'])
  })

  it('fires after a failed launch frees its slot', async () => {
    const h = makeHarness()
    const t = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    h.bridge.createWorkerSession.mockRejectedValue(new Error('unknown agent preset'))
    const seen: string[] = []
    h.manager.onSlotFree(() => seen.push('freed'))

    await expect(h.manager.launch(t.id)).rejects.toThrow(/unknown agent preset/)

    expect(seen).toEqual(['freed'])
  })
})

describe('WorkerManager.deliver', () => {
  // IMPORTANT #6: `deliver` injects ONLY — the durable Input row is written by
  // the caller (`recordFanOut` / `routeDecision`), so exactly one Input exists
  // per message. A deliver-recorded row duplicated the Fan-Out message.
  it('injects a follow-up into the running worker session without recording an input', async () => {
    const h = makeHarness()
    const t = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    await h.manager.launch(t.id)

    await h.manager.deliver(t.id, '再补一条：按钮要圆角')

    expect(h.bridge.inject).toHaveBeenLastCalledWith(`sess-${t.id}`, '再补一条：按钮要圆角')
    expect(h.store.getTask(t.id)!.inputs).toHaveLength(0)
  })

  it('delivers to a revived task without attempting an illegal transition', async () => {
    const h = makeHarness()
    const t = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    await h.manager.launch(t.id)
    // setReport records AND moves the Task to `ready` (the report is the outcome).
    h.store.setReport(t.id, { kind: 'ready', summary: '完成', producedAt: Date.now() })
    h.store.transition(t.id, 'running', 'router') // revived by the Fast Path

    await h.manager.deliver(t.id, '继续：再加一个开关')

    expect(h.store.getTask(t.id)!.state).toBe('running')
    expect(h.bridge.inject).toHaveBeenLastCalledWith(`sess-${t.id}`, '继续：再加一个开关')
  })

  it('refuses to deliver to a stopped task and records no input', async () => {
    const h = makeHarness()
    const t = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    await h.manager.launch(t.id)
    h.manager.stop(t.id, 'human')

    await expect(h.manager.deliver(t.id, 'x')).rejects.toThrow(/terminal/)
    expect(h.store.getTask(t.id)!.inputs).toHaveLength(0)
  })

  it('refuses to deliver to a task that has no worker session yet', async () => {
    const h = makeHarness()
    const t = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')

    await expect(h.manager.deliver(t.id, 'x')).rejects.toThrow(/no worker session/)
  })

  // CRITICAL #3: `complete()` and `sessionOf()` must agree on liveness. A
  // Worker that reported `ready` is DONE but its session is still ALIVE, so an
  // `attach` (which revives the Task to `running`) must actually deliver the
  // message into that session. Before the fix `complete()` marked the
  // assignment `ended` while keeping the session id, so `launch` early-returned
  // (a session id existed) and the Input was recorded but never injected.
  it('delivers into a task that reported ready and was then attached', async () => {
    const h = makeHarness()
    const t = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    await h.manager.launch(t.id)
    const sessionId = h.store.getTask(t.id)!.assignments[0].workerSessionId!
    // The Worker reports `ready`: the phase is finished, the session is alive.
    h.store.setReport(t.id, { kind: 'ready', summary: 'done', producedAt: Date.now() })
    expect(h.store.getTask(t.id)!.state).toBe('ready')
    h.manager.complete(t.id)

    // `attach` revives the Task to `running` (routeDecision) and the tool layer
    // launches it — the launch must NOT be a no-op, and the follow-up must
    // reach the SAME worker session.
    h.store.transition(t.id, 'running', 'router')
    await h.manager.launch(t.id)
    h.bridge.inject.mockClear()
    await h.manager.deliver(t.id, '再补一条')

    expect(h.bridge.inject).toHaveBeenCalledWith(sessionId, '再补一条')
  })
})

describe('buildAssignment', () => {
  it('carries only the original request, the source ref, metadata and the role fragment', () => {
    const store = new TaskStore()
    const t = store.createTask({ text: '加个暗色模式', ref: 'r1' }, 'general')

    const text = buildAssignment(t, {
      promptFragment: '你是通用执行者',
      toolAllowList: [],
      modelTier: 'strong',
    })

    expect(text).toContain('加个暗色模式')
    expect(text).toContain('r1')
    expect(text).toContain(t.id)
    expect(text).toContain('general')
    expect(text).toContain('你是通用执行者')
    expect(text).not.toMatch(/验收|清单|实施计划|实现步骤|需求扩写/)
  })

  it('omits the role section instead of throwing when the role is unknown', () => {
    const store = new TaskStore()
    const t = store.createTask({ text: '加个暗色模式', ref: 'r1' }, 'unknown-type')

    const text = buildAssignment(t, undefined)

    expect(text).toContain('加个暗色模式')
    expect(text).not.toContain('角色配置')
  })
})

describe('WorkerManager queue drain (finding #1)', () => {
  it('starts a queued task when a slot frees, with NO slot-free listener installed', async () => {
    const h = makeHarness({ maxWorkers: 1 })
    const a = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const b = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')
    const c = h.store.createTask({ text: 'c', ref: 'r3' }, 'general')

    await h.manager.launch(a.id)
    await h.manager.launch(b.id)
    await h.manager.launch(c.id)
    expect(h.manager.pendingCount()).toBe(2)
    expect(h.bridge.createWorkerSession).toHaveBeenCalledTimes(1)

    // Finish a WITHOUT any onSlotFree wiring — the manager must drain itself.
    h.manager.complete(a.id)

    await vi.waitFor(() => {
      expect(h.bridge.createWorkerSession).toHaveBeenCalledTimes(2)
      expect(h.store.getTask(b.id)!.state).toBe('running')
    })
    expect(h.store.getTask(c.id)!.state).toBe('pending')
    expect(h.manager.pendingCount()).toBe(1)
  })

  it('drains the whole queue as slots free up, preserving creation order', async () => {
    const h = makeHarness({ maxWorkers: 1 })
    const a = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const b = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')
    const c = h.store.createTask({ text: 'c', ref: 'r3' }, 'general')

    await h.manager.launch(a.id)
    await h.manager.launch(b.id)
    await h.manager.launch(c.id)

    h.manager.complete(a.id)
    await vi.waitFor(() => { expect(h.store.getTask(b.id)!.state).toBe('running') })
    h.manager.complete(b.id)
    await vi.waitFor(() => { expect(h.store.getTask(c.id)!.state).toBe('running') })
    expect(h.manager.pendingCount()).toBe(0)
    expect(h.slots.runningCount()).toBe(1)

    // `transition(running)` happens BEFORE the session is created, so wait for
    // the creation calls themselves, not for the state.
    await vi.waitFor(() => { expect(h.bridge.createWorkerSession).toHaveBeenCalledTimes(3) })
    const started = h.bridge.createWorkerSession.mock.calls.map((call) => call[0])
    expect(started).toEqual([a.id, b.id, c.id])
  })

  it('never exceeds maxWorkers while draining a longer queue', async () => {
    const h = makeHarness({ maxWorkers: 2 })
    const tasks = ['a', 'b', 'c', 'd', 'e'].map((text, i) =>
      h.store.createTask({ text, ref: `r${i}` }, 'general'))
    for (const t of tasks) await h.manager.launch(t.id)

    expect(h.slots.runningCount()).toBe(2)
    expect(h.manager.pendingCount()).toBe(3)
    expect(h.slots.runningCount()).toBeLessThanOrEqual(h.config.maxWorkers)
  })

  it('records a drain-launched failure as failed without an unhandled rejection', async () => {
    const h = makeHarness({ maxWorkers: 1 })
    const a = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const b = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')
    await h.manager.launch(a.id)
    await h.manager.launch(b.id)

    h.bridge.createWorkerSession.mockRejectedValue(new Error('unknown agent preset'))
    h.manager.complete(a.id) // drain now launches b, which fails permanently
    await vi.waitFor(() => { expect(h.store.getTask(b.id)!.state).toBe('failed') })

    // The failed drain launch released its own slot: the pool is empty again.
    expect(h.slots.runningCount()).toBe(0)
    expect(h.manager.pendingCount()).toBe(0)
  })

  it('drops a task that was stopped while queued instead of launching it', async () => {
    const h = makeHarness({ maxWorkers: 1 })
    const a = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const b = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')
    await h.manager.launch(a.id)
    await h.manager.launch(b.id)

    h.manager.stop(b.id, 'human')
    h.manager.complete(a.id)

    // The drain skipped the stopped task and created no session for it.
    expect(h.bridge.createWorkerSession).toHaveBeenCalledTimes(1)
    expect(h.store.getTask(b.id)!.state).toBe('stopped')
    expect(h.manager.pendingCount()).toBe(0)
    expect(h.slots.runningCount()).toBe(0)
  })
})

describe('WorkerManager.complete (finding #2)', () => {
  it('frees exactly one slot for a normally finished task and starts the next', async () => {
    const h = makeHarness({ maxWorkers: 1 })
    const a = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const b = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')
    await h.manager.launch(a.id)
    await h.manager.launch(b.id)
    expect(h.slots.runningCount()).toBe(1)

    h.store.setReport(a.id, { kind: 'ready', summary: '完成', producedAt: Date.now() })
    h.manager.complete(a.id)

    expect(h.store.getTask(b.id)!.state).toBe('running')
    expect(h.slots.runningCount()).toBe(1)
    expect(h.manager.pendingCount()).toBe(0)
  })

  it('does not double-release when complete is followed by stop', async () => {
    const h = makeHarness({ maxWorkers: 1 })
    const a = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const b = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')
    await h.manager.launch(a.id)
    await h.manager.launch(b.id)

    h.manager.complete(a.id) // a's slot -> b
    expect(h.store.getTask(b.id)!.state).toBe('running')
    expect(h.slots.runningCount()).toBe(1)

    // A stop/complete for the ALREADY-COMPLETED task must not free b's slot.
    h.store.transition(a.id, 'stopped', 'human')
    h.manager.complete(a.id)
    h.manager.stop(a.id, 'human')

    expect(h.slots.runningCount()).toBe(1)
    expect(h.store.getTask(b.id)!.state).toBe('running')

    // And b's own slot is still releasable exactly once.
    h.manager.complete(b.id)
    expect(h.slots.runningCount()).toBe(0)
  })

  it('is a no-op for a task that never held a slot', async () => {
    const h = makeHarness({ maxWorkers: 1 })
    const a = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const b = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')
    await h.manager.launch(a.id)
    await h.manager.launch(b.id) // queued

    h.manager.complete(b.id)

    expect(h.slots.runningCount()).toBe(1)
    expect(h.store.getTask(a.id)!.state).toBe('running')
  })
})

describe('WorkerManager stop of a queued task (finding #3)', () => {
  it('removes the queued id from pendingCount', async () => {
    const h = makeHarness({ maxWorkers: 1 })
    const a = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const b = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')
    await h.manager.launch(a.id)
    await h.manager.launch(b.id)
    expect(h.manager.pendingCount()).toBe(1)

    h.manager.stop(b.id, 'human')

    expect(h.manager.pendingCount()).toBe(0)
  })

  it('leaves the surviving queued tasks queued and launchable', async () => {
    const h = makeHarness({ maxWorkers: 1 })
    const a = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const b = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')
    const c = h.store.createTask({ text: 'c', ref: 'r3' }, 'general')
    await h.manager.launch(a.id)
    await h.manager.launch(b.id)
    await h.manager.launch(c.id)
    expect(h.manager.pendingCount()).toBe(2)

    h.manager.stop(b.id, 'human')

    expect(h.manager.pendingCount()).toBe(1)
    // c survived the purge and starts as soon as a slot frees.
    h.manager.complete(a.id)
    expect(h.store.getTask(c.id)!.state).toBe('running')
    expect(h.store.getTask(b.id)!.state).toBe('stopped')
    expect(h.manager.pendingCount()).toBe(0)
  })

  it('does not try to launch the stopped id on a later drain', async () => {
    const h = makeHarness({ maxWorkers: 1 })
    const a = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const b = h.store.createTask({ text: 'b', ref: 'r2' }, 'general')
    await h.manager.launch(a.id)
    await h.manager.launch(b.id)

    h.manager.stop(b.id, 'human')
    // An explicit external drain (Task 8's old wiring) must find nothing.
    expect(h.slots.drain()).toEqual([])
    expect(h.bridge.createWorkerSession).toHaveBeenCalledTimes(1)
  })
})

describe('retry policy', () => {
  it('doubles from baseMs, caps at maxMs and stops at the configured retry count', () => {
    expect(retryDelays({ baseMs: 1000, maxMs: 3000, attempts: 3 })).toEqual([1000, 2000, 3000])
    expect(retryDelays({ baseMs: 5000, maxMs: 300_000, attempts: 3 })).toEqual([5000, 10_000, 20_000])
    expect(retryDelays({ baseMs: 1000, maxMs: 1000, attempts: 2 })).toEqual([1000, 1000])
    expect(retryDelays({ baseMs: 10, maxMs: 100, attempts: 0 })).toEqual([])
  })

  it('classifies network/timeout/5xx failures as transient and validation failures as permanent', () => {
    expect(isTransientFailure(TRANSIENT())).toBe(true)
    expect(isTransientFailure(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }))).toBe(true)
    expect(isTransientFailure(Object.assign(new Error('x'), { status: 503 }))).toBe(true)
    expect(isTransientFailure(new Error('socket hang up'))).toBe(true)
    expect(isTransientFailure(new Error('unknown agent preset'))).toBe(false)
    expect(isTransientFailure(undefined)).toBe(false)
  })
})

describe('worker session title', () => {
  // `SessionBridge.rename` existed and nothing called it, so every Worker showed
  // up in the sidebar as an untitled row.
  it('names the session after the original request', async () => {
    const h = makeHarness()
    const t = h.store.createTask({ text: '创建 smoke20.txt，内容写 hello', ref: 'r1' }, 'general')
    await h.manager.launch(t.id)
    await vi.waitFor(() => {
      expect(h.bridge.rename).toHaveBeenCalledWith(`sess-${t.id}`, '创建 smoke20.txt，内容写 hello')
    })
  })

  it('truncates a long request to a readable title', async () => {
    const h = makeHarness()
    const long = '这是一个很长很长的任务描述'.repeat(6)
    const t = h.store.createTask({ text: long, ref: 'r2' }, 'general')
    await h.manager.launch(t.id)
    const call = (h.bridge.rename as any).mock.calls[0]
    expect(call[1].length).toBeLessThanOrEqual(40)
    expect(call[1].endsWith('…')).toBe(true)
  })
})

describe('a launch cancelled before it attaches', () => {
  // The Worker Session is created before the assignment link exists. A stop that
  // lands in that window used to cancel the Session and throw the link away —
  // leaving a Task that says "never launched" while the conversation sits in the
  // sidebar. task-ff34af0fe1 was exactly that.
  it('records the session it had to cancel', async () => {
    const store = new TaskStore()
    const slots = new WorkerSlots(1)
    const bridge = {
      createWorkerSession: vi.fn(async () => 'sess-raced'),
      rename: vi.fn(async () => {}),
      cancel: vi.fn(() => ({ accepted: true })),
      prompt: vi.fn(async () => ({ accepted: true })),
    }
    const manager = new WorkerManager({
      ctx: { workingDirectory: { defaultDirectory: process.cwd() } } as unknown as Context,
      store, slots, bridge: bridge as unknown as SessionBridge,
      config: {
        maxWorkers: 1, workerPreset: 'w', routerPreset: 'r', roleMap: {},
        retry: { baseMs: 0, maxMs: 0, attempts: 1 },
      } as never,
      onError: () => {},
    } as never)

    const task = store.createTask({ text: 'x', ref: 'r-race' }, 'general')
    // The Task becomes terminal while the Host is creating the Session.
    bridge.createWorkerSession.mockImplementation(async () => {
      store.transition(task.id, 'stopped', 'human')
      return 'sess-raced'
    })

    await manager.launch(task.id)

    const assignment = store.getTask(task.id)!.assignments[0]
    expect(assignment?.workerSessionId, 'the cancelled session is still recorded').toBe('sess-raced')
    expect(assignment?.state).toBe('ended')
  })
})

describe('a follow-up queued behind a full pool', () => {
  // `deliverRevived` returned 'queued' and called `enqueueWake`, which only made
  // the Task eligible to START — and `launch` is a no-op for a Task that already
  // owns a session. The message waited for a slot and was then dropped, so the
  // text is now kept until a slot frees.
  it('keeps the message instead of discarding it', async () => {
    const store = new TaskStore()
    const slots = new WorkerSlots(1)
    const bridge = {
      createWorkerSession: vi.fn(async () => 'sess-1'),
      rename: vi.fn(async () => {}),
      cancel: vi.fn(() => ({ accepted: true })),
      inject: vi.fn(async () => ({ accepted: true })),
      prompt: vi.fn(async () => ({ accepted: true })),
    }
    const manager = new WorkerManager({
      ctx: { workingDirectory: { defaultDirectory: process.cwd() } } as unknown as Context,
      store, slots, bridge: bridge as unknown as SessionBridge,
      config: {
        maxWorkers: 1, workerPreset: 'w', routerPreset: 'r', roleMap: {},
        retry: { baseMs: 0, maxMs: 0, attempts: 1 },
      } as never,
      onError: () => {},
    } as never)

    const task = store.createTask({ text: 'x', ref: 'r-q' }, 'general')
    store.transition(task.id, 'running', 'router')
    task.assignments.push({ id: 'a', taskId: task.id, state: 'running', workerSessionId: 'sess-1' } as never)

    // The pool is exhausted by an unrelated Task.
    expect(slots.tryAcquire('launch')).toBeTruthy()
    expect(manager.pendingDeliveryCount).toBe(0)

    const outcome = await manager.deliverRevived(task.id, 'the follow-up', 'slow-path')
    expect(outcome).toBe('queued')
    // Before the fix this was dropped on the floor.
    expect(manager.pendingDeliveryCount).toBe(1)
  })
})

describe('role modelTier', () => {
  it('applies the mapped provider/model after creating the Worker session', async () => {
    const h = makeHarness({
      config: {
        modelTiers: { strong: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' } },
      },
    })
    const t = h.store.createTask({ text: 'x', ref: 'r-model' }, 'general')
    await h.manager.launch(t.id)
    expect(h.bridge.selectModel).toHaveBeenCalledWith(`sess-${t.id}`, {
      provider: 'deepseek',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    })
  })

  it('leaves the preset default alone when no tier mapping exists', async () => {
    const h = makeHarness()
    const t = h.store.createTask({ text: 'x', ref: 'r-model-default' }, 'general')
    await h.manager.launch(t.id)
    expect(h.bridge.selectModel).not.toHaveBeenCalled()
  })

  it('keeps launching on the preset default when selecting the model fails', async () => {
    const h = makeHarness({
      config: { modelTiers: { strong: { provider: 'p', model: 'm' } } },
    })
    h.bridge.selectModel.mockRejectedValueOnce(new Error('model unavailable'))
    const t = h.store.createTask({ text: 'x', ref: 'r-model-fail' }, 'general')
    await h.manager.launch(t.id)
    expect(h.store.getTask(t.id)!.state).toBe('running')
    expect(h.bridge.inject).toHaveBeenCalledTimes(1)
  })

  it('cancels the session when a human stop lands while the model is being applied', async () => {
    const h = makeHarness({
      config: { modelTiers: { strong: { provider: 'p', model: 'm' } } },
    })
    const t = h.store.createTask({ text: 'x', ref: 'r-model-stop' }, 'general')
    h.bridge.selectModel.mockImplementationOnce(async () => {
      h.manager.stop(t.id, 'human')
    })
    await h.manager.launch(t.id)
    expect(h.store.getTask(t.id)!.state).toBe('stopped')
    expect(h.bridge.cancel).toHaveBeenCalledWith(`sess-${t.id}`)
    expect(h.bridge.inject).not.toHaveBeenCalled()
    expect(h.slots.runningCount()).toBe(0)
  })
})
