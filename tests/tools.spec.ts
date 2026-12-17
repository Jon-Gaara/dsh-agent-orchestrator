import { describe, it, expect, vi } from 'vitest'
import { TaskStore } from '../src/core/store.ts'
import { WorkerSlots } from '../src/core/slots.ts'
import { makeRouterTools, handleFastPath } from '../src/host/router-tools.ts'
import { makeWorkerTools } from '../src/host/worker-tools.ts'
import type { ToolDeps } from '../src/host/router-tools.ts'
import { makeSnapshot } from '../src/host/remote.ts'
import type { PluginConfig } from '../src/config.ts'
import type { SessionBridge } from '../src/host/session-bridge.ts'
import type { WorkerManager } from '../src/host/worker-manager.ts'
import type { ReportRelay } from '../src/host/report-relay.ts'
import { isLosslessJson } from '../src/core/json.ts'

const cfg = (over: Partial<PluginConfig> = {}): PluginConfig => ({
  maxWorkers: 3,
  routerPreset: 'dsh-agent-orchestrator-router',
  workerPreset: 'dsh-agent-orchestrator-worker',
  roleMap: { general: { promptFragment: '', toolAllowList: [], modelTier: 'strong' } },
  retry: { baseMs: 5000, maxMs: 300000, attempts: 3 },
  watchdog: { enabled: false, sweepMs: 60000, silenceMs: 900000, queueRemindMs: 1800000, noResponseMs: 300000 },
  relay: { enabled: false, delaysMs: [1000, 5000, 30000, 300000], maxAttempts: 10 },
  ...over,
})

/** The deps bag the tools need, plus the fakes the tests assert on. */
interface TestDeps extends ToolDeps {
  bridge: SessionBridge & { inject: ReturnType<typeof vi.fn> }
  workerManager: WorkerManager & {
    launch: ReturnType<typeof vi.fn>
    deliver: ReturnType<typeof vi.fn>
    stop: ReturnType<typeof vi.fn>
    complete: ReturnType<typeof vi.fn>
  }
  relay: ReportRelay & { submit: ReturnType<typeof vi.fn> }
}

const makeTestDeps = (store: TaskStore, actingTaskId?: string): TestDeps => {
  const bridge = {
    inject: vi.fn(async () => {}),
    createWorkerSession: vi.fn(async () => 'worker-session'),
    cancel: vi.fn(),
    resolveAgent: vi.fn(async () => ({})),
  }
  const workerManager = {
    launch: vi.fn(async (taskId: string) => {
      // The real WorkerManager attaches the session synchronously inside
      // launch, before its first await; model that so the Fast Path's
      // "is a session live yet?" check sees it.
      const task = store.getTask(taskId)
      if (task) {
        const a = task.assignments[0]
        a.workerSessionId = `ws-${taskId}`
        a.state = 'running'
      }
    }),
    deliver: vi.fn(async () => {}),
    stop: vi.fn(),
    complete: vi.fn(),
  }
  const relay = {
    submit: vi.fn(async () => {}),
    // The tools clear a revived Task's terminal keys; a mock without this
    // crashed the attach path instead of failing the assertion.
    forgetTask: vi.fn(),
  }
  return {
    store,
    slots: new WorkerSlots(3),
    bridge: bridge as unknown as SessionBridge & { inject: ReturnType<typeof vi.fn> },
    relay: relay as unknown as ReportRelay & { submit: ReturnType<typeof vi.fn> },
    workerManager: workerManager as unknown as WorkerManager & { launch: ReturnType<typeof vi.fn> },
    routerSessionId: 'router-session',
    actingTaskId,
    config: cfg(),
    onSlowPath: vi.fn(),
  } as unknown as TestDeps
}

/** The tool definitions of one factory, keyed by name. */
const defsOf = (deps: ToolDeps, make: (d: ToolDeps) => { defs: any[] }) =>
  Object.fromEntries(make(deps).defs.map(d => [d.name, d]))

const exec = {} as never

