/**
 * Pure deterministic outcome collector for SuperAgent RSI (v1.7).
 *
 * Zero LLM tokens: turns objective Host lifecycle facts (terminal reports,
 * independent review verdicts, in-session stops, approval rejections,
 * short-window rework revivals, watchdog silences, and `worker_handback`
 * misroutes) into rolling `TaskOutcome` records and summary statistics.
 */
import type {
  HandbackEvidence,
  ReviewModelInfo,
  ReviewReport,
  Task,
  TaskOutcome,
  TypeTierStats,
} from '../types.ts'
import type { InjectableKv } from './store-domain.ts'
import { debugLog } from './debug.ts'

export const RSI_OUTCOMES_KEY = 'rsi-outcomes-v1'
export const EARLY_STOP_MISROUTE_MS = 180_000
const MAX_OUTCOMES = 500
const MAX_HANDBACKS = 120
const MAX_SUMMARY_CHARS = 300
const MAX_FINDINGS_BRIEF = 5

export interface RecordTaskEndInput {
  task: Task
  finalState: 'ready' | 'failed' | 'stopped' | 'blocked'
  workspaceKey?: string
  modelTier?: string
  failureSummary?: string
  at?: number
}

interface PersistedOutcomeState {
  outcomes: TaskOutcome[]
  handbacks: HandbackEvidence[]
  lastEvolutionAt?: number
  outcomesSinceLastEvolution: number
}

