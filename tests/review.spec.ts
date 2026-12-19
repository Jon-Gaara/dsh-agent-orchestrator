import { describe, it, expect, vi } from 'vitest'
import { join } from 'node:path'
import {
  computeHeterogeneity,
  normalizeReviewSubmission,
  REVIEW_FINDINGS_MAX,
  REVIEW_FINDING_EVIDENCE_MAX,
  REVIEW_FINDING_FILE_MAX,
  REVIEW_FINDING_SUMMARY_MAX,
  REVIEW_SUMMARY_MAX,
} from '../src/core/review.ts'
import { TaskStore } from '../src/core/store.ts'
import { WorkerSlots } from '../src/core/slots.ts'
import { SessionBridge } from '../src/host/session-bridge.ts'
import { ReviewManager } from '../src/host/review-manager.ts'
import { makeReviewReportTool } from '../src/host/review-tools.ts'
import { createAgentClassifier, ROUTER_TOOLS, WORKER_TOOLS } from '../src/host/agent-classifier.ts'
import { RouterRegistry } from '../src/host/router-registry.ts'
import { ReportRelay } from '../src/host/report-relay.ts'
import { TaskCoordinator } from '../src/host/task-coordinator.ts'
import { recoverOnStartup } from '../src/host/recovery.ts'
import * as plugin from '../src/index.ts'
import { makeTestCtx, mapKv, testCfg } from './fake-ctx.ts'

describe('review core helpers', () => {
  it('truncates oversized summary and findings deterministically', () => {
    const rawFindings = Array.from({ length: 25 }, (_, i) => ({
      severity: 'major' as const,
      file: `${'a/'.repeat(150)}f${i}.ts`,
      line: i + 1,
      summary: 's'.repeat(250),
      evidence: 'e'.repeat(450),
    }))
    const out = normalizeReviewSubmission({
      verdict: 'issues',
      summary: 'x'.repeat(700),
      findings: rawFindings,
    })
    expect(out.summary.length).toBeLessThanOrEqual(REVIEW_SUMMARY_MAX)
    expect(out.findings).toHaveLength(REVIEW_FINDINGS_MAX)
    expect(out.findings[0]!.file!.length).toBeLessThanOrEqual(REVIEW_FINDING_FILE_MAX)
    expect(out.findings[0]!.summary.length).toBeLessThanOrEqual(REVIEW_FINDING_SUMMARY_MAX)
    expect(out.findings[0]!.evidence!.length).toBeLessThanOrEqual(REVIEW_FINDING_EVIDENCE_MAX)
    expect(out.trimmedFields).toEqual(
      expect.arrayContaining(['summary', 'findings', 'findings.file', 'findings.summary', 'findings.evidence']),
    )
  })

  it('computes heterogeneity strictly from both known models', () => {
    expect(computeHeterogeneity(
      { provider: 'deepseek', model: 'deepseek-chat' },
      { provider: 'anthropic', model: 'claude-sonnet' },
    )).toBe(true)
    expect(computeHeterogeneity(
      { provider: 'deepseek', model: 'deepseek-chat' },
      { provider: 'deepseek', model: 'deepseek-reasoner' },
    )).toBe(true)
    expect(computeHeterogeneity(
      { provider: 'deepseek', model: 'deepseek-chat' },
      { provider: 'deepseek', model: 'deepseek-chat' },
    )).toBe(false)
    expect(computeHeterogeneity(undefined, { provider: 'anthropic', model: 'claude-sonnet' })).toBe(false)
    expect(computeHeterogeneity({ provider: 'deepseek', model: 'deepseek-chat' }, undefined)).toBe(false)
  })
})