describe('router_route', () => {
  it('accept creates a task and launches the worker; refused items do not abort the batch', async () => {
    const store = new TaskStore()
    const deps = makeTestDeps(store)
    const { router_route } = defsOf(deps, makeRouterTools)
    const out: any = await router_route.execute({ items: [
      { sourceRef: 'r1', kind: 'accept', title: '任务一', type: 'general' },
      { sourceRef: 'r2', kind: 'accept', routingNote: 'x '.repeat(31) },
      { sourceRef: 'r3', kind: 'ignore', reason: '闲聊' },
    ] }, exec)
    expect(out.results).toHaveLength(3)
    expect(out.results[0].decision).toBe('accepted')
    expect(out.results[0].taskId).toBe(store.listTasks()[0].id)
    expect(deps.workerManager.launch).toHaveBeenCalledWith(store.listTasks()[0].id)
    expect(out.results[1].refused).toBe(true)
    expect(out.results[1].reason).toMatch(/30 words/)
    expect(out.results[2].decision).toBe('ignored')
    expect(store.listTasks()).toHaveLength(1)
  })

  it('refuses a non-object item without aborting the batch', async () => {
    const store = new TaskStore()
    const deps = makeTestDeps(store)
    const { router_route } = defsOf(deps, makeRouterTools)
    const out: any = await router_route.execute({ items: [
      null,
      { sourceRef: 'r1', kind: 'accept', title: 'ok', type: 'general' },
    ] }, exec)
    expect(out.results).toHaveLength(2)
    expect(out.results[0].refused).toBe(true)
    expect(out.results[0].kind).toBe('ignore')
    expect(out.results[0].sourceRef).toBe('')
    expect(out.results[1].decision).toBe('accepted')
  })

  // Regression: the model routinely omits `sourceRef` (the old parameter schema
  // only said "array of objects", so it had no way to learn the field names).
  // The resulting results carried `sourceRef: undefined`, DSH rejected the whole
  // result as "not lossless JSON", and the model saw a generic tool failure with
  // an always-empty task list — for every argument combination.
  it('returns a lossless result even when the model omits sourceRef', async () => {
    const store = new TaskStore()
    const deps = makeTestDeps(store)
    const { router_route } = defsOf(deps, makeRouterTools)
    const out: any = await router_route.execute({ items: [
      { kind: 'ignore' },
      { sourceRef: 'r1', kind: 'ignore' },
    ] }, exec)
    expect(isLosslessJson(out)).toBe(true)
    expect(out.results).toHaveLength(2)
    // The omitted ref is reported as a refusal, never as a silent accept.
    expect(out.results[0].refused).toBe(true)
    expect(out.results[0].reason).toMatch(/sourceRef is required/)
    expect(out.results[1].decision).toBe('ignored')
  })

  it('rejects empty items array via zod validation', async () => {
    const store = new TaskStore()
    const deps = makeTestDeps(store)
    const { router_route } = defsOf(deps, makeRouterTools)
    await expect(router_route.execute({ items: [] }, exec)).rejects.toThrow()
  })

  it('attach DELIVERS the message to the worker that already owns a session', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    store.transition(t.id, 'ready', 'worker')
    const deps = makeTestDeps(store)
    const { router_route } = defsOf(deps, makeRouterTools)
    const out: any = await router_route.execute({ items: [
      { sourceRef: 'r2', kind: 'attach', targetTaskId: t.id, request: 'follow up' },
    ] }, exec)
    expect(out.results[0].decision).toBe('attached')
    expect(store.getTask(t.id)!.state).toBe('running')
    // `launch` is a no-op once a session exists, so dispatching it alone sent
    // nothing; the attach has to DELIVER.
    expect(deps.workerManager.deliver).toHaveBeenCalledWith(t.id, 'follow up')
  })

  it('attach falls back to launching when the task has no live session', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    store.transition(t.id, 'ready', 'worker')
    const deps = makeTestDeps(store)
    // No session to deliver into.
    ;(deps.workerManager as any).deliver = vi.fn(async () => { throw new Error('no session') })
    const { router_route } = defsOf(deps, makeRouterTools)
    await router_route.execute({ items: [
      { sourceRef: 'r2', kind: 'attach', targetTaskId: t.id, request: 'follow up' },
    ] }, exec)
    await vi.waitFor(() => { expect(deps.workerManager.launch).toHaveBeenCalledWith(t.id) })
  })

  it('handback origin blocks re-attach to the same task', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    const input = store.addInput(t.id, 'fan-out', 'the message')
    const { handback } = await import('../src/core/routing.ts')
    const result = handback(t.id, input.id, 'not for me', store)
    expect(result.requeue).toBe(true)
    const deps = makeTestDeps(store)
    const { router_route } = defsOf(deps, makeRouterTools)
    const out: any = await router_route.execute({ items: [
      { sourceRef: input.id, kind: 'attach', targetTaskId: t.id },
    ] }, exec)
    expect(out.results[0].refused).toBe(true)
    expect(out.results[0].reason).toMatch(/handback|origin/i)
    expect(deps.workerManager.launch).not.toHaveBeenCalled()
  })
})