const normalizeWorkspaceKey = (raw: string | undefined): string => {
  const trimmed = (raw ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  return trimmed.length > 0 ? trimmed : 'global'
}

const clipText = (text: string | undefined, max: number): string | undefined => {
  if (typeof text !== 'string') return undefined
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length === 0) return undefined
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(0, max - 1))}…`
}

const computeFirstPass = (o: Pick<
  TaskOutcome,
  'finalState' | 'reviewVerdict' | 'interruptCount' | 'approvalRejectionCount' | 'reworkCount' | 'handbackCount'
>): boolean =>
  o.finalState === 'ready'
  && o.reviewVerdict !== 'issues'
  && o.reviewVerdict !== 'failed'
  && o.interruptCount === 0
  && o.approvalRejectionCount === 0
  && o.reworkCount === 0
  && o.handbackCount === 0

export class OutcomeStore {
  private outcomes = new Map<string, TaskOutcome>()
  private handbacks: HandbackEvidence[] = []
  private readonly pendingCounters = new Map<string, {
    interruptCount: number
    approvalRejectionCount: number
    watchdogSilenceCount: number
    handbackCount: number
    handbackReasons: string[]
    reworkCount: number
  }>()
  private lastEvolutionAt: number | undefined
  private outcomesSinceLastEvolution = 0
  private readonly kv: InjectableKv | undefined
  private readonly reworkWindowMs: number
  private readonly earlyStopMs: number

  constructor(options: { kv?: InjectableKv; reworkWindowMs?: number; earlyStopMs?: number } = {}) {
    this.kv = options.kv
    this.reworkWindowMs = Math.max(0, options.reworkWindowMs ?? 900_000)
    this.earlyStopMs = Math.max(0, options.earlyStopMs ?? EARLY_STOP_MISROUTE_MS)
  }

  async restore(): Promise<void> {
    if (this.kv === undefined) return
    try {
      const raw = await this.kv.get(RSI_OUTCOMES_KEY)
      if (typeof raw !== 'string' || raw.length === 0) return
      const parsed = JSON.parse(raw) as Partial<PersistedOutcomeState>
      if (Array.isArray(parsed.outcomes)) {
        this.outcomes.clear()
        for (const item of parsed.outcomes.slice(-MAX_OUTCOMES)) {
          if (item && typeof item.taskId === 'string' && item.taskId.length > 0) {
            this.outcomes.set(item.taskId, item)
          }
        }
      }
      if (Array.isArray(parsed.handbacks)) {
        this.handbacks = parsed.handbacks.slice(-MAX_HANDBACKS)
      }
      if (typeof parsed.lastEvolutionAt === 'number') {
        this.lastEvolutionAt = parsed.lastEvolutionAt
      }
      if (typeof parsed.outcomesSinceLastEvolution === 'number' && parsed.outcomesSinceLastEvolution >= 0) {
        this.outcomesSinceLastEvolution = parsed.outcomesSinceLastEvolution
      }
    } catch (error) {
      debugLog('rsi: failed to restore outcomes', { message: String(error) })
    }
  }

  private persist(): void {
    if (this.kv === undefined) return
    const payload: PersistedOutcomeState = {
      outcomes: [...this.outcomes.values()].slice(-MAX_OUTCOMES),
      handbacks: this.handbacks.slice(-MAX_HANDBACKS),
      ...(this.lastEvolutionAt !== undefined ? { lastEvolutionAt: this.lastEvolutionAt } : {}),
      outcomesSinceLastEvolution: this.outcomesSinceLastEvolution,
    }
    try {
      void Promise.resolve(this.kv.set(RSI_OUTCOMES_KEY, JSON.stringify(payload))).catch((error) => {
        debugLog('rsi: failed to persist outcomes', { message: String(error) })
      })
    } catch (error) {
      debugLog('rsi: failed to persist outcomes sync', { message: String(error) })
    }
  }

  private getPending(taskId: string) {
    let entry = this.pendingCounters.get(taskId)
    if (entry === undefined) {
      entry = {
        interruptCount: 0,
        approvalRejectionCount: 0,
        watchdogSilenceCount: 0,
        handbackCount: 0,
        handbackReasons: [],
        reworkCount: 0,
      }
      this.pendingCounters.set(taskId, entry)
    }
    return entry
  }

  recordInterrupt(taskId: string, at = Date.now()): TaskOutcome | undefined {
    const existing = this.outcomes.get(taskId)
    if (existing !== undefined) {
      existing.interruptCount += 1
      existing.finalState = 'blocked'
      existing.updatedAt = at
      existing.firstPassSuccess = computeFirstPass(existing)
      this.persist()
      return existing
    }
    this.getPending(taskId).interruptCount += 1
    return undefined
  }

  recordApprovalRejection(taskId: string, at = Date.now()): TaskOutcome | undefined {
    const existing = this.outcomes.get(taskId)
    if (existing !== undefined) {
      existing.approvalRejectionCount += 1
      existing.updatedAt = at
      existing.firstPassSuccess = computeFirstPass(existing)
      this.persist()
      return existing
    }
    this.getPending(taskId).approvalRejectionCount += 1
    return undefined
  }

  recordWatchdogSilence(taskId: string, at = Date.now()): TaskOutcome | undefined {
    const existing = this.outcomes.get(taskId)
    if (existing !== undefined) {
      existing.watchdogSilenceCount += 1
      existing.updatedAt = at
      this.persist()
      return existing
    }
    this.getPending(taskId).watchdogSilenceCount += 1
    return undefined
  }

  recordHandback(params: {
    taskId: string
    taskType: string
    workspaceKey?: string
    reason: string
    at?: number
  }): HandbackEvidence {
    const at = params.at ?? Date.now()
    const cleanReason = clipText(params.reason, 200) ?? 'handback'
    const evidence: HandbackEvidence = {
      taskId: params.taskId,
      taskType: params.taskType || 'general',
      workspaceKey: normalizeWorkspaceKey(params.workspaceKey),
      reason: cleanReason,
      at,
    }
    this.handbacks.push(evidence)
    if (this.handbacks.length > MAX_HANDBACKS) {
      this.handbacks.splice(0, this.handbacks.length - MAX_HANDBACKS)
    }
    const existing = this.outcomes.get(params.taskId)
    if (existing !== undefined) {
      existing.handbackCount += 1
      existing.handbackReasons = [...(existing.handbackReasons ?? []), cleanReason].slice(-5)
      existing.updatedAt = at
      existing.firstPassSuccess = computeFirstPass(existing)
    } else {
      const pending = this.getPending(params.taskId)
      pending.handbackCount += 1
      pending.handbackReasons = [...pending.handbackReasons, cleanReason].slice(-5)
    }
    this.persist()
    return evidence
  }

  /**
   * Called when a previously `ready` task is revived via `attach` or direct Worker input.
   * Within `reworkWindowMs`, this marks the prior delivery as needing rework.
   */
  recordPossibleRework(taskId: string, at = Date.now()): { reworked: boolean; outcome?: TaskOutcome } {
    const existing = this.outcomes.get(taskId)
    if (existing === undefined) return { reworked: false }
    if (existing.finalState !== 'ready') return { reworked: false }
    const readyAt = existing.lastReadyAt ?? existing.recordedAt
    if (this.reworkWindowMs > 0 && at - readyAt > this.reworkWindowMs) {
      return { reworked: false }
    }
    existing.reworkCount += 1
    existing.updatedAt = at
    existing.firstPassSuccess = computeFirstPass(existing)
    this.persist()
    return { reworked: true, outcome: existing }
  }

  recordTaskEnd(input: RecordTaskEndInput): { outcome: TaskOutcome; isNew: boolean } {
    const at = input.at ?? Date.now()
    const { task } = input
    const existing = this.outcomes.get(task.id)
    const pending = this.pendingCounters.get(task.id)
    this.pendingCounters.delete(task.id)

    const workerModel: ReviewModelInfo | undefined = [...task.assignments]
      .reverse()
      .find((a) => a.workerModel !== undefined)?.workerModel

    const appliedPolicies = task.appliedPolicies
      ?? (task.appliedPolicyIds ?? []).map((id) => ({ id, mode: 'active' as const }))

    const interruptCount = Math.max(
      existing?.interruptCount ?? 0,
      task.interruptCount ?? 0,
      pending?.interruptCount ?? 0,
    )
    const approvalRejectionCount = Math.max(
      existing?.approvalRejectionCount ?? 0,
      task.approvalRejectionCount ?? 0,
      pending?.approvalRejectionCount ?? 0,
    )
    const handbackCount = Math.max(
      existing?.handbackCount ?? 0,
      task.handbackCount ?? 0,
      pending?.handbackCount ?? 0,
    )
    const reworkCount = Math.max(
      existing?.reworkCount ?? 0,
      task.reworkCount ?? 0,
      pending?.reworkCount ?? 0,
    )
    const watchdogSilenceCount = (existing?.watchdogSilenceCount ?? 0) + (pending?.watchdogSilenceCount ?? 0)

    const reviewVerdict: TaskOutcome['reviewVerdict'] =
      existing?.reviewVerdict !== undefined && existing.reviewVerdict !== 'none'
        ? existing.reviewVerdict
        : task.review?.report?.verdict ?? (task.review?.state === 'failed' ? 'failed' : 'none')

    const failureSummary =
      input.finalState !== 'ready'
        ? clipText(input.failureSummary ?? task.latestReport?.headline ?? task.latestReport?.summary, MAX_SUMMARY_CHARS)
        : existing?.failureSummary

    const mergedHandbackReasons = [
      ...(existing?.handbackReasons ?? []),
      ...(pending?.handbackReasons ?? []),
    ].slice(-5)

    const lastReadyAt = input.finalState === 'ready' ? at : existing?.lastReadyAt

    const outcome: TaskOutcome = {
      taskId: task.id,
      recordedAt: existing?.recordedAt ?? at,
      ...(lastReadyAt !== undefined ? { lastReadyAt } : {}),
      updatedAt: at,
      workspaceKey: normalizeWorkspaceKey(input.workspaceKey ?? existing?.workspaceKey),
      taskType: task.type || 'general',
      ...(input.modelTier !== undefined
        ? { modelTier: input.modelTier }
        : existing?.modelTier !== undefined
          ? { modelTier: existing.modelTier }
          : {}),
      ...(workerModel !== undefined ? { workerModel } : {}),
      finalState: input.finalState,
      reviewVerdict,
      reviewCriticalCount: existing?.reviewCriticalCount ?? 0,
      reviewMajorCount: existing?.reviewMajorCount ?? 0,
      interruptCount,
      approvalRejectionCount,
      reworkCount,
      handbackCount,
      watchdogSilenceCount,
      durationMs: Math.max(0, at - task.createdAt),
      firstPassSuccess: false,
      appliedPolicies: appliedPolicies.length > 0 ? appliedPolicies : (existing?.appliedPolicies ?? []),
      ...(failureSummary !== undefined ? { failureSummary } : {}),
      ...(existing?.reviewFindingsBrief !== undefined ? { reviewFindingsBrief: existing.reviewFindingsBrief } : {}),
      ...(mergedHandbackReasons.length > 0 ? { handbackReasons: mergedHandbackReasons } : {}),
    }
    outcome.firstPassSuccess = computeFirstPass(outcome)

    const isNew = existing === undefined
    this.outcomes.set(task.id, outcome)
    if (isNew) this.outcomesSinceLastEvolution += 1
    while (this.outcomes.size > MAX_OUTCOMES) {
      const oldestKey = this.outcomes.keys().next().value
      if (oldestKey === undefined) break
      this.outcomes.delete(oldestKey)
    }
    this.persist()
    return { outcome, isNew }
  }

  recordReview(
    taskId: string,
    report: ReviewReport,
    at = Date.now(),
    appliedPolicies?: ReadonlyArray<{ id: string; mode: 'canary' | 'active' }>,
  ): TaskOutcome | undefined {
    const existing = this.outcomes.get(taskId)
    if (existing === undefined) return undefined
    const critical = report.findings.filter((f) => f.severity === 'critical').length
    const major = report.findings.filter((f) => f.severity === 'major').length
    const brief = report.findings
      .slice(0, MAX_FINDINGS_BRIEF)
      .map((f) => `[${f.severity}] ${f.file ? `${f.file}${f.line ? `:${f.line}` : ''} - ` : ''}${f.summary}`)
    existing.reviewVerdict = report.verdict
    existing.reviewCriticalCount = critical
    existing.reviewMajorCount = major
    if (brief.length > 0) existing.reviewFindingsBrief = brief
    if (report.verdict === 'issues' && existing.failureSummary === undefined) {
      existing.failureSummary = clipText(report.summary, MAX_SUMMARY_CHARS)
    }
    if (appliedPolicies !== undefined && appliedPolicies.length > 0) {
      const seen = new Set(existing.appliedPolicies.map((e) => e.id))
      for (const entry of appliedPolicies) {
        if (!seen.has(entry.id)) {
          seen.add(entry.id)
          existing.appliedPolicies.push(entry)
        }
      }
    }
    existing.updatedAt = at
    existing.firstPassSuccess = computeFirstPass(existing)
    this.persist()
    return existing
  }

  getOutcome(taskId: string): TaskOutcome | undefined {
    return this.outcomes.get(taskId)
  }

  hasOutcome(taskId: string): boolean {
    return this.outcomes.has(taskId)
  }

  /**
   * True when `taskId` carries narrow-scope Router evidence (explicit handback
   * or fast human stop / early manual interrupt before completion — i.e.,
   * misroute / wrong-task signal).
   */
  hasRouterNarrowEvidence(taskId: string): boolean {
    if (this.handbacks.some((h) => h.taskId === taskId)) return true
    const o = this.outcomes.get(taskId)
    if (o === undefined) return false
    if (o.handbackCount > 0) return true
    if (o.durationMs > this.earlyStopMs) return false
    // Fast panel stop (`stopped`) or fast in-session manual interrupt (`blocked` + interruptCount > 0).
    return o.finalState === 'stopped' || (o.finalState === 'blocked' && o.interruptCount > 0)
  }

  listOutcomes(): TaskOutcome[] {
    return [...this.outcomes.values()]
  }

  listHandbacks(limit = 20): HandbackEvidence[] {
    return this.handbacks.slice(-Math.max(0, limit))
  }

  recentProblemOutcomes(limit = 12): TaskOutcome[] {
    return [...this.outcomes.values()]
      .filter((o) => !o.firstPassSuccess)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Math.max(1, limit))
  }

  markEvolutionRun(at = Date.now()): void {
    this.lastEvolutionAt = at
    this.outcomesSinceLastEvolution = 0
    this.persist()
  }

  getLastEvolutionAt(): number | undefined {
    return this.lastEvolutionAt
  }

  /**
   * Evaluate whether automatic reflection should fire now.
   */
  shouldTriggerEvolution(options: {
    now?: number
    cooldownMs: number
    failureTriggerCount: number
    periodicTriggerTasks: number
  }): { trigger: boolean; reason?: string } {
    const now = options.now ?? Date.now()
    if (this.lastEvolutionAt !== undefined && now - this.lastEvolutionAt < options.cooldownMs) {
      return { trigger: false }
    }
    const since = this.lastEvolutionAt ?? 0
    const recentWindowStart = Math.max(since, now - 24 * 60 * 60 * 1000)

    // 1. Narrow Router handback cluster (>= 2 handbacks since last run)
    const recentHandbacks = this.handbacks.filter((h) => h.at > recentWindowStart)
    if (recentHandbacks.length >= Math.max(2, options.failureTriggerCount)) {
      return { trigger: true, reason: `handback-cluster:${recentHandbacks.length}` }
    }

    // 2. Per-(workspace, taskType) failure/issues cluster since last run
    const byBucket = new Map<string, number>()
    for (const o of this.outcomes.values()) {
      if (o.updatedAt <= recentWindowStart || o.firstPassSuccess) continue
      const key = `${o.workspaceKey}::${o.taskType}`
      const next = (byBucket.get(key) ?? 0) + 1
      byBucket.set(key, next)
      if (next >= options.failureTriggerCount) {
        return { trigger: true, reason: `failure-cluster:${o.taskType}(${next})` }
      }
    }

    // 3. Periodic review after N new outcomes
    if (options.periodicTriggerTasks > 0 && this.outcomesSinceLastEvolution >= options.periodicTriggerTasks) {
      return { trigger: true, reason: `periodic:${this.outcomesSinceLastEvolution}` }
    }

    return { trigger: false }
  }

  /**
   * Compute baseline first-pass success rate for a scope (used for canary/rollback checks).
   */
  baselinePassRate(filter: { workspaceKey?: string; taskType?: string } = {}): number {
    const matching = [...this.outcomes.values()].filter((o) => {
      if (filter.workspaceKey && o.workspaceKey !== filter.workspaceKey) return false
      if (filter.taskType && o.taskType !== filter.taskType) return false
      return true
    })
    if (matching.length === 0) return 0.75
    const passed = matching.filter((o) => o.firstPassSuccess).length
    return passed / matching.length
  }

  computeTypeTierStats(): TypeTierStats[] {
    const groups = new Map<string, TaskOutcome[]>()
    for (const o of this.outcomes.values()) {
      const tier = o.modelTier ?? 'default'
      const key = `${o.taskType}\0${tier}`
      const list = groups.get(key) ?? []
      list.push(o)
      groups.set(key, list)
    }
    const result: TypeTierStats[] = []
    for (const [, list] of groups) {
      const first = list[0]!
      const samples = list.length
      const firstPassCount = list.filter((o) => o.firstPassSuccess).length
      const reviewed = list.filter((o) => o.reviewVerdict === 'passed' || o.reviewVerdict === 'issues')
      const reviewIssuesCount = reviewed.filter((o) => o.reviewVerdict === 'issues').length
      const interruptCount = list.reduce((sum, o) => sum + o.interruptCount, 0)
      const reworkCount = list.reduce((sum, o) => sum + o.reworkCount, 0)
      const avgDurationMs = Math.round(list.reduce((sum, o) => sum + o.durationMs, 0) / samples)
      result.push({
        taskType: first.taskType,
        modelTier: first.modelTier ?? 'default',
        samples,
        firstPassCount,
        firstPassRate: Number((firstPassCount / samples).toFixed(3)),
        reviewCount: reviewed.length,
        reviewIssuesCount,
        reviewIssuesRate: reviewed.length > 0 ? Number((reviewIssuesCount / reviewed.length).toFixed(3)) : 0,
        interruptCount,
        reworkCount,
        avgDurationMs,
      })
    }
    return result.sort((a, b) => b.samples - a.samples || a.taskType.localeCompare(b.taskType))
  }
}
