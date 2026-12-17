import { describe, it, expect, vi } from 'vitest'
import { join } from 'node:path'
import { TaskStore } from '../src/core/store.ts'
import { restoreStoreWithKv } from '../src/core/store-domain.ts'
import { routeDecision, handback } from '../src/core/routing.ts'
import { buildApprovalPreview, redactString } from '../src/core/approval-preview.ts'
import { debugLog } from '../src/core/debug.ts'
import { ReportRelay } from '../src/host/report-relay.ts'
import { Watchdog } from '../src/host/watchdog.ts'
import { WorkerSlots } from '../src/core/slots.ts'
import { WorkerManager } from '../src/host/worker-manager.ts'
import { SessionBridge } from '../src/host/session-bridge.ts'
import { TaskCoordinator } from '../src/host/task-coordinator.ts'
import { RouterRegistry } from '../src/host/router-registry.ts'
import { resolveRelativePaths } from '../src/host/tool-path-guard.ts'
import { readStoredSessionTitle } from '../src/host/session-index.ts'
import { createAgentClassifier } from '../src/host/agent-classifier.ts'
import { installApprovalBridge } from '../src/host/approval-bridge.ts'
import { makeWorkerTools } from '../src/host/worker-tools.ts'
import { TurnReportWatch } from '../src/host/turn-report-watch.ts'
import { ReviewManager } from '../src/host/review-manager.ts'
import { makeReviewReportTool } from '../src/host/review-tools.ts'
import { registerRemote } from '../src/host/remote.ts'
import { PANEL_CSS } from '../src/client/styles.ts'
import * as plugin from '../src/index.ts'
import { makeTestCtx, mapKv, testCfg } from './fake-ctx.ts'

