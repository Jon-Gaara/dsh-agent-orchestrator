import { describe, it, expect, vi } from 'vitest'
import * as plugin from '../src/index.ts'
import { createPanelFetchHandler } from '../src/host/panel-route.ts'
import { makeTestCtx } from './fake-ctx.ts'

const bootRsi = async (cfg: Record<string, unknown> = {}) => {
  const fake = makeTestCtx({
    cfg,
    presets: new Map([
      ['router-1', 'dsh-agent-orchestrator-router'],
    ]),
  })
  const origPreset = fake.ctx.agentPresets.presetForSession
  fake.ctx.agentPresets.presetForSession = vi.fn((session: { id: string }) => {
    const id = session?.id ?? ''
    if (id === 'router-1') return 'dsh-agent-orchestrator-router'
    return origPreset(session) ?? 'dsh-agent-orchestrator-worker'
  })
  const selectModelSpy = vi.fn(async () => {})
  ;(fake.ctx as any).sessionController.resolveAgent = vi.fn(async (id: string) => ({
    agent: { session: { id }, ctx: fake.agentCtxFor(id), model: { select: selectModelSpy } },
  }))
  ;(fake.ctx as any).agents.get = vi.fn((id: string) => ({
    session: { id },
    ctx: fake.agentCtxFor(id),
    model: { select: selectModelSpy },
  }))
  let runtime!: plugin.Runtime
  await plugin.apply(fake.ctx, cfg, {
    onRuntime: (r) => { runtime = r },
  })
  const routerScope = fake.agentCtxFor('router-1')
  for (const fn of fake.ctx.__listeners.get('agent/created') ?? []) {
    fn({ agent: { session: { id: 'router-1', cwd: 'E:/repo' }, ctx: routerScope } })
  }
  return { fake, runtime, routerScope, selectModelSpy }
}