describe('ReviewManager, classifier isolation, race protection, and recovery', () => {
  const makeHarness = (cfgOver: Partial<ReturnType<typeof testCfg>> = {}, maxWorkers = 2) => {
    const fake = makeTestCtx({ cfg: { ...cfgOver, maxWorkers } })
    const cfg = testCfg({ ...cfgOver, maxWorkers })
    const store = new TaskStore()
    const slots = new WorkerSlots(maxWorkers)
    let sessionSeq = 0
    const createdSessions: string[] = []
    ;(fake.ctx as any).sessionController.create = vi.fn(async (req: any) => {
      const id = `rev-sess-${++sessionSeq}`
      createdSessions.push(id)
      // Simulate DSH firing agent/created during sessionController.create BEFORE
      // createWorkerSession returns the id.
      fake.ctx.emit('agent/created', {
        agent: {
          session: { id },
          ctx: fake.agentCtxFor(id),
        },
      })
      void req
      return { sessionId: id }
    })
    ;(fake.ctx as any).sessionController.resolveAgent = vi.fn(async (id: string) => ({
      agent: {
        session: { id },
        ctx: fake.agentCtxFor(id),
        model: {
          select: vi.fn(),
          current: () => id.startsWith('rev-sess-')
            ? { provider: 'anthropic', model: 'claude-sonnet' }
            : { provider: 'deepseek', model: 'deepseek-chat' },
        },
      },
    }))
    ;(fake.ctx as any).agents.get = (id: string) => ({
      session: { id },
      ctx: fake.agentCtxFor(id),
      model: {
        current: () => id.startsWith('rev-sess-')
          ? { provider: 'anthropic', model: 'claude-sonnet' }
          : { provider: 'deepseek', model: 'deepseek-chat' },
      },
    })

    const bridge = new SessionBridge(fake.ctx)
    const workDirs = new Map<string, string>()
    const notifySlotFree = vi.fn()
    const reviewManager = new ReviewManager({
      ctx: fake.ctx,
      store,
      slots,
      bridge,
      config: cfg,
      workDirs,
      onSlotReleased: notifySlotFree,
      routerSessionId: () => 'router-1',
    })
    const reviewTool = makeReviewReportTool(reviewManager)
    const registry = new RouterRegistry()
    registry.register('router-1')
    const relay = new ReportRelay(store, bridge, () => 'router-1')
    const classifier = createAgentClassifier({
      ctx: fake.ctx,
      store,
      cfg,
      registry,
      relay,
      workDirs,
      flushSlowPathFor: () => {},
      review: {
        getSession: (id) => reviewManager.getSession(id),
        toolDef: reviewTool,
        onScopeFailed: (sessionId, reason) => reviewManager.recordScopeFailure(sessionId, reason),
      },
      onError: () => {},
    })
    fake.ctx.on('agent/created', ({ agent }: any) => {
      classifier.classifyFromAgent(agent)
    })
    reviewManager.setScopeVerifier((sessionId) => classifier.isReviewerScoped(sessionId))
    reviewManager.setOnSessionRegistered((sessionId, liveAgent) => {
      const live = liveAgent ?? (fake.ctx as any).agents.get(sessionId)
      if (live) classifier.classifyFromAgent(live)
    })

    const coordinator = new TaskCoordinator({
      store,
      routerRegistry: registry,
      workerManager: {
        launch: async () => {},
        deliverRevived: async () => 'delivered',
        stop: (id, by) => { store.transition(id, 'stopped', by) },
        complete: () => {},
      },
      relay,
      reviewManager,
    })

    return {
      fake,
      cfg,
      store,
      slots,
      bridge,
      reviewManager,
      reviewTool,
      classifier,
      coordinator,
      workDirs,
      notifySlotFree,
      createdSessions,
    }
  }

  it('auto-triggers read-only review on ready, isolates tools/prompt, and records Host-filled heterogeneous metadata', async () => {
    const h = makeHarness({
      review: {
        autoForTypes: ['code'],
        modelTier: 'review-tier',
        requireHeterogeneous: true,
        toolAllowList: ['read', 'grep', 'write', 'worker_report'],
        promptFragment: 'Focus on security',
        slotPolicy: 'queue',
      },
      modelTiers: {
        'review-tier': { provider: 'anthropic', model: 'claude-sonnet' },
      },
    })

    const task = h.store.createTask({ text: 'Add auth', ref: 'r1' }, 'code', undefined, 'router-1')
    task.assignments[0]!.workerSessionId = 'worker-1'
    task.assignments[0]!.state = 'running'
    h.store.setWorkerModel(task.id, { provider: 'deepseek', model: 'deepseek-chat' })
    h.store.transition(task.id, 'running', 'router')

    await h.coordinator.report(task.id, {
      kind: 'ready',
      summary: 'Implemented auth',
      producedAt: Date.now(),
    })
    await h.reviewManager.whenIdle()

    const updated = h.store.getTask(task.id)!
    expect(updated.review?.state).toBe('running')
    const revSessionId = updated.review!.reviewSessionId!
    expect(revSessionId).toBe('rev-sess-1')
    // Must NEVER enter main task.assignments.
    expect(updated.assignments.some((a) => a.workerSessionId === revSessionId)).toBe(false)
    // Slot must be occupied while review is running.
    expect(h.slots.runningCount()).toBe(1)

    // Classifier must have registered review_report ONLY on the review agent's scope,
    // filtered out write / worker_report / router tools, and registered dsh-reviewer prompt.
    const revCtx = h.fake.agentCtxFor(revSessionId)
    expect(revCtx.tools.register).toHaveBeenCalledWith(expect.objectContaining({ name: 'review_report' }))
    expect(revCtx.tools.restrict).toHaveBeenLastCalledWith({ allow: ['read', 'grep'] })
    const sectionNames = revCtx.systemPrompt!.section.mock.calls.map((c: any[]) => c[0].name)
    expect(sectionNames).toContain('dsh-reviewer')
    const reviewerSection = revCtx.systemPrompt!.section.mock.calls.find((c: any[]) => c[0].name === 'dsh-reviewer')![0]
    expect(reviewerSection.text).toContain('Focus on security')

    // Submit review_report (model attempts to omit/spoof runId & model; Host overrides).
    const submitRes = await h.reviewTool.execute({
      verdict: 'issues',
      summary: 'Missing input validation',
      findings: [{ severity: 'major', file: 'src/auth.ts', line: 42, summary: 'Empty token accepted' }],
    }, {
      agent: {
        session: { id: revSessionId },
        model: { current: () => ({ provider: 'anthropic', model: 'claude-sonnet' }) },
      },
    } as never) as any

    expect(submitRes.submitted).toBe(true)
    expect(submitRes.verdict).toBe('issues')
    expect(submitRes.heterogeneous).toBe(true)
    // Slot released after review_report.
    expect(h.slots.runningCount()).toBe(0)
    expect(h.notifySlotFree).toHaveBeenCalled()

    const after = h.store.getTask(task.id)!
    // Main task state & latestReport must remain completely untouched.
    expect(after.state).toBe('ready')
    expect(after.latestReport?.summary).toBe('Implemented auth')
    expect(after.review?.state).toBe('issues')
    expect(after.review?.report?.runId).toBe(updated.review!.runId)
    expect(after.review?.report?.model).toEqual({ provider: 'anthropic', model: 'claude-sonnet' })
    expect(after.review?.report?.heterogeneous).toBe(true)
    expect(after.review?.report?.findings).toHaveLength(1)
  })

  it('prevents stale late review_report from overwriting after main task attach', async () => {
    const h = makeHarness({
      review: { autoForTypes: [], requireHeterogeneous: false, slotPolicy: 'queue' },
    })
    const task = h.store.createTask({ text: 'Task A', ref: 'r1' }, 'general', undefined, 'router-1')
    task.assignments[0]!.workerSessionId = 'worker-1'
    h.store.transition(task.id, 'running', 'router')
    h.store.setReport(task.id, { kind: 'ready', summary: 'done v1', producedAt: 1 })

    const started = await h.reviewManager.startReview(task.id, { trigger: 'manual' })
    expect(started.started).toBe(true)
    await h.reviewManager.whenIdle()
    const oldSessionId = h.store.getTask(task.id)!.review!.reviewSessionId!
    expect(h.slots.runningCount()).toBe(1)

    // Revive main task via attach -> old review becomes stale, session cancelled, slot released.
    await h.coordinator.attach({
      taskId: task.id,
      content: 'Follow up fix',
      sourceRef: 'r2',
      via: 'fast-path',
      routerSessionId: 'router-1',
    })
    expect(h.store.getTask(task.id)!.review?.state).toBe('stale')
    expect((h.fake.ctx as any).sessionController.cancel).toHaveBeenCalledWith({ sessionId: oldSessionId })
    expect(h.slots.runningCount()).toBe(0)

    // Late review_report from old reviewer session must be refused and must NOT overwrite stale.
    const lateRes = await h.reviewTool.execute({
      verdict: 'passed',
      summary: 'late pass',
    }, { agent: { session: { id: oldSessionId } } } as never) as any
    expect(lateRes.refused).toBe(true)
    expect(lateRes.reason).toMatch(/stale/)
    expect(h.store.getTask(task.id)!.review?.state).toBe('stale')
    expect(h.store.getTask(task.id)!.review?.report).toBeUndefined()

    // Also non-reviewer session cannot call review_report.
    const outsiderRes = await h.reviewTool.execute({
      verdict: 'passed',
      summary: 'forged',
    }, { agent: { session: { id: 'worker-1' } } } as never) as any
    expect(outsiderRes.refused).toBe(true)
  })

  it('respects slotPolicy queue and skip-if-busy', async () => {
    // 1. queue policy
    const hQueue = makeHarness({ review: { slotPolicy: 'queue' } }, 1)
    const t1 = hQueue.store.createTask({ text: 'T1', ref: 'r1' }, 'general')
    hQueue.store.transition(t1.id, 'running', 'router')
    hQueue.store.setReport(t1.id, { kind: 'ready', summary: 'ok', producedAt: 1 })
    expect(hQueue.slots.tryAcquire('launch')).toBe('normal')

    const queued = await hQueue.reviewManager.startReview(t1.id, { trigger: 'manual' })
    expect(queued.started).toBe(true)
    expect(queued.state).toBe('pending')
    expect(hQueue.reviewManager.pendingQueueCount).toBe(1)

    hQueue.slots.release('normal')
    hQueue.reviewManager.drain()
    await hQueue.reviewManager.whenIdle()
    expect(hQueue.store.getTask(t1.id)!.review?.state).toBe('running')
    expect(hQueue.reviewManager.pendingQueueCount).toBe(0)

    // 2. skip-if-busy policy
    const hSkip = makeHarness({ review: { slotPolicy: 'skip-if-busy' } }, 1)
    const t2 = hSkip.store.createTask({ text: 'T2', ref: 'r2' }, 'general')
    hSkip.store.transition(t2.id, 'running', 'router')
    hSkip.store.setReport(t2.id, { kind: 'ready', summary: 'ok', producedAt: 1 })
    expect(hSkip.slots.tryAcquire('launch')).toBe('normal')

    const skipped = await hSkip.reviewManager.startReview(t2.id, { trigger: 'manual' })
    expect(skipped.started).toBe(false)
    expect(skipped.reason).toMatch(/busy/)
  })

  it('rebuilds reviewSessions on startup recovery and cancels dead running/pending reviews', async () => {
    const seed = new TaskStore()
    const tRunning = seed.createTask({ text: 'R1', ref: 'r1' }, 'general')
    seed.transition(tRunning.id, 'running', 'router')
    seed.setReport(tRunning.id, { kind: 'ready', summary: 'done', producedAt: 1 })
    seed.setReview(tRunning.id, { runId: 'rev-1', state: 'running', reviewSessionId: 'rev-dead' })

    const tPending = seed.createTask({ text: 'R2', ref: 'r2' }, 'general')
    seed.transition(tPending.id, 'running', 'router')
    seed.setReport(tPending.id, { kind: 'ready', summary: 'done', producedAt: 2 })
    seed.setReview(tPending.id, { runId: 'rev-2', state: 'pending' })

    const tPassed = seed.createTask({ text: 'R3', ref: 'r3' }, 'general')
    seed.transition(tPassed.id, 'running', 'router')
    seed.setReport(tPassed.id, { kind: 'ready', summary: 'done', producedAt: 3 })
    seed.setReview(tPassed.id, {
      runId: 'rev-3',
      state: 'passed',
      reviewSessionId: 'rev-old-passed',
      report: { runId: 'rev-3', verdict: 'passed', summary: 'ok', findings: [], heterogeneous: true, producedAt: 4 },
    })

    const kv = new Map<string, unknown>([
      ['tasks-v1', JSON.stringify({ tasks: seed.listTasks(), dispositions: seed.listDispositions() })],
    ])
    const fake = makeTestCtx({ kv })
    ;(fake.ctx as any).sessionController.resolveAgent = vi.fn(async () => ({ error: 'not found' }))

    let runtime!: plugin.Runtime
    await plugin.apply(fake.ctx, {}, { kv: mapKv(kv), onRuntime: (r) => { runtime = r } })

    expect(runtime.store.getTask(tRunning.id)!.review?.state).toBe('cancelled')
    expect(runtime.store.getTask(tPending.id)!.review?.state).toBe('cancelled')
    expect(runtime.store.getTask(tPassed.id)!.review?.state).toBe('passed')

    // Rebuilt reviewSessions ensures read-only isolation still holds if rev-dead or rev-old-passed resumes,
    // including workspace/task root paths for dual-root system prompt!
    expect(runtime.reviewManager.getSession('rev-dead')).toMatchObject({
      taskId: tRunning.id,
      runId: 'rev-1',
      workspaceRoot: process.cwd(),
    })
    expect(runtime.reviewManager.getSession('rev-old-passed')).toMatchObject({
      taskId: tPassed.id,
      runId: 'rev-3',
      workspaceRoot: process.cwd(),
    })

    // Simulate rev-old-passed resuming after restart: classifier MUST apply read-only reviewer scope, not worker.
    fake.ctx.emit('agent/created', {
      agent: { session: { id: 'rev-old-passed' }, ctx: fake.agentCtxFor('rev-old-passed') },
    })
    const resumedScope = fake.agentCtxFor('rev-old-passed')
    expect(resumedScope.tools.restrict).toHaveBeenCalledWith({ allow: ['read', 'glob', 'grep', 'read_image'] })
    expect(resumedScope.tools.register).toHaveBeenCalledWith(expect.objectContaining({ name: 'review_report' }))
    const sectionNames = resumedScope.systemPrompt!.section.mock.calls.map((c: any[]) => c[0].name)
    expect(sectionNames).toEqual(['dsh-reviewer'])
    const resumedPromptText = resumedScope.systemPrompt!.section.mock.calls[0]![0].text
    expect(resumedPromptText).toContain(join(process.cwd(), 'tasks', tPassed.id))
  })

  it('cancels even still-alive running reviews on startup recovery so no unslotted review survives', async () => {
    const seed = new TaskStore()
    const tLive = seed.createTask({ text: 'Live rev', ref: 'r1' }, 'general')
    seed.transition(tLive.id, 'running', 'router')
    seed.setReport(tLive.id, { kind: 'ready', summary: 'done', producedAt: 1 })
    seed.setReview(tLive.id, { runId: 'rev-live-1', state: 'running', reviewSessionId: 'rev-still-alive' })

    const kv = new Map<string, unknown>([
      ['tasks-v1', JSON.stringify({ tasks: seed.listTasks(), dispositions: seed.listDispositions() })],
    ])
    const fake = makeTestCtx({ kv })
    ;(fake.ctx as any).sessionController.resolveAgent = vi.fn(async (id: string) => ({
      agent: { session: { id }, ctx: fake.agentCtxFor(id) },
    }))

    let runtime!: plugin.Runtime
    await plugin.apply(fake.ctx, {}, { kv: mapKv(kv), onRuntime: (r) => { runtime = r } })

    expect((fake.ctx as any).sessionController.cancel).toHaveBeenCalledWith({ sessionId: 'rev-still-alive' })
    expect(runtime.store.getTask(tLive.id)!.review?.state).toBe('cancelled')
    expect(runtime.reviewManager.heldSlotCount).toBe(0)
  })

  it('fails closed when allowlist has only invalid/unregistered tools or restrict throws (never injects)', async () => {
    // Case 1: global ctx.tools.get returns undefined for every tool (invalid allowlist & unavailable defaults)
    const hEmpty = makeHarness({
      review: { toolAllowList: ['write', 'nonexistent_mcp_tool'], requireHeterogeneous: false },
    })
    ;(hEmpty.fake.ctx as any).tools.get = vi.fn(() => undefined)
    const t1 = hEmpty.store.createTask({ text: 'T1', ref: 'r1' }, 'general', undefined, 'router-1')
    hEmpty.store.transition(t1.id, 'running', 'router')
    hEmpty.store.setReport(t1.id, { kind: 'ready', summary: 'done', producedAt: 1 })

    const promptBefore1 = (hEmpty.fake.ctx as any).sessionController.prompt.mock.calls.length
    await hEmpty.reviewManager.startReview(t1.id, { trigger: 'manual' })
    await hEmpty.reviewManager.whenIdle()

    expect(hEmpty.store.getTask(t1.id)!.review?.state).toBe('failed')
    expect(hEmpty.store.getTask(t1.id)!.review?.error).toMatch(/allowlist/i)
    expect((hEmpty.fake.ctx as any).sessionController.cancel).toHaveBeenCalledWith({ sessionId: 'rev-sess-1' })
    expect((hEmpty.fake.ctx as any).sessionController.prompt.mock.calls.length).toBe(promptBefore1)
    expect(hEmpty.slots.runningCount()).toBe(0)

    // Case 2: restrict({ allow }) throws on the review agent scope -> fails closed and never injects
    const hThrow = makeHarness({
      review: { toolAllowList: ['read'], requireHeterogeneous: false },
    })
    const t2 = hThrow.store.createTask({ text: 'T2', ref: 'r2' }, 'general', undefined, 'router-1')
    hThrow.store.transition(t2.id, 'running', 'router')
    hThrow.store.setReport(t2.id, { kind: 'ready', summary: 'done', producedAt: 1 })
    const revScope = hThrow.fake.agentCtxFor('rev-sess-1')
    revScope.tools.restrict = vi.fn((filter: any) => {
      if (filter && 'allow' in filter) throw new Error('restrict allow rejected')
      return () => {}
    })

    const promptBefore2 = (hThrow.fake.ctx as any).sessionController.prompt.mock.calls.length
    await hThrow.reviewManager.startReview(t2.id, { trigger: 'manual' })
    await hThrow.reviewManager.whenIdle()

    expect(hThrow.store.getTask(t2.id)!.review?.state).toBe('failed')
    expect(hThrow.store.getTask(t2.id)!.review?.error).toMatch(/restrict allow rejected/)
    expect((hThrow.fake.ctx as any).sessionController.cancel).toHaveBeenCalledWith({ sessionId: 'rev-sess-1' })
    expect((hThrow.fake.ctx as any).sessionController.prompt.mock.calls.length).toBe(promptBefore2)
    expect(hThrow.slots.runningCount()).toBe(0)
  })

  it('cancels hung review on timeout and releases slot', async () => {
    const h = makeHarness({ review: { requireHeterogeneous: false, timeoutMs: 5000 } })
    const task = h.store.createTask({ text: 'Hung rev', ref: 'r1' }, 'general', undefined, 'router-1')
    h.store.transition(task.id, 'running', 'router')
    h.store.setReport(task.id, { kind: 'ready', summary: 'done', producedAt: 1 })

    await h.reviewManager.startReview(task.id, { trigger: 'manual' })
    await h.reviewManager.whenIdle()
    expect(h.slots.runningCount()).toBe(1)
    expect(h.fake.timeouts).toHaveLength(1)
    expect(h.fake.timeouts[0]!.ms).toBe(5000)

    // Fire the timeout.
    h.fake.timeouts[0]!.fn()
    expect((h.fake.ctx as any).sessionController.cancel).toHaveBeenCalledWith({ sessionId: 'rev-sess-1' })
    expect(h.store.getTask(task.id)!.review?.state).toBe('failed')
    expect(h.store.getTask(task.id)!.review?.error).toMatch(/timed out/)
    expect(h.slots.runningCount()).toBe(0)
    expect(h.notifySlotFree).toHaveBeenCalled()
  })

  it('asks once and fails a silent reviewer that stops turns without calling review_report', async () => {
    const h = makeHarness({ review: { requireHeterogeneous: false } })
    const task = h.store.createTask({ text: 'Silent rev', ref: 'r1' }, 'general', undefined, 'router-1')
    h.store.transition(task.id, 'running', 'router')
    h.store.setReport(task.id, { kind: 'ready', summary: 'done', producedAt: 1 })
    await h.reviewManager.startReview(task.id, { trigger: 'manual' })
    await h.reviewManager.whenIdle()
    const revSessionId = h.store.getTask(task.id)!.review!.reviewSessionId!

    expect(h.reviewManager.onTurnStopping(revSessionId)).toBe('asked')
    expect(h.store.getTask(task.id)!.review?.state).toBe('running')
    expect(h.slots.runningCount()).toBe(1)

    expect(h.reviewManager.onTurnStopping(revSessionId)).toBe('failed')
    expect(h.store.getTask(task.id)!.review?.state).toBe('failed')
    expect(h.slots.runningCount()).toBe(0)
  })

  it('resolves preset-scoped read-only tools using the agent scope key (unscoped global lookup returns undefined)', async () => {
    const h = makeHarness({
      review: {
        requireHeterogeneous: false,
        toolAllowList: ['read', 'glob', 'grep', 'read_image'],
      },
    })
    const presetTools = new Set(['read', 'glob', 'grep'])
    // Mimic real DSH ToolsService: unscoped get(name) sees NO preset-scoped fs tools;
    // only get(name, agent) / getAll(agent) walks the preset scope chain.
    let expectedAgent: unknown
    ;(h.fake.tools as any).get = vi.fn((name: string, scope?: unknown) =>
      scope !== undefined && scope === expectedAgent && presetTools.has(name) ? { name } : undefined,
    )
    ;(h.fake.tools as any).getAll = vi.fn((scope?: unknown) =>
      scope !== undefined && scope === expectedAgent
        ? [...presetTools].map((name) => ({ name }))
        : [],
    )

    const task = h.store.createTask({ text: 'Scoped review', ref: 'r-scoped' }, 'general', undefined, 'router-1')
    h.store.transition(task.id, 'running', 'router')
    h.store.setReport(task.id, { kind: 'ready', summary: 'done', producedAt: 1 })

    const revAgent = {
      session: { id: 'rev-sess-1' },
      ctx: h.fake.agentCtxFor('rev-sess-1'),
    }
    expectedAgent = revAgent
    h.fake.ctx.agents.get = (id: string) => (id === 'rev-sess-1' ? revAgent : undefined)

    await h.reviewManager.startReview(task.id, { trigger: 'manual' })
    await h.reviewManager.whenIdle()

    expect(h.store.getTask(task.id)!.review?.state).toBe('running')
    expect(h.classifier.isReviewerScoped('rev-sess-1')).toBe(true)
    expect(h.fake.agentCtxFor('rev-sess-1').tools.restrict).toHaveBeenCalledWith({
      allow: ['read', 'glob', 'grep'],
    })
  })

  it('guards preset-scoped Worker file tools using the agent scope key', async () => {
    const h = makeHarness({ review: { requireHeterogeneous: false } })
    const task = h.store.createTask({ text: 'Worker guard', ref: 'r-wg' }, 'general', undefined, 'router-1')
    task.assignments[0]!.workerSessionId = 'worker-scoped-1'
    h.workDirs.set(task.id, '/repo/tasks/' + task.id)

    const workerAgent = {
      session: { id: 'worker-scoped-1' },
      ctx: h.fake.agentCtxFor('worker-scoped-1'),
    }
    const execSpy = vi.fn(async () => ({ ok: true }))
    ;(h.fake.tools as any).get = vi.fn((name: string, scope?: unknown) =>
      scope === workerAgent && (name === 'write' || name === 'read')
        ? { name, execute: execSpy }
        : undefined,
    )

    h.classifier.classifyFromAgent(workerAgent)
    const registered = (h.fake.agentCtxFor('worker-scoped-1').tools.register as any).mock.calls
      .map((c: any[]) => c[0].name)
    expect(registered).toEqual(['write', 'read'])
  })
})