describe('router_read', () => {
  it('a Worker cannot read another task', async () => {
    const store = new TaskStore()
    const a = store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const b = store.createTask({ text: 'b', ref: 'r2' }, 'general')
    const deps = makeTestDeps(store, a.id)
    const { router_read } = defsOf(deps, makeRouterTools)
    await expect(router_read.execute({ resource: 'task', id: b.id }, exec)).rejects.toThrow(/forbidden/)
  })

  it('a Worker can read its own task', async () => {
    const store = new TaskStore()
    const a = store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const deps = makeTestDeps(store, a.id)
    const { router_read } = defsOf(deps, makeRouterTools)
    const out: any = await router_read.execute({ resource: 'task', id: a.id }, exec)
    expect(out.task.id).toBe(a.id)
  })
})

describe('router_reply', () => {
  // `router_reply` answers in its TOOL RESULT and injects NOTHING. Injecting an
  // envelope made the Router answer its own message, so a real session showed
  // the user a JSON blob followed by a redundant "done in 5s".
  it('answers in the tool result without injecting into the session', async () => {
    const store = new TaskStore()
    const deps = makeTestDeps(store)
    const { router_reply } = defsOf(deps, makeRouterTools)
    const out: any = await router_reply.execute({ purpose: 'answer', text: 'here is the answer' }, exec)
    expect(out.replied).toBe(true)
    expect(out.purpose).toBe('answer')
    expect(deps.bridge.inject).not.toHaveBeenCalled()
  })

  it('passes humanAction through as structured question', async () => {
    const store = new TaskStore()
    const task = store.createTask({ text: 'x', ref: 'r-env' }, 'general')
    const deps = makeTestDeps(store)
    const { router_reply } = defsOf(deps, makeRouterTools)
    // `attention` names the Task it is about (spec §9.1).
    const out: any = await router_reply.execute({
      taskId: task.id,
      purpose: 'attention',
      text: 'need input',
      humanAction: { question: 'which env?', options: ['staging', 'prod'] },
    }, exec)
    expect(out.humanAction.question).toBe('which env?')
  })

  it('returns the structured question without injecting anything', async () => {
    const store = new TaskStore()
    const task = store.createTask({ text: 'x', ref: 'r-env2' }, 'general')
    const deps = makeTestDeps(store)
    const { router_reply } = defsOf(deps, makeRouterTools)
    const out: any = await router_reply.execute({
      taskId: task.id,
      purpose: 'attention',
      text: 'need input',
      humanAction: { question: 'which env?', options: ['staging', 'prod'] },
    }, exec)
    expect(deps.bridge.inject).not.toHaveBeenCalled()
    expect(out).toMatchObject({
      replied: true,
      purpose: 'attention',
      taskId: task.id,
      humanAction: { question: 'which env?', options: ['staging', 'prod'] },
    })
  })

  it('omits humanAction from the result for a plain answer', async () => {
    const store = new TaskStore()
    const deps = makeTestDeps(store)
    const { router_reply } = defsOf(deps, makeRouterTools)
    const out: any = await router_reply.execute({ purpose: 'answer', text: 'here is the answer' }, exec)
    expect(out).toEqual({ replied: true, purpose: 'answer' })
    expect(deps.bridge.inject).not.toHaveBeenCalled()
  })

  // CRITICAL #1: the Router session id is learned at `agent/created` time, so
  // the tool dep must be a READER. A frozen '' made every reply throw inside
  // SessionBridge ("sessionId must be a non-empty string").
  it('refuses before the Router is identified and answers after', async () => {
    const store = new TaskStore()
    let routerSessionId = ''
    const deps = { ...makeTestDeps(store), routerSessionId: () => routerSessionId }
    const { router_reply } = defsOf(deps, makeRouterTools)
    // Before identification: refuse cleanly instead of replying into nothing.
    const early: any = await router_reply.execute({ purpose: 'answer', text: 'too early' }, exec)
    expect(early.replied).toBe(false)
    expect(early.refused).toBe(true)
    // The session is identified later; the reply is accepted.
    routerSessionId = 'router-42'
    const late: any = await router_reply.execute({ purpose: 'answer', text: 'now it works' }, exec)
    expect(late.replied).toBe(true)
    expect(deps.bridge.inject).not.toHaveBeenCalled()
  })
})