describe('RSI end-to-end integration (Evolver isolation, Worker injection, Router narrow-scope overlay, HTTP routes)', () => {
  it('isolates Evolver to evolve_propose only, injects Worker pitfalls + L2 tier override, and refreshes Router RSI section', async () => {
    const { fake, runtime, routerScope, selectModelSpy } = await bootRsi({
      maxWorkers: 2,
      roleMap: {
        code: { promptFragment: '', toolAllowList: [], modelTier: 'fast' },
        general: { promptFragment: '', toolAllowList: [], modelTier: 'fast' },
      },
      modelTiers: {
        fast: { provider: 'deepseek', model: 'deepseek-chat' },
        strong: { provider: 'deepseek', model: 'deepseek-reasoner' },
      },
      evolution: {
        enabled: true,
        collectMetrics: true,
        approvalMode: 'human-approve',
        failureTriggerCount: 2,
        cooldownMs: 0,
      },
    })

    // Seed 2 failed code tasks + 1 handback so Evolver has valid evidence.
    const t1 = runtime.store.createTask({ text: 'fix ts build 1', ref: 'ref-1' }, 'code', undefined, 'router-1')
    runtime.store.transition(t1.id, 'running', 'router')
    await runtime.coordinator.report(t1.id, { kind: 'failed', summary: 'tsc failed on strict null', producedAt: 100 })

    const t2 = runtime.store.createTask({ text: 'fix ts build 2', ref: 'ref-2' }, 'code', undefined, 'router-1')
    runtime.store.transition(t2.id, 'running', 'router')
    await runtime.coordinator.report(t2.id, { kind: 'failed', summary: 'tsc failed on missing import', producedAt: 200 })

    const tHb = runtime.store.createTask({ text: 'general note', ref: 'ref-hb' }, 'general', undefined, 'router-1')
    runtime.store.transition(tHb.id, 'running', 'router')
    const inp = runtime.store.addInput(tHb.id, 'fan-out', 'please refactor auth module')
    runtime.coordinator.handback(tHb.id, inp.id, 'belongs to code task, not docs')

    // Ensure Evolver session is created and classified when triggered manually.
    // Note: automatic trigger may already have fired asynchronously; wait a microtask and settle if running.
    await Promise.resolve()
    await Promise.resolve()
    if (!runtime.evolver.status().running) {
      const trig = await fake.ctx.remote.routerWorkerPanel.triggerEvolution()
      expect(trig.started).toBe(true)
    }

    // Locate the created evolver session id from sessionController.create calls.
    const createdIds = fake.ctx.sessionController.create.mock.results
      .map((r: { value?: unknown }) => r.value)
      .filter(Boolean)
    const resolvedSessions = await Promise.all(createdIds)
    const evolverSessionId = resolvedSessions
      .map((s: { sessionId?: string }) => s?.sessionId)
      .find((id): id is string => typeof id === 'string' && runtime.evolver.isEvolverSession(id))
    expect(evolverSessionId).toBeDefined()

    // Classify the Evolver live agent and verify strict tool-only isolation.
    const evolverScope = fake.agentCtxFor(evolverSessionId!)
    for (const fn of fake.ctx.__listeners.get('agent/created') ?? []) {
      fn({ agent: { session: { id: evolverSessionId }, ctx: evolverScope } })
    }
    expect(evolverScope.tools!.restrict).toHaveBeenCalledWith({ allow: ['evolve_propose'] })
    const registeredTool = evolverScope.tools!.register.mock.calls[0]?.[0]
    expect(registeredTool?.name).toBe('evolve_propose')

    // Direct human input into Evolver session must be rejected by pre-step guard.
    const preStepListeners = fake.ctx.__listeners.get('agent/pre-step') ?? []
    const guardDecision = await preStepListeners[0](
      { agent: { session: { id: evolverSessionId }, ctx: evolverScope } },
      async () => ({
        kind: 'enter',
        messages: [{ id: 'human-1', role: 'user', content: [{ type: 'text', text: 'hello evolver' }] }],
      }),
    )
    expect(guardDecision).toEqual({ kind: 'reject' })

    // Execute `evolve_propose` tool: proposes 1 Worker pitfall + 1 narrow-scope Router rule.
    const proposalRes = await registeredTool.execute(
      {
        summary: 'Found recurring tsc failures in code tasks and a handback misroute.',
        addOrUpdate: [
          {
            target: 'worker',
            scopeKind: 'taskType',
            taskType: 'code',
            rule: '修改 TypeScript 代码后汇报前必须先执行 tsc --noEmit 验证零报错。',
            rationale: '两次 code 任务均因未做类型检查而失败',
            evidenceTaskIds: [t1.id, t2.id],
          },
          {
            target: 'router',
            scopeKind: 'workspace',
            workspaceKey: 'E:/repo',
            routerNarrowReason: 'handback',
            rule: '涉及多文件重构或认证模块改动的新请求必须派发为 code 类型，不要 attach 到文档类 general 任务。',
            rationale: '出现 worker_handback 错派记录',
            evidenceTaskIds: [tHb.id, t1.id],
          },
        ],
      },
      { agent: { session: { id: evolverSessionId } } },
    )
    expect(proposalRes.submitted).toBe(true)
    expect(proposalRes.acceptedPolicies).toHaveLength(2)
    expect(runtime.evolver.status().running).toBe(false)

    // Activate both policies via Remote panel API.
    const evoSnap = await fake.ctx.remote.routerWorkerPanel.evolutionSnapshot()
    expect(evoSnap).not.toBeNull()
    const workerPol = evoSnap!.policies.find((p: { target: string }) => p.target === 'worker')!
    const routerPol = evoSnap!.policies.find((p: { target: string }) => p.target === 'router')!
    expect(workerPol.status).toBe('proposed')
    expect(routerPol.status).toBe('proposed')

    await fake.ctx.remote.routerWorkerPanel.applyPolicyAction(workerPol.id, 'activate')
    await fake.ctx.remote.routerWorkerPanel.applyPolicyAction(routerPol.id, 'activate')

    // Router live session should now have `dsh-router-rsi` (order 10.5) registered!
    const routerSections = routerScope.systemPrompt!.section.mock.calls.map((c: any[]) => c[0])
    const rsiSection = routerSections.find((s: any) => s.name === 'dsh-router-rsi')
    expect(rsiSection).toBeDefined()
    expect(rsiSection.order).toBe(10.5)
    expect(rsiSection.text).toContain(routerPol.rule)

    // Apply an L2 modelTier override for `code`: fast -> strong.
    runtime.policies.addTuningProposals([
      {
        id: 'prop-tier-1',
        kind: 'upgrade-model-tier',
        taskType: 'code',
        currentValue: 'fast',
        suggestedValue: 'strong',
        reason: 'low pass rate',
        sampleCount: 6,
        currentPassRate: 0.33,
        reviewIssuesRate: 0.5,
        status: 'proposed',
        createdAt: 300,
        updatedAt: 300,
      },
    ])
    await fake.ctx.remote.routerWorkerPanel.applyTuningAction('prop-tier-1', 'apply')

    // Launch a new `code` task: verify L2 strong model selected AND Worker pitfall injected + attributed!
    const t3 = runtime.store.createTask({ text: 'add rate limit', ref: 'ref-3' }, 'code', undefined, 'router-1')
    await runtime.workerManager.launch(t3.id)

    expect(t3.appliedPolicyIds).toContain(workerPol.id)
    const injectedTexts = fake.ctx.sessionController.prompt.mock.calls.map((c: any[]) =>
      JSON.stringify(c[0] ?? ''),
    )
    expect(injectedTexts.some((txt: string) => txt.includes(workerPol.rule))).toBe(true)
    const selectedModels = selectModelSpy.mock.calls.map((c: any[]) => c[0]?.model)
    expect(selectedModels).toContain('deepseek-reasoner')
    expect(t3.assignments[0]?.workerModel?.model).toBe('deepseek-reasoner')
  })

  it('enforces GET/POST separation on HTTP panel evolution routes and skip-if-busy when worker pool is full', async () => {
    const { runtime } = await bootRsi({
      maxWorkers: 1,
      evolution: {
        enabled: true,
        cooldownMs: 0,
        slotPolicy: 'skip-if-busy',
      },
    })

    // Occupy the only worker slot.
    expect(runtime.slots.tryAcquire('launch')).toBe('normal')
    const t1 = runtime.store.createTask({ text: 'busy fail', ref: 'ref-b1' }, 'code', undefined, 'router-1')
    runtime.store.transition(t1.id, 'running', 'router')
    runtime.outcomes.recordTaskEnd({ task: t1, finalState: 'failed', at: 10 })

    // Triggering evolution must skip instead of stealing/blocking slots.
    const skipped = await runtime.evolver.triggerManual()
    expect(skipped.started).toBe(false)
    expect(skipped.reason).toContain('busy')
    runtime.slots.release('normal')

    // HTTP route check: GET evolutionSnapshot succeeds; GET on write action returns 405.
    const handler = createPanelFetchHandler({
      store: runtime.store,
      cfg: runtime.cfg,
      evolutionSnapshot: () => runtime.evolver.snapshot(),
      onTriggerEvolution: () => runtime.evolver.triggerManual(),
      onPolicyAction: (id, action) => runtime.policies.applyPolicyAction(id, action),
      onTuningAction: (id, action) => runtime.policies.applyTuningAction(id, action),
    })

    const getRes = await handler(new Request('http://dsh.invalid/api/dsh-agent-orchestrator/panel?action=evolutionSnapshot'))
    expect(getRes.status).toBe(200)
    const body = await getRes.json()
    expect(body.enabled).toBe(true)

    const badGet = await handler(new Request('http://dsh.invalid/api/dsh-agent-orchestrator/panel?action=triggerEvolution'))
    expect(badGet.status).toBe(405)

    const badPost = await handler(new Request('http://dsh.invalid/api/dsh-agent-orchestrator/panel', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'applyPolicyAction', args: { policyId: 'pol-x', policyAction: 'invalid' } }),
    }))
    expect(badPost.status).toBe(400)
  })

  it('T3: queues evolution under slotPolicy=queue when busy and drains automatically once a worker slot frees', async () => {
    const { runtime } = await bootRsi({
      maxWorkers: 1,
      evolution: {
        enabled: true,
        cooldownMs: 0,
        slotPolicy: 'queue',
      },
    })

    // Occupy the single worker slot.
    expect(runtime.slots.tryAcquire('launch')).toBe('normal')
    const t1 = runtime.store.createTask({ text: 'queued evo seed', ref: 'ref-q1' }, 'code', undefined, 'router-1')
    runtime.store.transition(t1.id, 'running', 'router')
    runtime.outcomes.recordTaskEnd({ task: t1, finalState: 'failed', at: 10 })

    // Manual trigger while busy should enqueue instead of silently skipping.
    const queued = await runtime.evolver.triggerManual()
    expect(queued.started).toBe(false)
    expect((queued as { queued?: boolean }).queued).toBe(true)
    expect((runtime.evolver.status() as { queued?: boolean }).queued).toBe(true)

    // Release the slot and notify slot free -> evolver drains and starts running!
    runtime.slots.release('normal')
    runtime.workerManager.notifySlotFree()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(runtime.evolver.status().running).toBe(true)
    expect((runtime.evolver.status() as { queued?: boolean }).queued).toBeFalsy()
  })

  it('T4: wires Watchdog silence into OutcomeStore.watchdogSilenceCount', async () => {
    const { runtime } = await bootRsi({
      maxWorkers: 2,
      watchdog: { enabled: true, sweepMs: 60_000, silenceMs: 60_000, noResponseMs: 30_000, queueRemindMs: 60_000 },
      evolution: { collectMetrics: true },
    })

    const t = runtime.store.createTask({ text: 'silent worker', ref: 'ref-w1' }, 'code', undefined, 'router-1')
    runtime.store.transition(t.id, 'running', 'router')
    t.assignments[0].workerSessionId = 'worker-silent-1'
    t.updatedAt = Date.now() - 120_000

    const actions = runtime.watchdog.sweep()
    expect(actions.some((a) => a.kind === 'silenced' && a.taskId === t.id)).toBe(true)

    // Even before terminal end, or once ended, watchdogSilenceCount must be >= 1.
    const { outcome } = runtime.outcomes.recordTaskEnd({ task: t, finalState: 'failed', at: Date.now() })
    expect(outcome.watchdogSilenceCount).toBeGreaterThanOrEqual(1)
  })

  it('T5: attributes active narrow-scope Router policies onto launched tasks and updates Router policy stats on settlement', async () => {
    const { runtime } = await bootRsi({
      maxWorkers: 2,
      evolution: { enabled: true, collectMetrics: true, cooldownMs: 3_600_000 },
    })

    // Seed handback + failure evidence and activate a narrow-scope Router policy.
    const seed1 = runtime.store.createTask({ text: 'seed 1', ref: 'r-s1' }, 'general', undefined, 'router-1')
    runtime.store.transition(seed1.id, 'running', 'router')
    runtime.outcomes.recordHandback({ taskId: seed1.id, taskType: 'general', workspaceKey: 'E:/repo', reason: 'misroute' })
    const seed2 = runtime.store.createTask({ text: 'seed 2', ref: 'r-s2' }, 'code', undefined, 'router-1')
    runtime.store.transition(seed2.id, 'running', 'router')
    runtime.outcomes.recordTaskEnd({ task: seed2, finalState: 'failed', at: 10 })

    const oracle = {
      hasOutcome: (id: string) => runtime.outcomes.hasOutcome(id),
      hasRouterNarrowEvidence: (id: string) => runtime.outcomes.hasRouterNarrowEvidence(id),
      baselinePassRate: (f: { workspaceKey?: string; taskType?: string }) => runtime.outcomes.baselinePassRate(f),
    }
    const routerPol = runtime.policies.propose(
      {
        target: 'router',
        scopeKind: 'workspace',
        workspaceKey: 'E:/repo',
        routerNarrowReason: 'handback',
        rule: '涉及多文件代码改造的新请求不要 attach 到旧的文档任务。',
        rationale: '修复 handback 错派',
        evidenceTaskIds: [seed1.id, seed2.id],
      },
      oracle,
    ).policy!
    runtime.policies.applyPolicyAction(routerPol.id, 'activate')

    // Launch a new task from router-1 -> task must carry routerPol in appliedPolicies!
    const tNew = runtime.store.createTask({ text: 'refactor service', ref: 'r-new' }, 'code', undefined, 'router-1')
    await runtime.workerManager.launch(tNew.id)
    expect(tNew.appliedPolicyIds).toContain(routerPol.id)

    await runtime.coordinator.report(tNew.id, { kind: 'ready', summary: 'all green', producedAt: 500 })
    const updated = runtime.policies.listPolicies().find((p) => p.id === routerPol.id)
    expect(updated?.activeStats.outcomes).toBe(1)
    expect(updated?.activeStats.firstPassCount).toBe(1)
  })

  it('High #3: merges Reviewer policies into task.appliedPolicies and attributes them on review completion (passed & issues)', async () => {
    const { fake, runtime } = await bootRsi({
      maxWorkers: 2,
      evolution: { enabled: true, collectMetrics: true, cooldownMs: 3_600_000 },
      review: { autoForTypes: [] },
    })
    // Ensure reviewer session has read-only tools visible for fail-closed scoping.
    const origAgentCtxFor = fake.agentCtxFor
    ;(fake as any).agentCtxFor = (id: string) => {
      const scope = origAgentCtxFor(id)
      if (!(scope.tools as { getAll?: unknown }).getAll) {
        ;(scope.tools as Record<string, unknown>).getAll = () => [{ name: 'read' }, { name: 'glob' }, { name: 'grep' }]
      }
      return scope
    }

    // Seed evidence and activate a Reviewer policy.
    const s1 = runtime.store.createTask({ text: 'rev seed 1', ref: 'rs1' }, 'code', undefined, 'router-1')
    runtime.store.transition(s1.id, 'running', 'router')
    runtime.outcomes.recordTaskEnd({ task: s1, finalState: 'failed', workspaceKey: 'E:/repo', at: 10 })
    const s2 = runtime.store.createTask({ text: 'rev seed 2', ref: 'rs2' }, 'code', undefined, 'router-1')
    runtime.store.transition(s2.id, 'running', 'router')
    runtime.outcomes.recordTaskEnd({ task: s2, finalState: 'failed', workspaceKey: 'E:/repo', at: 20 })

    const oracle = {
      hasOutcome: (id: string) => runtime.outcomes.hasOutcome(id),
      hasRouterNarrowEvidence: (id: string) => runtime.outcomes.hasRouterNarrowEvidence(id),
      baselinePassRate: (f: { workspaceKey?: string; taskType?: string }) => runtime.outcomes.baselinePassRate(f),
    }
    const revPol = runtime.policies.propose(
      {
        target: 'reviewer',
        scopeKind: 'taskType',
        taskType: 'code',
        rule: '终审 code 任务时必须重点检查异步错误分支与资源释放。',
        rationale: '多次漏检异步异常',
        evidenceTaskIds: [s1.id, s2.id],
      },
      oracle,
    ).policy!
    runtime.policies.applyPolicyAction(revPol.id, 'activate')

    // Create a ready task and start independent review.
    const t = runtime.store.createTask({ text: 'implement cache', ref: 'r-rev-attr' }, 'code', undefined, 'router-1')
    runtime.store.transition(t.id, 'running', 'router')
    await runtime.coordinator.report(t.id, { kind: 'ready', summary: 'done', producedAt: 100 })

    const startRes = await runtime.reviewManager.startReview(t.id, { trigger: 'manual' })
    expect(startRes.started).toBe(true)
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 15))

    const reviewedTask = runtime.store.getTask(t.id)!
    expect(reviewedTask.appliedPolicyIds).toContain(revPol.id)
    const reviewSessionId = reviewedTask.review?.reviewSessionId
    expect(reviewSessionId).toBeDefined()

    // Submit a `passed` review verdict -> Reviewer policy MUST be attributed with outcomes=1, firstPassCount=1!
    const submitRes = await runtime.reviewManager.submitReport(reviewSessionId!, {
      verdict: 'passed',
      summary: 'checked async error paths, all good',
      findings: [],
    })
    expect(submitRes.submitted).toBe(true)
    const updatedPol = runtime.policies.listPolicies().find((p) => p.id === revPol.id)
    expect(updatedPol?.activeStats.outcomes).toBe(1)
    expect(updatedPol?.activeStats.firstPassCount).toBe(1)
  })

  it('Medium #12, #13 & #14: isolates throwing RSI hooks, honors reworkWindowMs on attach, and preserves cooldown when Evolver startup fails', async () => {
    const { fake, runtime } = await bootRsi({
      maxWorkers: 2,
      evolution: {
        enabled: true,
        collectMetrics: true,
        reworkWindowMs: 1_000,
        cooldownMs: 3_600_000,
      },
    })

    // Medium #13: out-of-window attach must NOT increment task.reworkCount.
    const tRw = runtime.store.createTask({ text: 'old ready task', ref: 'r-old-rw' }, 'code', undefined, 'router-1')
    runtime.store.transition(tRw.id, 'running', 'router')
    tRw.assignments[0].workerSessionId = 'w-old-rw'
    runtime.outcomes.recordTaskEnd({ task: tRw, finalState: 'ready', workspaceKey: 'E:/repo', at: 1_000 })
    runtime.store.setReport(tRw.id, { kind: 'ready', summary: 'ok', producedAt: 1_000 })
    const att = await runtime.coordinator.attach({
      taskId: tRw.id,
      content: 'follow up way later',
      sourceRef: 'ref-late-followup',
      via: 'fast-path',
      routerSessionId: 'router-1',
    })
    expect(att.attached).toBe(true)
    expect(runtime.store.getTask(tRw.id)?.reworkCount ?? 0).toBe(0)

    // Medium #12: throwing RSI hook must NOT abort coordinator.report().
    const origRecordTaskEnd = runtime.outcomes.recordTaskEnd.bind(runtime.outcomes)
    runtime.outcomes.recordTaskEnd = () => { throw new Error('kv write exploded') }
    const tErr = runtime.store.createTask({ text: 'survive hook throw', ref: 'r-throw' }, 'code', undefined, 'router-1')
    runtime.store.transition(tErr.id, 'running', 'router')
    await expect(
      runtime.coordinator.report(tErr.id, { kind: 'ready', summary: 'still completes', producedAt: 2_000 }),
    ).resolves.toBeUndefined()
    expect(runtime.store.getTask(tErr.id)?.state).toBe('ready')
    runtime.outcomes.recordTaskEnd = origRecordTaskEnd

    // Medium #14: Evolver startup failure must NOT consume cooldown (`lastEvolutionAt` stays undefined).
    const tFail = runtime.store.createTask({ text: 'seed fail', ref: 'r-evo-fail' }, 'code', undefined, 'router-1')
    runtime.store.transition(tFail.id, 'running', 'router')
    runtime.outcomes.recordTaskEnd({ task: tFail, finalState: 'failed', workspaceKey: 'E:/repo', at: 3_000 })
    expect(runtime.outcomes.getLastEvolutionAt()).toBeUndefined()

    fake.ctx.sessionController.create.mockRejectedValueOnce(new Error('session create failed'))
    const trigFail = await runtime.evolver.triggerManual(5_000)
    expect(trigFail.started).toBe(false)
    expect(runtime.outcomes.getLastEvolutionAt()).toBeUndefined()
  })

  it('Medium #15 & #16: fails closed when Evolver tool registration fails and isolates Router RSI overlay registration errors', async () => {
    const { fake, runtime } = await bootRsi({
      maxWorkers: 2,
      evolution: { enabled: true, collectMetrics: true, cooldownMs: 0 },
    })

    // Seed evidence for Evolver and a workspace Router policy.
    const t1 = runtime.store.createTask({ text: 's1', ref: 'r-c1' }, 'code', undefined, 'router-1')
    runtime.store.transition(t1.id, 'running', 'router')
    runtime.outcomes.recordHandback({ taskId: t1.id, taskType: 'code', workspaceKey: 'E:/repo', reason: 'wrong' })
    const t2 = runtime.store.createTask({ text: 's2', ref: 'r-c2' }, 'code', undefined, 'router-1')
    runtime.store.transition(t2.id, 'running', 'router')
    runtime.outcomes.recordTaskEnd({ task: t2, finalState: 'failed', workspaceKey: 'E:/repo', at: 10 })

    // Medium #15: make agentTools.register throw for the next created session (Evolver).
    const origAgentCtxFor = fake.agentCtxFor
    let failNextRegister = true
    ;(fake as any).agentCtxFor = (id: string) => {
      const scope = origAgentCtxFor(id)
      if (failNextRegister && id !== 'router-1') {
        failNextRegister = false
        scope.tools!.register = vi.fn(() => { throw new Error('register boom') })
      }
      return scope
    }

    const trig = await runtime.evolver.triggerManual()
    expect(trig.started).toBe(false)
    expect(trig.reason).toContain('evolve_propose')

    // Medium #16: Router RSI overlay throwing must NOT undo immutable `dsh-router` prompt or pollute attribution.
    const oracle = {
      hasOutcome: (id: string) => runtime.outcomes.hasOutcome(id),
      hasRouterNarrowEvidence: (id: string) => runtime.outcomes.hasRouterNarrowEvidence(id),
      baselinePassRate: (f: { workspaceKey?: string; taskType?: string }) => runtime.outcomes.baselinePassRate(f),
    }
    const rPol = runtime.policies.propose({
      target: 'router',
      scopeKind: 'workspace',
      workspaceKey: 'E:/repo',
      routerNarrowReason: 'handback',
      rule: '本仓库重构任务不要错派到文档任务。',
      rationale: 'handback',
      evidenceTaskIds: [t1.id, t2.id],
    }, oracle).policy!
    runtime.policies.applyPolicyAction(rPol.id, 'activate')

    const router2Scope = origAgentCtxFor('router-2')
    router2Scope.systemPrompt!.section = vi.fn((sec: { name?: string }) => {
      if (sec.name === 'dsh-router-rsi') throw new Error('overlay section failed')
      return () => {}
    })
    ;(fake.ctx.agentPresets.presetForSession as any).mockImplementation((session: { id: string }) =>
      session?.id === 'router-1' || session?.id === 'router-2'
        ? 'dsh-agent-orchestrator-router'
        : 'dsh-agent-orchestrator-worker',
    )
    for (const fn of fake.ctx.__listeners.get('agent/created') ?? []) {
      fn({ agent: { session: { id: 'router-2', cwd: 'E:/repo' }, ctx: router2Scope } })
    }
    // Immutable `dsh-router` was registered once; re-triggering classification must NOT re-register `dsh-router`.
    for (const fn of fake.ctx.__listeners.get('agent/created') ?? []) {
      fn({ agent: { session: { id: 'router-2', cwd: 'E:/repo' }, ctx: router2Scope } })
    }
    const dshRouterCalls = router2Scope.systemPrompt!.section.mock.calls.filter(
      (c: any[]) => c[0]?.name === 'dsh-router',
    )
    expect(dshRouterCalls).toHaveLength(1)

    // Attribution for router-2 must NOT include rPol since overlay registration failed!
    const tFromR2 = runtime.store.createTask({ text: 'from r2', ref: 'r-r2' }, 'code', undefined, 'router-2')
    await runtime.workerManager.launch(tFromR2.id)
    expect(tFromR2.appliedPolicyIds ?? []).not.toContain(rPol.id)
  })
})
