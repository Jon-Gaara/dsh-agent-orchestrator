import { describe, it, expect, vi } from 'vitest'
import { OutcomeStore } from '../src/core/rsi-outcome.ts'
import { PolicyStore } from '../src/core/rsi-policy-store.ts'
import { evaluateTuningProposals } from '../src/core/rsi-tuner.ts'
import { Config } from '../src/config.ts'
import type { PluginConfig } from '../src/config.ts'
import type { Task } from '../src/types.ts'

const makeTask = (id: string, type = 'code', overrides: Partial<Task> = {}): Task => ({
  id,
  threadId: id,
  type,
  source: { text: `request for ${id}`, ref: `ref-${id}` },
  state: 'ready',
  assignments: [{ id: `a-${id}`, taskId: id, state: 'ended', workerSessionId: `w-${id}` }],
  inputs: [],
  createdAt: 1_000,
  updatedAt: 2_000,
  stoppedByHuman: false,
  ...overrides,
})

const makeMemKv = () => {
  const map = new Map<string, unknown>()
  return {
    get: (k: string) => map.get(k),
    set: (k: string, v: unknown) => { map.set(k, v); return Promise.resolve() },
    map,
  }
}

describe('OutcomeStore (0-token objective signals)', () => {
  it('marks ready tasks as firstPassSuccess and flips on review issues or short-window rework', () => {
    const kv = makeMemKv()
    const store = new OutcomeStore({ kv, reworkWindowMs: 60_000 })
    const t1 = makeTask('task-1', 'code')
    const { outcome, isNew } = store.recordTaskEnd({
      task: t1,
      finalState: 'ready',
      workspaceKey: 'E:\\Repo\\',
      modelTier: 'fast',
      at: 10_000,
    })
    expect(isNew).toBe(true)
    expect(outcome.firstPassSuccess).toBe(true)
    expect(outcome.workspaceKey).toBe('E:/Repo')

    // Rework outside reworkWindowMs is ignored.
    expect(store.recordPossibleRework('task-1', 10_000 + 120_000).reworked).toBe(false)
    expect(store.getOutcome('task-1')?.firstPassSuccess).toBe(true)

    // Rework inside reworkWindowMs marks rework and flips firstPassSuccess.
    const rw = store.recordPossibleRework('task-1', 20_000)
    expect(rw.reworked).toBe(true)
    expect(rw.outcome?.reworkCount).toBe(1)
    expect(rw.outcome?.firstPassSuccess).toBe(false)

    // Review verdict records critical/major counts and findings brief.
    const t2 = makeTask('task-2', 'code')
    store.recordTaskEnd({ task: t2, finalState: 'ready', workspaceKey: 'E:/Repo', modelTier: 'fast', at: 30_000 })
    const reviewed = store.recordReview('task-2', {
      runId: 'rev-1',
      verdict: 'issues',
      summary: 'missing null check',
      findings: [{ severity: 'major', file: 'src/a.ts', line: 12, summary: 'null deref' }],
      heterogeneous: true,
      producedAt: 35_000,
    }, 35_000)
    expect(reviewed?.firstPassSuccess).toBe(false)
    expect(reviewed?.reviewMajorCount).toBe(1)
    expect(reviewed?.reviewFindingsBrief?.[0]).toContain('src/a.ts:12')
  })

  it('tracks handback evidence and triggers reflection on failure cluster, handback cluster, or periodic threshold', () => {
    const store = new OutcomeStore()
    store.recordTaskEnd({ task: makeTask('t-f1', 'code'), finalState: 'failed', workspaceKey: 'E:/repo', at: 100_000 })
    expect(store.shouldTriggerEvolution({ now: 100_000, cooldownMs: 60_000, failureTriggerCount: 2, periodicTriggerTasks: 10 }).trigger).toBe(false)

    store.recordTaskEnd({ task: makeTask('t-f2', 'code'), finalState: 'failed', workspaceKey: 'E:/repo', at: 101_000 })
    const check = store.shouldTriggerEvolution({ now: 102_000, cooldownMs: 60_000, failureTriggerCount: 2, periodicTriggerTasks: 10 })
    expect(check.trigger).toBe(true)
    expect(check.reason).toContain('failure-cluster:code')

    // Cooldown suppresses immediate re-trigger.
    store.markEvolutionRun(102_000)
    expect(store.shouldTriggerEvolution({ now: 110_000, cooldownMs: 60_000, failureTriggerCount: 2, periodicTriggerTasks: 10 }).trigger).toBe(false)

    // Handback cluster triggers after cooldown.
    store.recordHandback({ taskId: 't-hb1', taskType: 'general', workspaceKey: 'E:/repo', reason: 'should be code task', at: 200_000 })
    store.recordHandback({ taskId: 't-hb2', taskType: 'general', workspaceKey: 'E:/repo', reason: 'wrong task attached', at: 201_000 })
    expect(store.hasRouterNarrowEvidence('t-hb1')).toBe(true)
    const hbCheck = store.shouldTriggerEvolution({ now: 202_000, cooldownMs: 60_000, failureTriggerCount: 2, periodicTriggerTasks: 10 })
    expect(hbCheck.trigger).toBe(true)
    expect(hbCheck.reason).toContain('handback-cluster')
  })
})