describe('worker tools are scoped to their own task', () => {
  it('worker_ack refuses a foreign task and leaves its assignment untouched', async () => {
    const store = new TaskStore()
    const mine = store.createTask({ text: 'mine', ref: 'r1' }, 'general')
    const other = store.createTask({ text: 'other', ref: 'r2' }, 'general')
    // `pending` is the state a fresh Task is created in, so `other` needs no
    // transition: the assertion is that the foreign ack does NOT start it.
    const deps = makeTestDeps(store, mine.id)
    const { worker_ack } = defsOf(deps, makeWorkerTools)
    const out: any = await worker_ack.execute({ taskId: other.id }, exec)
    expect(out.refused).toBe(true)
    expect(out.reason).toMatch(/forbidden/)
    // The foreign task's assignment was NOT started by this Worker.
    expect(store.getTask(other.id)!.assignments[0].state).toBe('pending')
    // And its own task still works.
    await worker_ack.execute({ taskId: mine.id }, exec)
    expect(store.getTask(mine.id)!.assignments[0].state).toBe('running')
  })

  it('worker_report refuses a foreign task without recording a report', async () => {
    const store = new TaskStore()
    const mine = store.createTask({ text: 'mine', ref: 'r1' }, 'general')
    const other = store.createTask({ text: 'other', ref: 'r2' }, 'general')
    store.transition(other.id, 'running', 'router')
    const deps = makeTestDeps(store, mine.id)
    const { worker_report } = defsOf(deps, makeWorkerTools)
    const out: any = await worker_report.execute({ taskId: other.id, kind: 'ready', summary: 'stolen' }, exec)
    expect(out.refused).toBe(true)
    expect(out.reason).toMatch(/forbidden/)
    expect(store.getTask(other.id)!.latestReport).toBeUndefined()
    expect(deps.relay.submit).not.toHaveBeenCalled()
    // Its own task still reports.
    store.transition(mine.id, 'running', 'router')
    await worker_report.execute({ taskId: mine.id, kind: 'ready', summary: 'done' }, exec)
    expect(deps.relay.submit).toHaveBeenCalledWith(mine.id, expect.objectContaining({ kind: 'ready' }))
  })

  it('worker_handback refuses a foreign task without requeueing it', async () => {
    const store = new TaskStore()
    const mine = store.createTask({ text: 'mine', ref: 'r1' }, 'general')
    const other = store.createTask({ text: 'other', ref: 'r2' }, 'general')
    store.transition(other.id, 'running', 'router')
    const input = store.addInput(other.id, 'fan-out', 'the message')
    const onSlowPath = vi.fn()
    const deps = { ...makeTestDeps(store, mine.id), onSlowPath }
    const { worker_handback } = defsOf(deps, makeWorkerTools)
    const out: any = await worker_handback.execute({ taskId: other.id, inputId: input.id, reason: 'wrong task' }, exec)
    expect(out.refused).toBe(true)
    expect(out.reason).toMatch(/forbidden/)
    expect(onSlowPath).not.toHaveBeenCalled()
    // No handback disposition was recorded for the foreign task. (The `accept`
    // disposition comes from createTask itself, so filter to the handback kinds.)
    const kinds = store.listDispositions().map(d => d.kind)
    expect(kinds).not.toContain('handback')
    expect(kinds).not.toContain('handback-origin')
  })

  // IMPORTANT #4: the acting task is derived from the TOOL RUN CONTEXT (the
  // calling session), because the plugin's deps are built once, globally — a
  // static `actingTaskId` could never identify the caller, so the scoping
  // check never fired and any Worker could act on any Task.
  it('derives the acting task from the calling session in the run context', async () => {
    const store = new TaskStore()
    const mine = store.createTask({ text: 'mine', ref: 'r1' }, 'general')
    const other = store.createTask({ text: 'other', ref: 'r2' }, 'general')
    // The Worker's session id is recorded on its assignment.
    store.getTask(mine.id)!.assignments[0].workerSessionId = 'ws-mine'
    // No static `actingTaskId` at all: the context is the only source.
    const deps = makeTestDeps(store)
    const { worker_ack } = defsOf(deps, makeWorkerTools)
    const ctx = (sessionId: string) => ({ agent: { session: { id: sessionId } } })
    // The Worker session acts on its OWN task: allowed.
    const own: any = await worker_ack.execute({ taskId: mine.id }, ctx('ws-mine') as never)
    expect(own.refused).toBeUndefined()
    expect(store.getTask(mine.id)!.assignments[0].state).toBe('running')
    // The same Worker session acting on ANOTHER task: refused.
    const foreign: any = await worker_ack.execute({ taskId: other.id }, ctx('ws-mine') as never)
    expect(foreign.refused).toBe(true)
    expect(foreign.reason).toMatch(/forbidden/)
    expect(store.getTask(other.id)!.assignments[0].state).toBe('pending')
  })

  it('router_read scopes to the calling session task from the run context', async () => {
    const store = new TaskStore()
    const mine = store.createTask({ text: 'mine', ref: 'r1' }, 'general')
    const other = store.createTask({ text: 'other', ref: 'r2' }, 'general')
    store.getTask(mine.id)!.assignments[0].workerSessionId = 'ws-mine'
    const deps = makeTestDeps(store)
    const { router_read } = defsOf(deps, makeRouterTools)
    const ctx = { agent: { session: { id: 'ws-mine' } } } as never
    await expect(router_read.execute({ resource: 'task', id: other.id }, ctx)).rejects.toThrow(/forbidden/)
    const out: any = await router_read.execute({ resource: 'task', id: mine.id }, ctx)
    expect(out.task.id).toBe(mine.id)
  })
})

