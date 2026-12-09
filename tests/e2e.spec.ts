// tests/e2e.spec.ts
//
// End-to-end in-memory flow over the REAL modules (no mocks of our own code):
//
//   accept a task -> launch a Worker -> deliver a follow-up (Fast Path)
//   -> the Worker reports -> the report reaches the Router -> the Router replies
//
// Only the DSH boundary is faked: `ctx` (a partial Cordis Context whose
// `sessionController` records calls, plus a `workingDirectory` service pointed
// at a throwaway temp dir) and a Router-session id string. TaskStore,
// WorkerSlots, SessionBridge, WorkerManager, ReportRelay, the routing helpers
// and the 6 tool factories are all the real implementations.
//
// Assertions are observable outcomes only: task states, reports in the store,
// the exact messages injected into each session's inbox, disposition rows, and
// slot occupancy.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {
  SessionCreateRequest,
  SessionCreateValue,
  SessionPromptRequest,
  SessionPromptValue,
  SessionCancelRequest,
  SessionCancelValue,
  SessionController,
} from '@deepseek-ai/dsh-api-session-controller'
import { TaskStore } from '../src/core/store.ts'
import { WorkerSlots } from '../src/core/slots.ts'
import { SessionBridge } from '../src/host/session-bridge.ts'
import { WorkerManager } from '../src/host/worker-manager.ts'
import { ReportRelay } from '../src/host/report-relay.ts'
import { makeRouterTools, handleFastPath } from '../src/host/router-tools.ts'
import { makeWorkerTools } from '../src/host/worker-tools.ts'
import type { ToolDeps } from '../src/host/router-tools.ts'
import { decideFastPath, routeDecision } from '../src/core/routing.ts'
import type { PluginConfig } from '../src/config.ts'

const cfg = (): PluginConfig => ({
  maxWorkers: 3,
  routerPreset: 'dsh-agent-orchestrator-router',
  workerPreset: 'dsh-agent-orchestrator-worker',
  roleMap: {
    general: { promptFragment: '你是通用执行者。', toolAllowList: [], modelTier: 'strong' },
  },
  // Realistic schedule shape but instant, so the (never-exercised) retry path
  // cannot slow the suite down if a future change hits it.
  retry: { baseMs: 0, maxMs: 0, attempts: 0 },
  watchdog: { enabled: false, sweepMs: 60000, silenceMs: 900000, queueRemindMs: 1800000, noResponseMs: 300000 },
  relay: { enabled: false, delaysMs: [1000, 5000, 30000, 300000], maxAttempts: 10 },
})

let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-e2e-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/**
 * The single faked boundary: a `sessionController` that records every create /
 * prompt / cancel and answers exactly like the documented contract, plus the
 * `workingDirectory` service `WorkerManager` reads for per-task cwd.
 */
const makeCtx = () => {
  const controller = {
    create: vi.fn(
      async (request: SessionCreateRequest): Promise<SessionCreateValue> => ({
        sessionId: `sess-${Math.random().toString(16).slice(2)}` as SessionCreateValue['sessionId'],
        agentPreset: request.agentPreset,
      }),
    ),
    prompt: vi.fn(
      async (_request: SessionPromptRequest, _signal: AbortSignal): Promise<SessionPromptValue> => ({
        accepted: true,
      }),
    ),
    cancel: vi.fn((_request: SessionCancelRequest): SessionCancelValue => ({ accepted: true })),
  }
  return { ctx: { sessionController: controller, workingDirectory: { defaultDirectory: root } } as unknown as Context, controller }
}

/**
 * Wait for a condition to hold. `router_route` launches the Worker WITHOUT
 * awaiting it (`void manager.launch(id).catch(record)`), so the Worker session
 * appears a few microtasks later; the test waits for the observable state
 * instead of guessing a tick count.
 */
const waitFor = async (predicate: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  throw new Error(`e2e: timed out waiting for ${what}`)
}

/** All messages injected into one session, in order. */
const injected = (controller: ReturnType<typeof makeCtx>['controller'], sessionId: string): string[] =>
  controller.prompt.mock.calls
    .filter(([r]) => (r as SessionPromptRequest).sessionId === sessionId)
    .map(([r]) => {
      const part = (r as SessionPromptRequest).content[0] as { type: string; text?: string }
      return part.text ?? ''
    })