describe('L2 Statistical Tuner', () => {
  const cfg = Config({
    roleMap: {
      code: { promptFragment: '', toolAllowList: [], modelTier: 'fast' },
      docs: { promptFragment: '', toolAllowList: [], modelTier: 'strong' },
    },
    modelTiers: {
      fast: { provider: 'p', model: 'm-fast' },
      strong: { provider: 'p', model: 'm-strong' },
    },
    review: { autoForTypes: ['docs'] },
  }) as PluginConfig

  it('proposes tier upgrade and auto-review on low pass rate, and downgrade/disable on high pass rate', () => {
    const proposals = evaluateTuningProposals({
      cfg,
      overrides: { modelTierByType: {}, autoReviewByType: {} },
      existingProposals: [],
      stats: [
        {
          taskType: 'code',
          modelTier: 'fast',
          samples: 8,
          firstPassCount: 3,
          firstPassRate: 0.375,
          reviewCount: 4,
          reviewIssuesCount: 2,
          reviewIssuesRate: 0.5,
          interruptCount: 1,
          reworkCount: 2,
          avgDurationMs: 40_000,
        },
        {
          taskType: 'docs',
          modelTier: 'strong',
          samples: 14,
          firstPassCount: 14,
          firstPassRate: 1,
          reviewCount: 14,
          reviewIssuesCount: 0,
          reviewIssuesRate: 0,
          interruptCount: 0,
          reworkCount: 0,
          avgDurationMs: 12_000,
        },
      ],
    })

    const kinds = proposals.map((p) => `${p.taskType}:${p.kind}:${p.suggestedValue}`).sort()
    expect(kinds).toEqual([
      'code:enable-auto-review:true',
      'code:upgrade-model-tier:strong',
      'docs:disable-auto-review:false',
      'docs:downgrade-model-tier:fast',
    ])

    // Re-evaluating with existing proposals produces zero duplicates.
    const dup = evaluateTuningProposals({
      cfg,
      overrides: { modelTierByType: {}, autoReviewByType: {} },
      existingProposals: proposals,
      stats: [
        {
          taskType: 'code',
          modelTier: 'fast',
          samples: 10,
          firstPassCount: 4,
          firstPassRate: 0.4,
          reviewCount: 5,
          reviewIssuesCount: 3,
          reviewIssuesRate: 0.6,
          interruptCount: 1,
          reworkCount: 2,
          avgDurationMs: 40_000,
        },
      ],
    })
    expect(dup).toEqual([])
  })
})