describe('worker tools', () => {
  it('worker_ack marks the assignment running', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    const deps = makeTestDeps(store, t.id)
    const { worker_ack } = defsOf(deps, makeWorkerTools)
    await worker_ack.execute({ taskId: t.id }, exec)
    expect(store.getTask(t.id)!.assignments[0].state).toBe('running')
  })

  it('worker_report after a terminal task is refused', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'stopped', 'human')
    const deps = makeTestDeps(store, t.id)
    const { worker_report } = defsOf(deps, makeWorkerTools)
    await expect(worker_report.execute({ taskId: t.id, kind: 'ready', summary: 'done' }, exec)).rejects.toThrow(/terminal/)
    expect(deps.relay.submit).not.toHaveBeenCalled()
  })

  it('worker_report kind waiting without attention is refused', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    const deps = makeTestDeps(store, t.id)
    const { worker_report } = defsOf(deps, makeWorkerTools)
    await expect(worker_report.execute({ taskId: t.id, kind: 'waiting', summary: 'need input' }, exec)).rejects.toThrow(/attention/)
  })

  it('worker_report submits a valid report via relay', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    const deps = makeTestDeps(store, t.id)
    const { worker_report } = defsOf(deps, makeWorkerTools)
    await worker_report.execute({ taskId: t.id, kind: 'ready', summary: 'done' }, exec)
    expect(deps.relay.submit).toHaveBeenCalledWith(t.id, expect.objectContaining({ kind: 'ready', summary: 'done' }))
  })

  it('worker_report validates actionNeeded.required=true requires non-empty text', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    const deps = makeTestDeps(store, t.id)
    const { worker_report } = defsOf(deps, makeWorkerTools)
    await expect(
      worker_report.execute({
        taskId: t.id,
        kind: 'ready',
        summary: 'done',
        align: { actionNeeded: { required: true, text: '   ' } },
      }, exec),
    ).rejects.toThrow(/actionNeeded\.text/)
    expect(deps.relay.submit).not.toHaveBeenCalled()
  })

  it('worker_report truncates oversized headline/align fields and returns trimmedFields without failing', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    const deps = makeTestDeps(store, t.id)
    const { worker_report } = defsOf(deps, makeWorkerTools)
    const res: any = await worker_report.execute({
      taskId: t.id,
      kind: 'ready',
      summary: 'done',
      headline: 'H'.repeat(150),
      align: {
        goal: 'G'.repeat(140),
        status: 'S'.repeat(250),
        approach: ['A1', 'A2', 'A3', 'A4'],
        verification: 'V'.repeat(220),
        actionNeeded: { required: true, text: 'T'.repeat(250) },
      },
    }, exec)
    expect(res.submitted).toBe(true)
    expect(res.trimmedFields).toEqual([
      'headline',
      'align.goal',
      'align.status',
      'align.approach',
      'align.verification',
      'align.actionNeeded.text',
    ])
    const submittedReport = vi.mocked(deps.relay.submit).mock.calls[0][1] as any
    expect(submittedReport.headline).toHaveLength(120)
    expect(submittedReport.align.goal).toHaveLength(120)
    expect(submittedReport.align.status).toHaveLength(200)
    expect(submittedReport.align.approach).toHaveLength(3)
    expect(submittedReport.align.verification).toHaveLength(200)
    expect(submittedReport.align.actionNeeded.text).toHaveLength(200)
    expect(submittedReport.trimmedFields).toEqual(res.trimmedFields)
  })

  it('worker_handback requeues to slow path and never re-attaches to origin', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    const input = store.addInput(t.id, 'fan-out', 'the message')
    const onSlowPath = vi.fn()
    const deps = { ...makeTestDeps(store, t.id), onSlowPath }
    const { worker_handback } = defsOf(deps, makeWorkerTools)
    const out: any = await worker_handback.execute({ taskId: t.id, inputId: input.id, reason: 'wrong task' }, exec)
    expect(out.requeue).toBe(true)
    expect(out.originTaskId).toBe(t.id)
    expect(onSlowPath).toHaveBeenCalledWith('the message', input.id)
  })
})