describe('end-to-end in-memory flow', () => {
  it('accept -> launch -> fast-path follow-up -> report -> router reply', async () => {
    const { ctx, controller } = makeCtx()
    const config = cfg()
    const store = new TaskStore()
    const slots = new WorkerSlots(config.maxWorkers)
    const bridge = new SessionBridge(ctx)
    const workerManager = new WorkerManager({ ctx, store, slots, bridge, config })
    const routerSessionId = 'router-session'
    const relay = new ReportRelay(store, bridge, routerSessionId, workerManager)

    const deps: ToolDeps = {
      store,
      slots,
      bridge,
      relay,
      workerManager,
      routerSessionId,
      config,
      onError: (e) => { throw e },
    }

    // --- 1. Slow Path: the Router model accepts a request -------------------
    const routeDefs = Object.fromEntries(makeRouterTools(deps).defs.map(d => [d.name, d]))
    const routed = await routeDefs.router_route!.execute(
      { items: [{ sourceRef: 'msg-1', kind: 'accept', title: '加个暗色模式', type: 'general', reason: '用户请求' }] },
      {} as never,
    ) as { results: Array<{ taskId?: string; refused?: boolean }> }

    expect(routed.results).toHaveLength(1)
    expect(routed.results[0].refused).toBeFalsy()
    const taskId = routed.results[0].taskId!
    expect(taskId).toMatch(/^task-/)

    // `router_route` launches the Worker without awaiting it, so wait for the
    // observable launch outcome.
    await waitFor(
      () => store.getTask(taskId)?.assignments[0].workerSessionId !== undefined,
      'the Worker session to be created',
    )

    // Observable: the Task exists, is running, and a Worker session was created
    // with the worker preset in the task's own directory.
    const task = store.getTask(taskId)!
    expect(task.state).toBe('running')
    expect(task.source).toEqual({ text: '加个暗色模式', ref: 'msg-1' })
    expect(controller.create).toHaveBeenCalledTimes(1)
    const [createReq] = controller.create.mock.calls[0] as [SessionCreateRequest]
    expect(createReq.agentPreset).toBe(config.workerPreset)
    // The SESSION starts in the workspace root so the GUI groups it with the
    // Router; the per-task directory is named in the assignment instead.
    expect(createReq.cwd).toBe(root)
    const workerSessionId = task.assignments[0].workerSessionId!

    // Observable: the Worker received its assignment (original words + role
    // fragment), never a plan.
    const inbox = injected(controller, workerSessionId)
    expect(inbox).toHaveLength(1)
    expect(inbox[0]).toContain('加个暗色模式')
    expect(inbox[0]).toContain('msg-1')
    expect(inbox[0]).toContain('你是通用执行者')

    // --- 2. Fast Path: a follow-up with an explicit @reference --------------
    const decision = decideFastPath(`@${taskId} 再把按钮也改一下`, undefined, store)
    expect(decision.kind).toBe('fan-out')
    expect(decision.taskId).toBe(taskId)
    const fp = await handleFastPath(`@${taskId} 再把按钮也改一下`, undefined, deps)
    expect(fp).toBe('fan-out')

    // Observable: the follow-up reached the SAME worker session, was recorded
    // as an Input on the Task, and the Router model was never invoked for it.
    const followUps = injected(controller, workerSessionId).slice(1)
    expect(followUps).toEqual([`@${taskId} 再把按钮也改一下`])
    expect(store.getTask(taskId)!.inputs.map(i => i.content)).toContain(`@${taskId} 再把按钮也改一下`)
    expect(injected(controller, routerSessionId)).toHaveLength(0)
    expect(store.listDispositions().find(d => d.kind === 'fan-out' && d.taskId === taskId)).toBeDefined()

    // --- 3. Worker reports through the real worker_report tool -------------
    const workerDeps: ToolDeps = { ...deps, actingTaskId: taskId }
    const workerDefs = Object.fromEntries(makeWorkerTools(workerDeps).defs.map(d => [d.name, d]))
    const ack = await workerDefs.worker_ack!.execute({ taskId }, {} as never) as { acknowledged?: boolean }
    expect(ack.acknowledged).toBe(true)
    const reportOut = await workerDefs.worker_report!.execute(
      { taskId, kind: 'ready', summary: '暗色模式已完成，按钮也一并更新' },
      {} as never,
    ) as { reported?: boolean; refused?: boolean }
    expect(reportOut.refused).toBeFalsy()

    // Observable: the report is in the store, the Router session received
    // exactly ONE readable notice (not a JSON envelope — that text is
    // user-visible), and the slot was released.
    const stored = store.getTask(taskId)!.latestReport!
    expect(stored.kind).toBe('ready')
    expect(stored.summary).toContain('暗色模式')
    const routerInbox = injected(controller, routerSessionId)
    expect(routerInbox).toHaveLength(1)
    const notice = routerInbox[0]
    expect(notice).toContain(taskId)
    expect(notice).toContain('ready')
    expect(notice.startsWith('[Worker]')).toBe(true)
    // One line: the summary stays in the panel, not in the transcript.
    expect(notice.split('\n')).toHaveLength(1)
    expect(slots.runningCount()).toBe(0)

    // A second terminal report of the same kind does NOT re-notify the Router.
    await relay.submit(taskId, { kind: 'ready', summary: '重复里程碑', producedAt: Date.now() })
    expect(injected(controller, routerSessionId)).toHaveLength(1)

    // --- 4. The Router replies ---------------------------------------------
    // `router_reply` answers in its TOOL RESULT and injects nothing: injecting
    // an envelope made the Router answer its own message, so the user saw a
    // JSON blob followed by a redundant "done in 5s".
    const before = injected(controller, routerSessionId).length
    const reply = await routeDefs.router_reply!.execute(
      { taskId, purpose: 'result', text: '暗色模式已完成。' },
      {} as never,
    ) as { replied?: boolean; taskId?: string; purpose?: string }
    expect(reply.replied).toBe(true)
    expect(reply.taskId).toBe(taskId)
    expect(reply.purpose).toBe('result')
    // Nothing new reached the session's inbox.
    expect(injected(controller, routerSessionId)).toHaveLength(before)
  })

  it('slot exhaustion queues a task and the Fast Path wake starts it when a slot frees', async () => {
    const { ctx, controller } = makeCtx()
    const config = { ...cfg(), maxWorkers: 1 }
    const store = new TaskStore()
    const slots = new WorkerSlots(config.maxWorkers)
    const bridge = new SessionBridge(ctx)
    const workerManager = new WorkerManager({ ctx, store, slots, bridge, config })
    const routerSessionId = 'router-session'
    const relay = new ReportRelay(store, bridge, routerSessionId, workerManager)
    const deps: ToolDeps = { store, slots, bridge, relay, workerManager, routerSessionId, config, onError: (e) => { throw e } }

    const r = routeDecision({ sourceRef: 'm1', kind: 'accept', title: '任务一', type: 'general' }, store)
    await workerManager.launch(r.taskId!)
    const r2 = routeDecision({ sourceRef: 'm2', kind: 'accept', title: '任务二', type: 'general' }, store)
    await workerManager.launch(r2.taskId!)

    expect(store.getTask(r.taskId!)!.state).toBe('running')
    expect(store.getTask(r2.taskId!)!.state).toBe('pending')
    expect(workerManager.pendingCount()).toBe(1)

    // A Fast Path follow-up to the queued task must not be lost: it is queued
    // as a wake, and the recorded Input keeps it durable.
    const fp = await handleFastPath(`@${r2.taskId} 开工`, undefined, deps)
    expect(fp).toBe('fan-out')
    // MINOR fix: the task is BOTH queued (the launch found the pool full) and
    // woken (its Fast Path follow-up), but it is ONE task — `pendingCount()`
    // counts it once, and the wake drains FIRST when a slot frees.
    expect(slots.pendingCount()).toBe(1)

    // The first Worker reports ready -> complete() releases the slot and the
    // queued Task starts; the wake's follow-up lands in the fresh session.
    await relay.submit(r.taskId!, { kind: 'ready', summary: '完成', producedAt: Date.now() })
    // The drain launches the queued Task without being awaited, and resolving
    // its task directory now awaits the session cwd, so the fresh session
    // appears a few microtasks later.
    await vi.waitFor(() => {
      expect(store.getTask(r2.taskId!)!.assignments[0]?.workerSessionId).toBeDefined()
    })
    expect(store.getTask(r2.taskId!)!.state).toBe('running')
    const second = store.getTask(r2.taskId!)!.assignments[0].workerSessionId!
    // KNOWN GAP (reported, not redesigned): the wake's follow-up is recorded as
    // a durable Input on the Task, but the fresh Worker session only receives
    // the assignment — the wake payload itself is NOT re-delivered to it.
    expect(store.getTask(r2.taskId!)!.inputs.map(i => i.content)).toContain(`@${r2.taskId} 开工`)
    expect(injected(controller, second).join('\n')).not.toContain('开工')
    expect(injected(controller, second).join('\n')).toContain('任务二')
    expect(slots.runningCount()).toBe(1)
  })

  // CRITICAL #3: `complete()` and `sessionOf()` must agree on liveness. After a
  // terminal report the Worker's session is still ALIVE, so a follow-up
  // (the Fast Path / an attach) must be INJECTED into it — not merely
  // recorded as an Input while the delivery silently no-ops.
  it('a task that reported ready still receives a follow-up in its live session', async () => {
    const { ctx, controller } = makeCtx()
    const config = cfg()
    const store = new TaskStore()
    const slots = new WorkerSlots(config.maxWorkers)
    const bridge = new SessionBridge(ctx)
    const workerManager = new WorkerManager({ ctx, store, slots, bridge, config })
    const relay = new ReportRelay(store, bridge, 'router-session', workerManager)
    const deps: ToolDeps = {
      store, slots, bridge, relay, workerManager,
      routerSessionId: 'router-session', config, onError: (e) => { throw e },
    }

    const r = routeDecision({ sourceRef: 'm1', kind: 'accept', title: '任务一', type: 'general' }, store)
    await workerManager.launch(r.taskId!)
    const sessionId = store.getTask(r.taskId!)!.assignments[0].workerSessionId!

    // The Worker reports `ready`: complete() releases the slot but the session
    // is still alive.
    await relay.submit(r.taskId!, { kind: 'ready', summary: '完成', producedAt: Date.now() })
    expect(slots.runningCount()).toBe(0)

    // A follow-up to that task is delivered INTO the live session.
    const fp = await handleFastPath(`@${r.taskId} 再加一个开关`, undefined, deps)
    expect(fp).toBe('fan-out')
    expect(injected(controller, sessionId)).toContain(`@${r.taskId} 再加一个开关`)
  })

  it('a human-stopped task is never delivered to and never relaunched', async () => {    const { ctx, controller } = makeCtx()
    const config = cfg()
    const store = new TaskStore()
    const slots = new WorkerSlots(config.maxWorkers)
    const bridge = new SessionBridge(ctx)
    const workerManager = new WorkerManager({ ctx, store, slots, bridge, config })
    const relay = new ReportRelay(store, bridge, 'router-session', workerManager)
    const deps: ToolDeps = { store, slots, bridge, relay, workerManager, routerSessionId: 'router-session', config, onError: (e) => { throw e } }

    const r = routeDecision({ sourceRef: 'm1', kind: 'accept', title: 'x', type: 'general' }, store)
    await workerManager.launch(r.taskId!)
    const sessionId = store.getTask(r.taskId!)!.assignments[0].workerSessionId!

    workerManager.stop(r.taskId!, 'human')
    expect(store.getTask(r.taskId!)!.state).toBe('stopped')
    expect(store.getTask(r.taskId!)!.stoppedByHuman).toBe(true)
    expect(controller.cancel).toHaveBeenCalledTimes(1)
    expect(slots.runningCount()).toBe(0)

    expect(decideFastPath(`@${r.taskId} 继续`, undefined, store).kind).toBe('stopped')
    // The Fast Path classifies the target as stopped and delivers to nobody.
    expect(await handleFastPath(`@${r.taskId} 继续`, undefined, deps)).toBe('stopped')

    // A late report for the stopped Task is refused, not silently swallowed.
    await expect(
      relay.submit(r.taskId!, { kind: 'ready', summary: '太迟了', producedAt: Date.now() }),
    ).rejects.toThrow()
    expect(injected(controller, 'router-session')).toHaveLength(0)
    expect(injected(controller, sessionId)).toHaveLength(1) // only the assignment
  })
})