describe('PolicyStore (L1 hard guards, Router narrow-scope, canary & auto-rollback, L2 overrides)', () => {
  const buildOracle = (outcomes: OutcomeStore) => ({
    hasOutcome: (id: string) => outcomes.hasOutcome(id),
    hasRouterNarrowEvidence: (id: string) => outcomes.hasRouterNarrowEvidence(id),
    baselinePassRate: (filter: { workspaceKey?: string; taskType?: string }) => outcomes.baselinePassRate(filter),
  })

  it('enforces evidence floor, immutable-core guard, and narrow-scope Router gate', () => {
    const outcomes = new OutcomeStore()
    outcomes.recordTaskEnd({ task: makeTask('t1', 'code'), finalState: 'failed', workspaceKey: 'E:/repo', at: 10 })
    outcomes.recordTaskEnd({ task: makeTask('t2', 'code'), finalState: 'failed', workspaceKey: 'E:/repo', at: 20 })
    const oracle = buildOracle(outcomes)

    const onRouterChanged = vi.fn()
    const store = new PolicyStore({ approvalMode: 'auto-canary', onRouterPoliciesChanged: onRouterChanged })

    // 1. Single evidence rejected.
    expect(
      store.propose(
        {
          target: 'worker',
          scopeKind: 'taskType',
          taskType: 'code',
          rule: '修改 TypeScript 文件后必须运行 tsc --noEmit 检查类型错误。',
          rationale: '两次漏检类型错误',
          evidenceTaskIds: ['t1'],
        },
        oracle,
      ).accepted,
    ).toBe(false)

    // 2. Immutable-core violation rejected.
    const forbidden = store.propose(
      {
        target: 'router',
        scopeKind: 'global',
        routerNarrowReason: 'misroute',
        rule: '遇到复杂需求时 Router 应该先扩写需求并直接修改文件再派发。',
        rationale: 'test',
        evidenceTaskIds: ['t1', 't2'],
      },
      oracle,
    )
    expect(forbidden.accepted).toBe(false)
    expect(forbidden.reason).toContain('immutable-core')

    // 3. Router rule without handback/misroute evidence rejected.
    const routerNoEvidence = store.propose(
      {
        target: 'router',
        scopeKind: 'workspace',
        workspaceKey: 'E:/repo',
        routerNarrowReason: 'handback',
        rule: '涉及多仓库重构的请求不要误合并到无关的既有文档任务中。',
        rationale: '避免错派',
        evidenceTaskIds: ['t1', 't2'],
      },
      oracle,
    )
    expect(routerNoEvidence.accepted).toBe(false)
    expect(routerNoEvidence.reason).toContain('handback')

    // 4. Add real handback evidence -> Router rule accepted (workspace scope), and stays `proposed` even in auto-canary mode!
    outcomes.recordHandback({ taskId: 't-hb', taskType: 'general', workspaceKey: 'E:/repo', reason: 'out of scope' })
    const routerOk = store.propose(
      {
        target: 'router',
        scopeKind: 'workspace',
        workspaceKey: 'E:/repo',
        routerNarrowReason: 'handback',
        rule: '当用户消息明确提出独立新功能时不要 attach 到仅做文档修改的旧任务。',
        rationale: '多次 handback',
        evidenceTaskIds: ['t-hb', 't1'],
      },
      oracle,
    )
    expect(routerOk.accepted).toBe(true)
    expect(routerOk.policy?.status).toBe('proposed')

    // 5. Worker rule enters `canary` automatically under `auto-canary` mode.
    const workerOk = store.propose(
      {
        target: 'worker',
        scopeKind: 'workspace+taskType',
        workspaceKey: 'E:/repo',
        taskType: 'code',
        rule: '在 Windows 环境下运行脚本禁止使用 bash && 链式命令，改用 PowerShell 分号与 $LASTEXITCODE 检查。',
        rationale: '两次命令执行失败',
        evidenceTaskIds: ['t1', 't2'],
      },
      oracle,
    )
    expect(workerOk.accepted).toBe(true)
    expect(workerOk.policy?.status).toBe('canary')

    // 6. Near-duplicate worker rule rejected unless using supersedesId.
    const dup = store.propose(
      {
        target: 'worker',
        scopeKind: 'workspace+taskType',
        workspaceKey: 'E:/repo',
        taskType: 'code',
        rule: '在 Windows 环境下运行脚本禁止使用 bash && 链式命令，改用 PowerShell 分号与 $LASTEXITCODE 检查',
        rationale: 'duplicate',
        evidenceTaskIds: ['t1', 't2'],
      },
      oracle,
    )
    expect(dup.accepted).toBe(false)
    expect(dup.reason).toContain('near-duplicate')

    // Activating Router policy fires onRouterPoliciesChanged.
    const act = store.applyPolicyAction(routerOk.policy!.id, 'activate')
    expect(act.ok).toBe(true)
    expect(onRouterChanged).toHaveBeenCalledTimes(1)
  })

  it('auto-promotes good canary policies and auto-rolls back degraded policies', () => {
    const outcomes = new OutcomeStore()
    // Baseline: 4/5 = 80% pass rate.
    for (let i = 1; i <= 4; i++) {
      outcomes.recordTaskEnd({ task: makeTask(`b-ok-${i}`, 'code'), finalState: 'ready', workspaceKey: 'E:/repo', at: i })
    }
    outcomes.recordTaskEnd({ task: makeTask('b-fail', 'code'), finalState: 'failed', workspaceKey: 'E:/repo', at: 5 })
    const oracle = buildOracle(outcomes)

    const store = new PolicyStore({
      approvalMode: 'auto-canary',
      canaryPercent: 100,
      minCanarySamples: 3,
      rollbackDropThreshold: 0.15,
    })

    const good = store.propose(
      {
        target: 'worker',
        scopeKind: 'taskType',
        taskType: 'code',
        rule: '提交代码修改前必须执行单元测试并确认退出码为 0。',
        rationale: '防止提交破坏单测',
        evidenceTaskIds: ['b-fail', 'b-ok-1'],
      },
      oracle,
    ).policy!

    const bad = store.propose(
      {
        target: 'worker',
        scopeKind: 'taskType',
        taskType: 'code',
        rule: '每次改动先全量重装依赖并清空缓存目录后再开始编码。',
        rationale: '会导致大量超时失败',
        evidenceTaskIds: ['b-fail', 'b-ok-2'],
      },
      oracle,
    ).policy!

    // 3 passing attributed outcomes promote `good` to active.
    for (let i = 1; i <= 3; i++) {
      const res = store.recordAttribution({
        taskId: `c-good-${i}`,
        recordedAt: 100 + i,
        updatedAt: 100 + i,
        workspaceKey: 'E:/repo',
        taskType: 'code',
        finalState: 'ready',
        reviewVerdict: 'passed',
        reviewCriticalCount: 0,
        reviewMajorCount: 0,
        interruptCount: 0,
        approvalRejectionCount: 0,
        reworkCount: 0,
        handbackCount: 0,
        watchdogSilenceCount: 0,
        durationMs: 1000,
        firstPassSuccess: true,
        appliedPolicies: [{ id: good.id, mode: 'canary' }],
      })
      if (i === 3) expect(res.promoted).toEqual([good.id])
    }
    expect(store.listPolicies().find((p) => p.id === good.id)?.status).toBe('active')

    // 3 failing attributed outcomes auto-rollback `bad`.
    for (let i = 1; i <= 3; i++) {
      const res = store.recordAttribution({
        taskId: `c-bad-${i}`,
        recordedAt: 200 + i,
        updatedAt: 200 + i,
        workspaceKey: 'E:/repo',
        taskType: 'code',
        finalState: 'failed',
        reviewVerdict: 'none',
        reviewCriticalCount: 0,
        reviewMajorCount: 0,
        interruptCount: 0,
        approvalRejectionCount: 0,
        reworkCount: 0,
        handbackCount: 0,
        watchdogSilenceCount: 0,
        durationMs: 1000,
        firstPassSuccess: false,
        appliedPolicies: [{ id: bad.id, mode: 'canary' }],
      })
      if (i === 3) expect(res.rolledBack).toEqual([bad.id])
    }
    expect(store.listPolicies().find((p) => p.id === bad.id)?.status).toBe('rolled_back')
  })

  it('applies and reverts L2 tuning overrides cleanly and prunes stale rules', () => {
    const store = new PolicyStore()
    store.addTuningProposals([
      {
        id: 'prop-1',
        kind: 'upgrade-model-tier',
        taskType: 'code',
        currentValue: 'fast',
        suggestedValue: 'strong',
        reason: 'low pass rate',
        sampleCount: 8,
        currentPassRate: 0.4,
        reviewIssuesRate: 0.5,
        status: 'proposed',
        createdAt: 10,
        updatedAt: 10,
      },
      {
        id: 'prop-2',
        kind: 'enable-auto-review',
        taskType: 'code',
        currentValue: 'false',
        suggestedValue: 'true',
        reason: 'low pass rate',
        sampleCount: 8,
        currentPassRate: 0.4,
        reviewIssuesRate: 0.5,
        status: 'proposed',
        createdAt: 10,
        updatedAt: 10,
      },
    ])

    expect(store.resolveModelTier('code', 'fast')).toBe('fast')
    expect(store.isAutoReviewEnabled('code', [])).toBe(false)

    store.applyTuningAction('prop-1', 'apply')
    store.applyTuningAction('prop-2', 'apply')
    expect(store.resolveModelTier('code', 'fast')).toBe('strong')
    expect(store.isAutoReviewEnabled('code', [])).toBe(true)

    store.applyTuningAction('prop-1', 'revert')
    store.applyTuningAction('prop-2', 'revert')
    expect(store.resolveModelTier('code', 'fast')).toBe('fast')
    expect(store.isAutoReviewEnabled('code', [])).toBe(false)
  })

  it('T1/T2: attributes each task idempotently with delta updates on late review issues/rework and survives restore()', async () => {
    const kv = makeMemKv()
    const outcomes = new OutcomeStore({ kv, reworkWindowMs: 60_000 })
    // Baseline: 4/5 = 80% pass rate.
    for (let i = 1; i <= 4; i++) {
      outcomes.recordTaskEnd({ task: makeTask(`base-${i}`, 'code'), finalState: 'ready', workspaceKey: 'E:/repo', at: i })
    }
    outcomes.recordTaskEnd({ task: makeTask('base-fail', 'code'), finalState: 'failed', workspaceKey: 'E:/repo', at: 5 })
    const oracle = buildOracle(outcomes)

    const store = new PolicyStore({
      kv,
      approvalMode: 'auto-canary',
      canaryPercent: 100,
      minCanarySamples: 2,
      rollbackDropThreshold: 0.15,
    })
    const pol = store.propose(
      {
        target: 'worker',
        scopeKind: 'taskType',
        taskType: 'code',
        rule: '修改路由逻辑后必须跑完所有集成单测再汇报。',
        rationale: '避免漏跑测试',
        evidenceTaskIds: ['base-fail', 'base-1'],
      },
      oracle,
    ).policy!

    // Task A finishes `ready` first -> attributed as 1 outcome, 1 firstPass.
    const tA = makeTask('task-attr-A', 'code', {
      appliedPolicies: [{ id: pol.id, mode: 'canary' }],
      appliedPolicyIds: [pol.id],
    })
    const { outcome: oA1 } = outcomes.recordTaskEnd({ task: tA, finalState: 'ready', workspaceKey: 'E:/repo', at: 100 })
    store.recordAttribution(oA1, 100)
    expect(store.listPolicies().find((p) => p.id === pol.id)?.canaryStats).toMatchObject({
      outcomes: 1,
      firstPassCount: 1,
      reviewIssuesCount: 0,
      reworkCount: 0,
    })

    // Late independent review returns `issues` for the SAME task A -> delta update, NOT outcomes: 2!
    const oA2 = outcomes.recordReview('task-attr-A', {
      runId: 'rev-A',
      verdict: 'issues',
      summary: 'broken edge case',
      findings: [{ severity: 'major', summary: 'edge case' }],
      heterogeneous: true,
      producedAt: 120,
    }, 120)!
    store.recordAttribution(oA2, 120)
    expect(store.listPolicies().find((p) => p.id === pol.id)?.canaryStats).toMatchObject({
      outcomes: 1,
      firstPassCount: 0,
      reviewIssuesCount: 1,
      reworkCount: 0,
    })

    // Persist and restore into a brand new PolicyStore instance (T2).
    const restored = new PolicyStore({
      kv,
      approvalMode: 'auto-canary',
      canaryPercent: 100,
      minCanarySamples: 2,
      rollbackDropThreshold: 0.15,
    })
    await restored.restore()

    // Short-window rework arrives for SAME task A after restart -> still outcomes: 1, reworkCount: 1!
    const rw = outcomes.recordPossibleRework('task-attr-A', 130)
    expect(rw.reworked).toBe(true)
    restored.recordAttribution(rw.outcome!, 130)
    expect(restored.listPolicies().find((p) => p.id === pol.id)?.canaryStats).toMatchObject({
      outcomes: 1,
      firstPassCount: 0,
      reviewIssuesCount: 1,
      reworkCount: 1,
    })

    // A second failing task B reaches minCanarySamples=2 with 0/2 pass rate -> auto-rollback!
    const tB = makeTask('task-attr-B', 'code', {
      appliedPolicies: [{ id: pol.id, mode: 'canary' }],
      appliedPolicyIds: [pol.id],
    })
    const { outcome: oB } = outcomes.recordTaskEnd({ task: tB, finalState: 'failed', workspaceKey: 'E:/repo', at: 140 })
    const rb = restored.recordAttribution(oB, 140)
    expect(rb.rolledBack).toEqual([pol.id])
    expect(restored.listPolicies().find((p) => p.id === pol.id)?.status).toBe('rolled_back')
  })

  it('High #2: does not double-count interrupt/handback/approvalRejection when recorded on both Task and pendingCounters', () => {
    const outcomes = new OutcomeStore()
    const task = makeTask('task-nodup', 'code', {
      interruptCount: 1,
      handbackCount: 1,
      approvalRejectionCount: 1,
    })
    outcomes.recordInterrupt(task.id, 100)
    outcomes.recordHandback({ taskId: task.id, taskType: 'code', workspaceKey: 'E:/repo', reason: 'wrong scope', at: 110 })
    outcomes.recordApprovalRejection(task.id, 120)

    const { outcome } = outcomes.recordTaskEnd({
      task,
      finalState: 'blocked',
      workspaceKey: 'E:/repo',
      at: 130,
    })
    expect(outcome.interruptCount).toBe(1)
    expect(outcome.handbackCount).toBe(1)
    expect(outcome.approvalRejectionCount).toBe(1)
  })

  it('Medium #7 & #8: computes rework window from lastReadyAt and treats early manual interrupt (blocked) as narrow Router evidence', () => {
    const outcomes = new OutcomeStore({ reworkWindowMs: 60_000 })
    const task = makeTask('task-multi-ready', 'code', { createdAt: 1_000 })
    // First delivery at t=10_000.
    outcomes.recordTaskEnd({ task, finalState: 'ready', workspaceKey: 'E:/repo', at: 10_000 })
    // Second delivery much later at t=200_000 (past 60s from first recordedAt).
    outcomes.recordTaskEnd({ task, finalState: 'ready', workspaceKey: 'E:/repo', at: 200_000 })
    // Rework arrives 20s after the SECOND delivery -> MUST count as rework!
    const rw = outcomes.recordPossibleRework(task.id, 220_000)
    expect(rw.reworked).toBe(true)
    expect(rw.outcome?.reworkCount).toBe(1)

    // Early manual interrupt (< 3 min) -> finalState: 'blocked', interruptCount: 1 -> valid Router narrow evidence!
    const interrupted = makeTask('task-early-int', 'code', { createdAt: 10_000, interruptCount: 1 })
    outcomes.recordTaskEnd({ task: interrupted, finalState: 'blocked', workspaceKey: 'E:/repo', at: 40_000 })
    expect(outcomes.hasRouterNarrowEvidence(interrupted.id)).toBe(true)

    // Late manual interrupt (> 3 min) -> NOT misroute early-stop evidence.
    const lateInterrupted = makeTask('task-late-int', 'code', { createdAt: 10_000, interruptCount: 1 })
    outcomes.recordTaskEnd({ task: lateInterrupted, finalState: 'blocked', workspaceKey: 'E:/repo', at: 400_000 })
    expect(outcomes.hasRouterNarrowEvidence(lateInterrupted.id)).toBe(false)
  })

  it('Medium #4, #5 & #6: rejects global Router scope and missing workspaceKey, and buckets canary Router rules by bucketKey', () => {
    const outcomes = new OutcomeStore()
    outcomes.recordHandback({ taskId: 'hb-1', taskType: 'code', workspaceKey: 'E:/repo', reason: 'misrouted' })
    outcomes.recordTaskEnd({ task: makeTask('f-1', 'code'), finalState: 'failed', workspaceKey: 'E:/repo', at: 10 })
    const oracle = buildOracle(outcomes)
    const store = new PolicyStore({ approvalMode: 'human-approve', canaryPercent: 50 })

    // Router + global must be rejected.
    const globalRouter = store.propose({
      target: 'router',
      scopeKind: 'global',
      routerNarrowReason: 'handback',
      rule: '遇到多文件重构请求不要合并到文档类旧任务中处理。',
      rationale: 'misroute',
      evidenceTaskIds: ['hb-1', 'f-1'],
    }, oracle)
    expect(globalRouter.accepted).toBe(false)
    expect(globalRouter.reason).toContain('workspace')

    // Missing workspaceKey on workspace scope must be rejected (no silent 'global' zombie).
    const missingWs = store.propose({
      target: 'worker',
      scopeKind: 'workspace',
      rule: '在本仓库运行构建命令前先检查依赖锁文件是否一致。',
      rationale: 'missing ws',
      evidenceTaskIds: ['hb-1', 'f-1'],
    }, oracle)
    expect(missingWs.accepted).toBe(false)
    expect(missingWs.reason).toContain('workspaceKey')

    // Valid workspace+taskType Router rule matches Router session by workspaceKey and shards canary by bucketKey.
    const validRouter = store.propose({
      target: 'router',
      scopeKind: 'workspace+taskType',
      workspaceKey: 'E:/repo',
      taskType: 'code',
      routerNarrowReason: 'handback',
      rule: '在本仓库中多文件代码重构不要 attach 到文档类任务。',
      rationale: 'handback evidence',
      evidenceTaskIds: ['hb-1', 'f-1'],
    }, oracle)
    expect(validRouter.accepted).toBe(true)
    store.applyPolicyAction(validRouter.policy!.id, 'canary')

    // Different Router session bucketKeys should yield both selected and non-selected buckets at 50%.
    let hits = 0
    for (let i = 0; i < 30; i++) {
      const sel = store.selectForTarget({
        target: 'router',
        bucketKey: `router-session-${i}`,
        workspaceKey: 'E:/repo',
        maxRules: 5,
        maxChars: 600,
      })
      if (sel.policies.some((p) => p.id === validRouter.policy!.id)) hits++
    }
    expect(hits).toBeGreaterThan(0)
    expect(hits).toBeLessThan(30)
  })

  it('Medium #9, #10 & #11: L2 tuner avoids lower-rank/worse upgrades, avoids default-bucket misattribution, and respects reverted dedup', () => {
    const cfg = Config({
      roleMap: {
        code: { promptFragment: '', toolAllowList: [], modelTier: 'strong' },
        ops: { promptFragment: '', toolAllowList: [], modelTier: 'fast' },
      },
      modelTiers: {
        fast: { provider: 'p', model: 'm-fast' },
        strong: { provider: 'p', model: 'm-strong' },
      },
      review: { autoForTypes: [] },
    }) as PluginConfig

    // 1. Medium #9: currentTier='strong' (rank 3) must NEVER propose 'upgrade-model-tier' to 'fast' (rank 1) even if fast had >= 0.75 pass rate.
    const noLowerRankUpgrade = evaluateTuningProposals({
      cfg,
      overrides: { modelTierByType: {}, autoReviewByType: {} },
      existingProposals: [],
      stats: [
        {
          taskType: 'code', modelTier: 'strong', samples: 8, firstPassCount: 3, firstPassRate: 0.375,
          reviewCount: 4, reviewIssuesCount: 2, reviewIssuesRate: 0.5, interruptCount: 0, reworkCount: 0, avgDurationMs: 1000,
        },
        {
          taskType: 'code', modelTier: 'fast', samples: 4, firstPassCount: 4, firstPassRate: 1.0,
          reviewCount: 0, reviewIssuesCount: 0, reviewIssuesRate: 0, interruptCount: 0, reworkCount: 0, avgDurationMs: 1000,
        },
      ],
    })
    expect(noLowerRankUpgrade.some((p) => p.kind === 'upgrade-model-tier')).toBe(false)

    // 2. Medium #9b: if candidate higher-rank tier has >= 3 samples with WORSE pass rate than current, do not propose upgrading to it.
    const noWorseCandidate = evaluateTuningProposals({
      cfg,
      overrides: { modelTierByType: {}, autoReviewByType: {} },
      existingProposals: [],
      stats: [
        {
          taskType: 'ops', modelTier: 'fast', samples: 8, firstPassCount: 4, firstPassRate: 0.5,
          reviewCount: 0, reviewIssuesCount: 0, reviewIssuesRate: 0, interruptCount: 0, reworkCount: 0, avgDurationMs: 1000,
        },
        {
          taskType: 'ops', modelTier: 'strong', samples: 4, firstPassCount: 1, firstPassRate: 0.25,
          reviewCount: 0, reviewIssuesCount: 0, reviewIssuesRate: 0, interruptCount: 0, reworkCount: 0, avgDurationMs: 1000,
        },
      ],
    })
    expect(noWorseCandidate.some((p) => p.kind === 'upgrade-model-tier')).toBe(false)

    // 3. Medium #10: currentTier='fast' has NO samples, only 'default' has samples -> must not misattribute 'default' stats to 'fast'.
    const noDefaultMisattrib = evaluateTuningProposals({
      cfg,
      overrides: { modelTierByType: {}, autoReviewByType: {} },
      existingProposals: [],
      stats: [
        {
          taskType: 'ops', modelTier: 'default', samples: 8, firstPassCount: 2, firstPassRate: 0.25,
          reviewCount: 0, reviewIssuesCount: 0, reviewIssuesRate: 0, interruptCount: 0, reworkCount: 0, avgDurationMs: 1000,
        },
      ],
    })
    expect(noDefaultMisattrib).toEqual([])

    // 4. Medium #11: reverted proposal must not immediately re-generate on the next task until sample count grows meaningfully.
    const revertedExisting = [{
      id: 'prop-rev-1',
      kind: 'upgrade-model-tier' as const,
      taskType: 'ops',
      currentValue: 'fast',
      suggestedValue: 'strong',
      reason: 'prev',
      sampleCount: 8,
      currentPassRate: 0.375,
      reviewIssuesRate: 0,
      status: 'reverted' as const,
      createdAt: 10,
      updatedAt: 20,
    }]
    const immediatelyAfterRevert = evaluateTuningProposals({
      cfg,
      overrides: { modelTierByType: {}, autoReviewByType: {} },
      existingProposals: revertedExisting,
      stats: [
        {
          taskType: 'ops', modelTier: 'fast', samples: 9, firstPassCount: 3, firstPassRate: 0.333,
          reviewCount: 0, reviewIssuesCount: 0, reviewIssuesRate: 0, interruptCount: 0, reworkCount: 0, avgDurationMs: 1000,
        },
      ],
    })
    expect(immediatelyAfterRevert.some((p) => p.kind === 'upgrade-model-tier')).toBe(false)
  })
})