describe('Fast Path delivery', () => {
  it('delivers + records fan-out disposition and calls NO router tool', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    const deps = makeTestDeps(store)
    const result = await handleFastPath(`@${t.id} please continue`, undefined, deps)
    expect(result).toBe('fan-out')
    expect(deps.workerManager.deliver).toHaveBeenCalledWith(t.id, `@${t.id} please continue`)
    const fanout = store.listDispositions().find(d => d.kind === 'fan-out')
    expect(fanout).toBeDefined()
    expect(fanout!.taskId).toBe(t.id)
  })

  it('does not deliver to a human-stopped task', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'stopped', 'human')
    const deps = makeTestDeps(store)
    const result = await handleFastPath(`@${t.id} hi`, undefined, deps)
    expect(result).toBe('stopped')
    expect(deps.workerManager.deliver).not.toHaveBeenCalled()
  })

  it('falls through to slow path when no reference', async () => {
    const store = new TaskStore()
    const deps = makeTestDeps(store)
    const result = await handleFastPath('just a message', undefined, deps)
    expect(result).toBe('slow')
    expect(deps.workerManager.deliver).not.toHaveBeenCalled()
  })

  it('uses panel-selected task when no explicit reference', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    const deps = makeTestDeps(store)
    const result = await handleFastPath('continue this', t.id, deps)
    expect(result).toBe('fan-out')
    expect(deps.workerManager.deliver).toHaveBeenCalledWith(t.id, 'continue this')
  })

  it('queues a wake instead of dropping the message when every slot is taken', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    const deps = makeTestDeps(store)
    // A launch that only queues the task (pool full) leaves no live session.
    vi.mocked(deps.workerManager.launch).mockImplementation(async () => {})
    const result = await handleFastPath(`@${t.id} still here`, undefined, deps)
    expect(result).toBe('fan-out')
    // Not delivered (nowhere to deliver to), not lost: queued as a wake.
    expect(deps.workerManager.deliver).not.toHaveBeenCalled()
    expect(deps.slots.pendingCount()).toBe(1)
    // And still recorded durably, so a later accept is idempotent.
    expect(store.listDispositions().find(d => d.kind === 'fan-out')?.taskId).toBe(t.id)
  })

  // IMPORTANT #6: one message → exactly ONE Input row. Before the fix the
  // live-session branch called `deliver` (which record an Input) AND
  // `recordFanOut` (a second Input), so `worker_handback` could hand back one
  // row while its twin stayed behind. `deliver` now injects ONLY — the mock
  // mirrors that contract — and `recordFanOut` is the single Input writer.
  it('records exactly one input row per Fast Path message', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    const deps = makeTestDeps(store)
    // deliver injects only (the real contract); it must not record an Input.
    vi.mocked(deps.workerManager.deliver).mockImplementation(async () => {})
    await handleFastPath(`@${t.id} once`, undefined, deps)
    const inputs = store.getTask(t.id)!.inputs
    expect(inputs).toHaveLength(1)
    expect(inputs[0].content).toBe(`@${t.id} once`)
    // The Disposition row is still written (accept idempotency).
    expect(store.listDispositions().find(d => d.kind === 'fan-out')?.taskId).toBe(t.id)
  })
})