describe('High-priority review fixes regression suite', () => {
  it('#1 store-domain: synchronous throw in kv.set does not permanently lock flush queue', async () => {
    let calls = 0
    const persisted: string[] = []
    const kv = {
      get: () => undefined,
      set: (_k: string, v: unknown) => {
        calls++
        if (calls === 1) throw new Error('sync disk full')
        persisted.push(String(v))
        return Promise.resolve()
      },
    }
    const { store } = await restoreStoreWithKv({} as never, kv)
    store.onPersistError(() => {})
    const t = store.createTask({ text: 'first', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    await new Promise((r) => setTimeout(r, 10))
    expect(store.lastPersistError).toBeInstanceOf(Error)

    store.transition(t.id, 'ready', 'worker')
    await new Promise((r) => setTimeout(r, 10))
    expect(store.lastPersistError).toBeUndefined()
    expect(persisted).toHaveLength(1)
    expect(JSON.parse(persisted[0]!).tasks[0].state).toBe('ready')
  })

  it('#2 report-relay: blocks concurrent in-flight flush and cancels pending retries on forgetTask', async () => {
    const store = new TaskStore()
    let resolveInject!: () => void
    const inject = vi.fn(() => new Promise<void>((r) => { resolveInject = r }))
    const relay = new ReportRelay(store, { inject } as never, 'router-1', undefined, {
      enabled: true,
      delaysMs: [100],
      maxAttempts: 3,
      schedule: () => () => {},
    })
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    const p1 = relay.notify(t.id, { kind: 'ready', summary: 'done', producedAt: 1 }, 'router-1', false)
    // Concurrent flushForRouter while inject is still in flight must NOT call inject a second time.
    relay.flushForRouter('router-1')
    expect(inject).toHaveBeenCalledTimes(1)
    resolveInject()
    await p1

    // Reviving while an old terminal notification is pending must cancel old retries so new ready announces.
    const inject2 = vi.fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce(undefined)
    const relay2 = new ReportRelay(store, { inject: inject2 } as never, 'router-1', undefined, {
      enabled: true,
      delaysMs: [100],
      maxAttempts: 3,
      schedule: () => () => {},
    })
    await relay2.notify(t.id, { kind: 'ready', summary: 'run1', producedAt: 2 }, 'router-1', false)
    expect(relay2.pendingCount).toBe(1)
    relay2.forgetTask(t.id)
    expect(relay2.pendingCount).toBe(0)
    await relay2.notify(t.id, { kind: 'ready', summary: 'run2', producedAt: 3 }, 'router-1', false)
    expect(inject2).toHaveBeenCalledTimes(2)
  })

  it('#3 watchdog + task-coordinator: orphaned task frees slot and attach after watchdog delivers follow-up', async () => {
    const fake = makeTestCtx()
    let sessSeq = 0
    ;(fake.ctx as any).sessionController.create = vi.fn(async () => ({ sessionId: `w-sess-${++sessSeq}` }))
    const store = new TaskStore()
    const slots = new WorkerSlots(1)
    const bridge = new SessionBridge(fake.ctx)
    const cfg = testCfg({ maxWorkers: 1 })
    const workerManager = new WorkerManager({ ctx: fake.ctx, store, slots, bridge, config: cfg })
    const registry = new RouterRegistry()
    registry.register('router-1')
    const relay = new ReportRelay(store, bridge, () => 'router-1', workerManager)
    const coordinator = new TaskCoordinator({ store, routerRegistry: registry, workerManager, relay })

    // 1. Orphaned task holds slot -> watchdog frees it
    const orphan = store.createTask({ text: 'orphan', ref: 'r-o' }, 'general')
    expect(slots.tryAcquire('launch')).toBe('normal')
    ;(workerManager as any).held.set(orphan.id, 'normal')
    store.transition(orphan.id, 'running', 'router')
    const now = Date.now() + 1_000_000
    const wd = new Watchdog(
      { store, bridge, workerManager, now: () => now },
      { enabled: true, sweepMs: 60_000, silenceMs: 60_000, queueRemindMs: 1_800_000, noResponseMs: 60_000 },
    )
    wd.sweep()
    expect(slots.runningCount()).toBe(0)

    // 2. Silenced task with ended assignment -> attach relaunches AND delivers follow-up content!
    const t = store.createTask({ text: 'initial', ref: 'r-t' }, 'general', undefined, 'router-1')
    await workerManager.launch(t.id)
    store.endAssignment(t.id)
    workerManager.complete(t.id)
    store.setReport(t.id, { kind: 'blocked', summary: 'silenced', producedAt: 1 }, 'watchdog')

    const res = await coordinator.attach({
      taskId: t.id,
      content: '请改用方案 B 继续',
      sourceRef: 'r-followup',
      via: 'fast-path',
      routerSessionId: 'router-1',
    })
    expect(res.attached).toBe(true)
    expect(res.delivery).toBe('delivered')
    const prompts = (fake.ctx as any).sessionController.prompt.mock.calls.map((c: any[]) => c[0].content[0].text)
    expect(prompts.some((txt: string) => txt.includes('请改用方案 B 继续'))).toBe(true)
  })

  it('#4 review-manager: submitReport releases slot on store error and turn-stopping cancels session', async () => {
    const fake = makeTestCtx()
    ;(fake.ctx as any).sessionController.create = vi.fn(async () => ({ sessionId: 'rev-1' }))
    const store = new TaskStore()
    const slots = new WorkerSlots(1)
    const bridge = new SessionBridge(fake.ctx)
    const rm = new ReviewManager({
      ctx: fake.ctx,
      store,
      slots,
      bridge,
      config: testCfg({ review: { requireHeterogeneous: false } }),
      workDirs: new Map(),
      onError: () => {},
    })
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    store.setReport(t.id, { kind: 'ready', summary: 'done', producedAt: 1 })
    await rm.startReview(t.id)
    await rm.whenIdle()
    expect(slots.runningCount()).toBe(1)

    // Turn-stopping x2 cancels session and frees slot
    expect(rm.onTurnStopping('rev-1')).toBe('asked')
    expect(rm.onTurnStopping('rev-1')).toBe('failed')
    expect((fake.ctx as any).sessionController.cancel).toHaveBeenCalledWith({ sessionId: 'rev-1' })
    expect(slots.runningCount()).toBe(0)

    // submitReport releases slot even if setReview throws
    await rm.startReview(t.id)
    await rm.whenIdle()
    expect(slots.runningCount()).toBe(1)
    vi.spyOn(store, 'setReview').mockImplementationOnce(() => { throw new Error('persist boom') })
    await expect(rm.submitReport('rev-1', { verdict: 'passed', summary: 'ok' })).rejects.toThrow('persist boom')
    expect(slots.runningCount()).toBe(0)
  })

  it('#5 tool-path-guard: blocks relative path traversal and guards copy/move keys', () => {
    const root = join(process.cwd(), 'ws', 'tasks', 'task-1')
    expect(() => resolveRelativePaths({ path: '../other-task/secret.txt' }, root)).toThrow(/escapes/)
    expect(() => resolveRelativePaths({ destination: '../../outside.txt' }, root)).toThrow(/escapes/)
    expect(resolveRelativePaths({ source: 'a.txt', destination: 'sub/b.txt' }, root)).toEqual({
      source: join(root, 'a.txt'),
      destination: join(root, 'sub', 'b.txt'),
    })
  })

  it('#6 session-index: rejects traversal sessionIds in readStoredSessionTitle', () => {
    expect(readStoredSessionTitle('../../package')).toBeUndefined()
    expect(readStoredSessionTitle('a/b')).toBeUndefined()
    expect(readStoredSessionTitle('a\\b')).toBeUndefined()
  })

  it('#7 agent-classifier: updates masks on preset switch and disposes allow/pathGuard on worker->reviewer', () => {
    const presets = new Map<string, string>([['s1', 'dsh-agent-orchestrator-worker']])
    const fake = makeTestCtx({ presets })
    const cfg = testCfg({
      roleMap: {
        research: { promptFragment: 'r', toolAllowList: ['read'], modelTier: 'strong' },
      },
    })
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'research')
    t.assignments[0]!.workerSessionId = 's1'
    const registry = new RouterRegistry()
    const workDirs = new Map<string, string>([[t.id, process.cwd()]])
    const disposeAllow = vi.fn()
    const disposeGuard = vi.fn()
    const scope = fake.agentCtxFor('s1')
    scope.tools.restrict = vi.fn(() => disposeAllow)
    scope.tools.register = vi.fn(() => disposeGuard)
    ;(fake.ctx.tools as any).get = vi.fn((n: string) => ({ name: n, execute: async () => {} }))

    let isRev = false
    const classifier = createAgentClassifier({
      ctx: fake.ctx,
      store,
      cfg,
      registry,
      relay: { flushForRouter: vi.fn(), pendingCount: 0 } as never,
      workDirs,
      flushSlowPathFor: () => {},
      review: {
        getSession: (id) => (isRev && id === 's1' ? { taskId: t.id, runId: 'rev-1' } : undefined),
        toolDef: makeReviewReportTool({ submitReport: async () => ({ submitted: true }) } as never),
      },
      onError: () => {},
    })

    // First classified as worker with allowList + pathGuard
    classifier.classifyFromAgent({ session: { id: 's1' }, ctx: scope })
    expect(scope.tools.restrict).toHaveBeenCalledWith({ deny: ['router_route', 'router_read', 'router_reply'] })
    expect(scope.tools.restrict).toHaveBeenCalledWith({ allow: ['read', 'worker_ack', 'worker_report', 'worker_handback'] })

    // Switch to reviewer -> must dispose worker allowList & pathGuard disposers!
    isRev = true
    classifier.classifyFromAgent({ session: { id: 's1' }, ctx: scope })
    expect(disposeAllow).toHaveBeenCalled()
    expect(disposeGuard).toHaveBeenCalled()

    // Switch preset to router -> must re-apply router mask
    isRev = false
    presets.set('s1', cfg.routerPreset)
    classifier.classifyFromAgent({ session: { id: 's1' }, ctx: scope })
    expect(scope.tools.restrict).toHaveBeenLastCalledWith({ deny: ['worker_ack', 'worker_report', 'worker_handback'] })
  })

  it('#8 index: Fast Path stopped releases consumedInbox and onSlowPath preserves target router on queue', async () => {
    const fake = makeTestCtx()
    let runtime!: plugin.Runtime
    await plugin.apply(fake.ctx, {}, { kv: mapKv(fake.kv), onRuntime: (r) => { runtime = r } })

    // Register Router A and Router B
    fake.ctx.emit('agent/created', { agent: { session: { id: 'router-a' }, ctx: fake.agentCtxFor('router-a') } })
    fake.ctx.emit('agent/created', { agent: { session: { id: 'router-b' }, ctx: fake.agentCtxFor('router-b') } })
    const tA = runtime.store.createTask({ text: 'task A', ref: 'r-a' }, 'general', undefined, 'router-a')
    runtime.store.transition(tA.id, 'running', 'router')
    const inputA = runtime.store.addInput(tA.id, 'fan-out', 'wrong route')

    // Fast Path race: task is running during preview, then stopped before handleFastPath finishes ->
    // `messageId` must NOT stay trapped in `consumedInbox`.
    const inboxFn = fake.listeners.get('agent/inbox/inserted')![0]!
    const preStepFn = fake.listeners.get('agent/pre-step')![0]!
    vi.spyOn(runtime.coordinator, 'attach').mockResolvedValueOnce({ attached: false, reason: 'task is terminal' })
    inboxFn({
      agent: { session: { id: 'router-a' } },
      message: { id: 'msg-race-1', content: [{ type: 'text', text: `@${tA.id} continue` }] },
    })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const stepDecision = await preStepFn(
      { agent: { session: { id: 'router-a' }, ctx: fake.agentCtxFor('router-a') } },
      async () => ({ kind: 'enter', messages: [{ id: 'msg-race-1', content: [{ type: 'text', text: `@${tA.id} continue` }] }] }),
    )
    expect(stepDecision.kind).toBe('enter')
    expect(stepDecision.messages).toHaveLength(1)

    // Slow path failure queues with task's owning router and retries on flush
    ;(fake.ctx as any).sessionController.prompt.mockRejectedValueOnce(new Error('router busy'))
    const workerReportTool = (fake.ctx.tools.register as any).mock.calls
      .map((c: any[]) => c[0])
      .find((d: any) => d.name === 'worker_handback')
    tA.assignments[0]!.workerSessionId = 'w-a'
    await workerReportTool.execute(
      { taskId: tA.id, inputId: inputA.id, reason: 'out of scope' },
      { agent: { session: { id: 'w-a' } } },
    )
    await Promise.resolve()
    // Re-registering router-a flushes slowPathQueue for router-a
    runtime.routerRegistry.unregister('router-a')
    fake.ctx.emit('agent/created', { agent: { session: { id: 'router-a' }, ctx: fake.agentCtxFor('router-a') } })
    await Promise.resolve()
    const promptsToA = (fake.ctx as any).sessionController.prompt.mock.calls
      .filter((c: any[]) => c[0].sessionId === 'router-a')
      .map((c: any[]) => c[0].content[0].text)
    expect(promptsToA.some((txt: string) => txt.includes('slow-path') && txt.includes('wrong route'))).toBe(true)
  })

  it('#9 routing: refuses attach with empty content BEFORE transitioning and guards non-string fields', () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'ok', ref: 'r1' }, 'general')
    store.transition(t.id, 'running', 'router')
    store.transition(t.id, 'ready', 'worker')

    const badAttach = routeDecision({ sourceRef: 'r2', kind: 'attach', targetTaskId: t.id, request: '   ' }, store)
    expect(badAttach.refused).toBe(true)
    expect(store.getTask(t.id)!.state).toBe('ready')

    const nonString = routeDecision({
      sourceRef: ' r3 ',
      kind: 'accept',
      request: '',
      title: 'Valid title',
      routingNote: 123 as never,
    }, store)
    expect(nonString.refused).toBe(true)

    const fallbackTitle = routeDecision({ sourceRef: ' r4 ', kind: 'accept', request: '', title: 'Valid title' }, store)
    expect(fallbackTitle.refused).toBeUndefined()
    expect(fallbackTitle.sourceRef).toBe('r4')

    expect(handback(t.id, 'missing-input', 'reason', store).requeue).toBe(false)
  })

  it('#10 approval-preview: shrinks once with exact char count and redacts privateKey & auth headers', () => {
    const content = 'a'.repeat(1205)
    const { preview } = buildApprovalPreview('write', {
      path: 'a.ts',
      content,
      privateKey: 'pem-secret',
      header: 'Authorization: Basic dXNlcjpwYXNz',
      apiHeader: 'X-Api-Key: secret123',
    })
    const parsed = JSON.parse(preview)
    expect(parsed.content).toContain('(truncated, 1205 chars total)')
    expect(parsed.privateKey).toBe('***')
    expect(parsed.header).toBe('Authorization: Basic ***')
    expect(parsed.apiHeader).toBe('X-Api-Key: ***')
    expect(redactString('X-Auth-Token: abc')).toBe('X-Auth-Token: ***')
  })

  it('#11 router-registry: migrates pre-registration target and clears cleanly', () => {
    const reg = new RouterRegistry()
    reg.setSelectedTarget('task-early')
    reg.register('router-a')
    expect(reg.getSelectedTarget('router-a')).toBe('task-early')
    reg.register('router-b')
    expect(reg.getSelectedTarget('router-b')).toBeUndefined()
    reg.setSelectedTarget(undefined, 'router-a')
    expect(reg.getSelectedTarget('router-a')).toBeUndefined()
  })

  it('#12 approval-bridge: cleans up sync throw in next and prevents duplicate answerApproval', async () => {
    const fake = makeTestCtx()
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    t.assignments[0]!.workerSessionId = 'w-1'
    const bridge = installApprovalBridge(fake.ctx, store)
    const aprReq = fake.listeners.get('approval/request')![0]!

    // Sync throw in next() does not reject approval/request; panel still answers & clears pending
    const syncPromise = aprReq(
      { agent: { session: { id: 'w-1' } }, toolName: 'bash' },
      () => { throw new Error('sync fail') },
    )
    const syncAprId = bridge.pendingApprovalDetailsFor().get(t.id)![0]!.id
    expect(bridge.answerApproval(t.id, 'deny', syncAprId)).toBe(true)
    expect(await syncPromise).toBe('rejected')
    expect(bridge.pendingApprovalsFor().size).toBe(0)

    // Duplicate answerApproval in same microtask window returns true only once
    const p = aprReq(
      { agent: { session: { id: 'w-1' } }, toolName: 'bash' },
      () => new Promise(() => {}),
    )
    const aprId = bridge.pendingApprovalDetailsFor().get(t.id)![0]!.id
    expect(bridge.answerApproval(t.id, 'allow', aprId)).toBe(true)
    expect(bridge.answerApproval(t.id, 'allow', aprId)).toBe(false)
    expect(await p).toBe('allowed-once')
  })

  it('#13 worker-tools: worker_ack refuses stopped/ended tasks and persists running state', async () => {
    const store = new TaskStore()
    const persistSpy = vi.fn()
    store.onPersist(persistSpy)
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    t.assignments[0]!.workerSessionId = 'w-1'
    const { worker_ack } = Object.fromEntries(makeWorkerTools({
      store,
      slots: {} as never,
      bridge: {} as never,
      relay: {} as never,
      workerManager: {} as never,
      routerSessionId: 'router-1',
      config: testCfg(),
    }).defs.map((d) => [d.name, d]))

    const ok = await worker_ack!.execute({ taskId: t.id }, { agent: { session: { id: 'w-1' } } } as never) as any
    expect(ok.acknowledged).toBe(true)
    expect(persistSpy).toHaveBeenCalled()

    store.transition(t.id, 'stopped', 'human')
    const refused = await worker_ack!.execute({ taskId: t.id }, { agent: { session: { id: 'w-1' } } } as never) as any
    expect(refused.refused).toBe(true)
  })

  it('#14 turn-report-watch: rolls back strike count when bridge.inject rejects', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    t.assignments[0]!.workerSessionId = 'w-1'
    store.transition(t.id, 'running', 'router')
    const inject = vi.fn()
      .mockRejectedValueOnce(new Error('inject failed'))
      .mockResolvedValueOnce(undefined)
    const watch = new TurnReportWatch({ store, bridge: { inject }, onError: () => {} })

    expect(watch.onTurnStopping('w-1')).toBe('asked')
    await Promise.resolve()
    await Promise.resolve()
    // Rolled back to 0, so second stop asks again instead of failing prematurely.
    expect(watch.onTurnStopping('w-1')).toBe('asked')
    expect(store.getTask(t.id)!.state).toBe('running')
  })

  it('#15 debugLog: handles circular references and BigInt without throwing', () => {
    const prev = process.env.DSH_ORCHESTRATOR_DEBUG
    process.env.DSH_ORCHESTRATOR_DEBUG = ''
    try {
      const circular: Record<string, unknown> = { big: 42n }
      circular.self = circular
      expect(() => debugLog('test: circular', circular)).not.toThrow()
    } finally {
      if (prev === undefined) delete process.env.DSH_ORCHESTRATOR_DEBUG
      else process.env.DSH_ORCHESTRATOR_DEBUG = prev
    }
  })

  it('#16 remote: registers markSessionBroken in REMOTE_METHOD_DESCRIPTOR', () => {
    const fake = makeTestCtx()
    registerRemote(fake.ctx, { store: new TaskStore(), cfg: testCfg() })
    const svc = fake.ctx.remote.routerWorkerPanel as unknown as Record<string, unknown>
    const proto = Object.getPrototypeOf(svc)
    const meta = proto['@deepseek-ai/dsh-typert-protocol/remote-methods'] as { methods: Array<{ method: string }> }
    expect(meta.methods.map((m) => m.method)).toContain('markSessionBroken')
  })

  it('#17 styles: PANEL_CSS has no JS // comments outside URLs and .dsrw-task is position: relative', () => {
    const nonUrlLineComments = PANEL_CSS.split('\n').filter((line) => /^\s*\/\//.test(line))
    expect(nonUrlLineComments).toEqual([])
    expect(PANEL_CSS).toMatch(/\.dsrw-task\s*\{[^}]*position:\s*relative;/)
  })
})