describe('makeSnapshot', () => {
  it('produces the panel snapshot with needsHuman derivation', () => {
    const store = new TaskStore()
    const a = store.createTask({ text: 'a', ref: 'r1' }, 'general')
    const b = store.createTask({ text: 'b', ref: 'r2' }, 'general')
    store.transition(a.id, 'running', 'router')
    store.transition(a.id, 'waiting', 'worker')
    store.setReport(a.id, { kind: 'waiting', summary: 'need input', attention: { question: 'q' }, producedAt: 1 })
    store.transition(b.id, 'running', 'router')
    store.transition(b.id, 'blocked', 'worker')
    const snap = makeSnapshot(store, cfg())
    expect(snap.running).toBe(0)
    expect(snap.maxWorkers).toBe(3)
    expect(snap.needsHuman).toBe(2)
    const pa = snap.tasks.find(t => t.id === a.id)!
    expect(pa.needsHuman).toBe(true)
    expect(pa.state).toBe('waiting')
    expect(pa.elapsedMs).toBeGreaterThanOrEqual(0)
  })

  it('truncates summary to 600 chars', () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    store.setReport(t.id, { kind: 'progress', summary: 'a'.repeat(800), producedAt: 1 })
    const snap = makeSnapshot(store, cfg())
    const pt = snap.tasks.find(t2 => t2.id === t.id)!
    expect(pt.summary).toHaveLength(600)
    expect(pt.truncated).toBe(true)
  })

  it('workerSessionId comes from assignments[0]', () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.getTask(t.id)!.assignments[0].workerSessionId = 'ws-1'
    const snap = makeSnapshot(store, cfg())
    expect(snap.tasks.find(t2 => t2.id === t.id)!.workerSessionId).toBe('ws-1')
  })

  // IMPORTANT #8: the live slot counters are supplied by the entry, not
  // hardcoded to 0.
  it('merges the live slot counters into the snapshot', () => {
    const store = new TaskStore()
    const snap = makeSnapshot(store, cfg(), () => ({ running: 2, queued: 3 }))
    expect(snap.running).toBe(2)
    expect(snap.queued).toBe(3)
    expect(snap.maxWorkers).toBe(3)
    // Absent supplier: genuine zeros, never fabricated numbers.
    const plain = makeSnapshot(store, cfg())
    expect(plain.running).toBe(0)
    expect(plain.queued).toBe(0)
  })
})

describe('router stop', () => {
  // A Router stop used to only transition the Task, leaving the Worker session
  // running and its slot held. Enough stops emptied the pool, and the stopped
  // Task was never swept because the Watchdog only scans running work.
  it('hands the stop to WorkerManager so the session is cancelled and the slot freed', async () => {
    const store = new TaskStore()
    const task = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(task.id, 'running', 'router')
    const deps = makeTestDeps(store)
    const route = defsOf(deps, makeRouterTools)['router_route']

    await route.execute(
      { items: [{ sourceRef: 'r-stop', kind: 'stop', targetTaskId: task.id }] },
      exec,
    )

    expect(store.getTask(task.id)!.state).toBe('stopped')
    // The transition alone is not a stop: the manager must cancel and release.
    expect(deps.workerManager.stop).toHaveBeenCalledWith(task.id, 'router')
  })
})

describe('caller scope is fail-closed', () => {
  // A review reproduced this on the live code: removing a Task unlinks its
  // Worker session, and the still-running Worker could then submit a report for
  // ANY taskId (rewriting another Task's state) and read the whole task list.
  // The old check was `acting === undefined || acting === taskId` — fail-open.
  it('refuses an unidentifiable caller instead of letting it act on any task', async () => {
    const store = new TaskStore()
    const victim = store.createTask({ text: 'victim', ref: 'r-victim' }, 'general')
    const defs = defsOf(makeTestDeps(store), makeWorkerTools)
    const exec2 = { agent: { session: { id: 'session-orphaned' } } } as never

    const report = await defs.worker_report.execute(
      { taskId: victim.id, kind: 'ready', summary: 'hijacked' },
      exec2,
    ) as { refused?: boolean }

    expect(report.refused).toBe(true)
    expect(store.getTask(victim.id)!.latestReport).toBeUndefined()
  })

  it('refuses a non-Router caller that serves no task from reading every task', async () => {
    const store = new TaskStore()
    store.createTask({ text: 'a', ref: 'r-a' }, 'general')
    const defs = defsOf(makeTestDeps(store), makeRouterTools)
    const exec2 = { agent: { session: { id: 'session-unknown' } } } as never

    await expect(defs.router_read.execute({ resource: 'tasks' }, exec2)).rejects.toThrow(/forbidden/i)
  })

  it('still lets the Router read everything', async () => {
    const store = new TaskStore()
    store.createTask({ text: 'a', ref: 'r-a' }, 'general')
    const defs = defsOf(makeTestDeps(store), makeRouterTools)
    const exec2 = { agent: { session: { id: 'router-session' } } } as never

    const result = await defs.router_read.execute({ resource: 'tasks' }, exec2) as { tasks: unknown[] }
    expect(result.tasks).toHaveLength(1)
  })
})

describe('router_reply task anchoring (spec §9.1)', () => {
  // A question nobody can attach to a Task cannot be acted on from the panel.
  it('refuses an attention reply with no taskId', async () => {
    const store = new TaskStore()
    const defs = defsOf(makeTestDeps(store), makeRouterTools)
    const result = await defs.router_reply.execute(
      { purpose: 'attention', text: '用哪个配色？' }, exec) as { refused?: boolean; reason?: string }
    expect(result.refused).toBe(true)
    expect(result.reason).toMatch(/requires taskId/)
  })

  it('refuses a reply that names a task that does not exist', async () => {
    const store = new TaskStore()
    const defs = defsOf(makeTestDeps(store), makeRouterTools)
    const result = await defs.router_reply.execute(
      { taskId: 'task-nope', purpose: 'answer', text: '好' }, exec) as { refused?: boolean }
    expect(result.refused).toBe(true)
  })

  it('carries taskId in the result (no envelope is injected)', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r-reply' }, 'general')
    const deps = makeTestDeps(store)
    const defs = defsOf(deps, makeRouterTools)

    const result = await defs.router_reply.execute(
      { taskId: t.id, purpose: 'attention', text: '用哪个配色？', humanAction: { question: '配色？' } },
      exec,
    ) as { replied?: boolean; taskId?: string; purpose?: string; humanAction?: { question?: string } }

    expect(result.replied).toBe(true)
    expect(result.taskId).toBe(t.id)
    expect(result.purpose).toBe('attention')
    expect(result.humanAction?.question).toBe('配色？')
    expect(deps.bridge.inject).not.toHaveBeenCalled()
  })

  it('still accepts a reply with no task (acknowledgement of a batch)', async () => {
    const store = new TaskStore()
    const defs = defsOf(makeTestDeps(store), makeRouterTools)
    const result = await defs.router_reply.execute(
      { purpose: 'acknowledgement', text: '收到' }, exec) as { replied?: boolean }
    expect(result.replied).toBe(true)
  })
})

describe('a revived task must be able to report again', () => {
  // A terminal key is `taskId:kind` and lives forever. A revived Task finishes a
  // SECOND time, so the old key matched and the new `ready` was stored but never
  // announced — the follow-up looked like it vanished.
  it('clears the terminal keys when a follow-up revives the task', async () => {
    const store = new TaskStore()
    const deps = makeTestDeps(store)
    const t = store.createTask({ text: 'x', ref: 'r-revive' }, 'general')
    store.transition(t.id, 'running', 'router')
    store.setReport(t.id, { kind: 'ready', summary: 'first run', producedAt: 1 })
    expect(store.getTask(t.id)!.state).toBe('ready')

    const { handleFastPath } = await import('../src/index.ts')
    await handleFastPath('再补一句', t.id, deps as never)

    expect(store.getTask(t.id)!.state).toBe('running')
    expect(deps.relay.forgetTask).toHaveBeenCalledWith(t.id)
  })
})

describe('Fast Path with a coordinator', () => {
  // The Fast Path used to borrow the +1 human slot, deliver, and release it in
  // `finally` — so a revived Worker ran WITHOUT holding a slot. The coordinator
  // borrows and KEEPS it until the Task reports again, which is what makes the
  // strict accounting apply to both paths instead of only Slow Path.
  it('delegates the delivery to coordinator.attach', async () => {
    const store = new TaskStore()
    const deps = makeTestDeps(store)
    const attach = vi.fn(async () => ({ attached: true, delivery: 'delivered' as const }))
    ;(deps as any).coordinator = { attach, forgetTask: vi.fn(), stop: vi.fn() }
    const t = store.createTask({ text: 'x', ref: 'r-fp' }, 'general')
    store.transition(t.id, 'running', 'router')

    const { handleFastPath } = await import('../src/index.ts')
    const out = await handleFastPath('再补一句', t.id, deps as never, 'router-1')

    expect(out).toBe('fan-out')
    expect(attach).toHaveBeenCalledWith(expect.objectContaining({
      taskId: t.id,
      content: '再补一句',
      via: 'fast-path',
      routerSessionId: 'router-1',
    }))
    // The Input belongs to the coordinator; the Fast Path only records the
    // Disposition (which is what makes a later accept idempotent).
    expect(store.listDispositions().some((d) => d.taskId === t.id)).toBe(true)
  })
})
