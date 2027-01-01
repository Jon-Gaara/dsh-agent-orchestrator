/**
 * Asynchronous isolated RSI Evolver manager (v1.7).
 *
 * Mirrors `ReviewManager`:
 * - Single-flight isolated read-only Evolver sessions tracked in `evolverSessions`
 *   (never written into `task.assignments`).
 * - Shares `WorkerSlots` with `slotPolicy: 'skip-if-busy'` default so reflection
 *   NEVER starves user tasks.
 * - Exposes ONLY `evolve_propose` (zero file/shell/router/worker tools).
 * - Feeds sanitized recent problem outcomes, handback/misroute evidence,
 *   active policies, and L2 `(taskType, modelTier)` stats.
 * - Enforces all PolicyStore hard guards on submission and cleans up slot/timers.
 */
import type { PluginConfig } from '../config.ts'
import { makeEvolveRunId } from '../ids.ts'
import type { WorkerSlots } from '../core/slots.ts'
import type { OutcomeStore } from '../core/rsi-outcome.ts'
import type { PolicyStore, ProposePolicyInput } from '../core/rsi-policy-store.ts'
import { evaluateTuningProposals } from '../core/rsi-tuner.ts'
import type { EvolutionRunStatus, EvolutionSnapshot, EvolutionTriggerResult } from '../types.ts'
import { describeError } from '../core/errors.ts'
import { debugLog } from '../core/debug.ts'
import { fiberTimer } from './dsh-adapter.ts'
import type { SessionBridge, SessionId } from './session-bridge.ts'
import { buildEvolutionAssignment } from './prompts.ts'
import { selectTierModel } from './workspace-root.ts'

export const EVOLVER_ASK_TEXT = [
  '你的进化反思 turn 即将结束，但尚未调用 `evolve_propose` 提交结果。',
  '',
  '请立即调用 `evolve_propose` 提交本次反思结论（若暂无值得新增的重复规律，`addOrUpdate` 可传空数组 `[]` 并在 `summary` 中说明）。',
].join('\n')

const DEFAULT_EVOLVER_TIMEOUT_MS = 300_000
const EVOLVER_SESSIONS_LIMIT = 128

export interface EvolverSessionBinding {
  runId: string
  triggerReason: string
}

export interface EvolverProposalInput {
  summary: string
  addOrUpdate?: ProposePolicyInput[]
  retire?: Array<{ policyId: string; reason: string }>
}

export interface SubmitProposalResult {
  submitted?: boolean
  refused?: boolean
  reason?: string
  runId?: string
  acceptedPolicies?: string[]
  rejectedProposals?: Array<{ rule: string; reason: string }>
  retiredPolicies?: string[]
}

export type TriggerEvolutionResult = EvolutionTriggerResult

export interface EvolverManagerDeps {
  ctx: unknown
  slots: WorkerSlots
  bridge: SessionBridge
  config: PluginConfig
  outcomes: OutcomeStore
  policies: PolicyStore
  resolveDefaultCwd: () => Promise<string>
  onSlotReleased?: () => void
  onSessionRegistered?: (sessionId: string, liveAgent?: unknown) => void
  onError?: (error: unknown) => void
}

export class EvolverManager {
  private readonly evolverSessions = new Map<string, EvolverSessionBinding>()
  private activeRun: {
    runId: string
    sessionId?: SessionId
    slotKind: 'normal' | 'human'
    startedAt: number
    cancelTimer?: () => void
  } | undefined
  private pendingTrigger: { reason: string; queuedAt: number } | undefined
  private lastRunAt: number | undefined
  private lastSummary: string | undefined
  private lastError: string | undefined
  private readonly turnStrikes = new Map<string, number>()
  private readonly scopeErrors = new Map<string, string>()
  private sessionRegisteredListener?: (sessionId: string, liveAgent?: unknown) => void
  private scopeVerifier?: (sessionId: string) => boolean

  constructor(private readonly deps: EvolverManagerDeps) {
    this.sessionRegisteredListener = deps.onSessionRegistered
  }

  setOnSessionRegistered(fn: (sessionId: string, liveAgent?: unknown) => void): void {
    this.sessionRegisteredListener = fn
  }

  setScopeVerifier(fn: (sessionId: string) => boolean): void {
    this.scopeVerifier = fn
  }

  getSession(sessionId: string): EvolverSessionBinding | undefined {
    return this.evolverSessions.get(sessionId)
  }

  isEvolverSession(sessionId: string): boolean {
    return this.evolverSessions.has(sessionId)
  }

  recordScopeFailure(sessionId: string, reason: string): void {
    this.scopeErrors.set(sessionId, reason)
    if (this.activeRun?.sessionId === sessionId) {
      this.finishRun({ error: reason, cancelSession: true })
    }
  }

  /**
   * Run pure 0-token L2 tuning refresh + stale policy pruning. Safe to call
   * whenever outcomes settle, even when LLM reflection (`evolution.enabled`) is off.
   */
  refreshStatisticalLayer(now = Date.now()): number {
    this.deps.policies.pruneStale(now)
    const stats = this.deps.outcomes.computeTypeTierStats()
    const newProposals = evaluateTuningProposals({
      stats,
      cfg: this.deps.config,
      overrides: this.deps.policies.getTuningOverrides(),
      existingProposals: this.deps.policies.listTuningProposals(),
      now,
    })
    return this.deps.policies.addTuningProposals(newProposals)
  }

  /**
   * Automatic trigger check after task completion/review/handback.
   */
  async maybeAutoTrigger(now = Date.now()): Promise<TriggerEvolutionResult> {
    const evoCfg = this.deps.config.evolution
    const tuningAdded = this.refreshStatisticalLayer(now)
    if (evoCfg?.enabled !== true) {
      return { started: false, reason: 'evolution disabled', tuningProposalsAdded: tuningAdded }
    }
    const check = this.deps.outcomes.shouldTriggerEvolution({
      now,
      cooldownMs: evoCfg.cooldownMs ?? 3_600_000,
      failureTriggerCount: evoCfg.failureTriggerCount ?? 2,
      periodicTriggerTasks: evoCfg.periodicTriggerTasks ?? 10,
    })
    if (!check.trigger) {
      return { started: false, reason: 'trigger threshold not met', tuningProposalsAdded: tuningAdded }
    }
    return this.startRun(check.reason ?? 'auto', tuningAdded, now)
  }

  /**
   * Manual trigger from the SuperAgent panel.
   */
  async triggerManual(now = Date.now()): Promise<TriggerEvolutionResult> {
    const tuningAdded = this.refreshStatisticalLayer(now)
    if (this.deps.config.evolution?.enabled !== true) {
      return {
        started: false,
        reason: 'evolution.enabled is false (L2 statistical tuning refreshed)',
        tuningProposalsAdded: tuningAdded,
      }
    }
    return this.startRun('manual', tuningAdded, now)
  }

  private async startRun(
    triggerReason: string,
    tuningProposalsAdded: number,
    now: number,
  ): Promise<TriggerEvolutionResult> {
    if (this.activeRun !== undefined) {
      return {
        started: false,
        runId: this.activeRun.runId,
        reason: 'evolution run already in progress',
        tuningProposalsAdded,
      }
    }

    const problemOutcomes = this.deps.outcomes.recentProblemOutcomes(12)
    const handbacks = this.deps.outcomes.listHandbacks(12)
    const activePolicies = this.deps.policies
      .listPolicies()
      .filter((p) => p.status === 'active' || p.status === 'canary')
    if (problemOutcomes.length === 0 && handbacks.length === 0 && activePolicies.length === 0) {
      return {
        started: false,
        reason: 'no problem outcomes, handbacks, or active policies to reflect on',
        tuningProposalsAdded,
      }
    }

    const runId = makeEvolveRunId()
    const acquired = this.deps.slots.tryAcquire('launch')
    if (!acquired) {
      if (this.deps.config.evolution?.slotPolicy === 'queue') {
        if (this.pendingTrigger === undefined) {
          this.pendingTrigger = { reason: triggerReason, queuedAt: now }
        }
        debugLog('evolver: queued waiting for free worker slot', { triggerReason })
        return {
          started: false,
          queued: true,
          reason: 'worker slots busy (queued)',
          tuningProposalsAdded,
        }
      }
      debugLog('evolver: skipped because all worker slots are busy', { runId, triggerReason })
      return {
        started: false,
        reason: 'worker slots busy (skip-if-busy)',
        tuningProposalsAdded,
      }
    }
    this.pendingTrigger = undefined

    const timeoutMs = this.deps.config.evolution?.timeoutMs ?? DEFAULT_EVOLVER_TIMEOUT_MS
    const schedule = fiberTimer(this.deps.ctx)
    const cancelTimer = schedule !== undefined
      ? schedule(() => {
          if (this.activeRun?.runId === runId) {
            debugLog('evolver: timed out', { runId, timeoutMs })
            this.finishRun({ error: `evolution timed out after ${timeoutMs}ms`, cancelSession: true })
          }
        }, timeoutMs)
      : undefined

    this.activeRun = { runId, slotKind: acquired, startedAt: now, cancelTimer }
    this.lastError = undefined

    try {
      const cwd = await this.deps.resolveDefaultCwd()
      const sessionId = await this.deps.bridge.createWorkerSession(
        runId,
        this.deps.config.workerPreset,
        cwd,
      )
      if (this.activeRun?.runId !== runId) {
        this.cancelQuietly(sessionId)
        return { started: false, reason: 'evolution cancelled during startup', tuningProposalsAdded }
      }

      this.activeRun.sessionId = sessionId
      this.registerSession(sessionId, { runId, triggerReason })
      const liveAgent = (this.deps.ctx as { agents?: { get?: (id: string) => unknown } } | undefined)?.agents?.get?.(sessionId)
      this.sessionRegisteredListener?.(sessionId, liveAgent)

      if (this.scopeVerifier !== undefined && !this.scopeVerifier(sessionId)) {
        try {
          const resolvedAgent = await this.deps.bridge.resolveAgent(sessionId)
          this.sessionRegisteredListener?.(sessionId, resolvedAgent)
        } catch (error) {
          const reason = `cannot enforce evolver tool-only isolation: failed to resolve agent (${describeError(error)})`
          this.finishRun({ error: reason, cancelSession: true })
          return { started: false, reason, tuningProposalsAdded }
        }
      }

      const scopeFailure = this.scopeErrors.get(sessionId)
      this.scopeErrors.delete(sessionId)
      if (scopeFailure !== undefined) {
        this.finishRun({ error: scopeFailure, cancelSession: true })
        return { started: false, reason: scopeFailure, tuningProposalsAdded }
      }
      if (this.scopeVerifier !== undefined && !this.scopeVerifier(sessionId)) {
        const reason = 'cannot enforce evolver tool-only isolation'
        this.finishRun({ error: reason, cancelSession: true })
        return { started: false, reason, tuningProposalsAdded }
      }

      const tier = this.deps.config.evolution?.modelTier
      if (typeof tier === 'string' && tier.length > 0) {
        await selectTierModel({
          bridge: this.deps.bridge,
          sessionId,
          tier,
          modelTiers: this.deps.config.modelTiers,
          roleLabel: 'evolver',
          taskId: runId,
          onError: this.deps.onError,
        })
      }

      try {
        void this.deps.bridge.rename(sessionId, `[RSI 进化] ${triggerReason}`).catch(() => {})
      } catch { /* ignore */ }

      const brief = buildEvolutionAssignment({
        runId,
        triggerReason,
        problemOutcomes,
        handbacks,
        activePolicies,
        typeTierStats: this.deps.outcomes.computeTypeTierStats(),
      })
      await this.deps.bridge.inject(sessionId, brief)
      this.deps.outcomes.markEvolutionRun(now)
      debugLog('evolver: started', { runId, sessionId, triggerReason })
      return { started: true, runId, tuningProposalsAdded }
    } catch (error) {
      const msg = describeError(error)
      this.deps.onError?.(error)
      this.finishRun({ error: msg, cancelSession: true })
      return { started: false, reason: msg, tuningProposalsAdded }
    }
  }

  submitProposal(sessionId: string, input: EvolverProposalInput, now = Date.now()): SubmitProposalResult {
    const binding = this.evolverSessions.get(sessionId)
    if (binding === undefined || this.activeRun?.runId !== binding.runId) {
      return { refused: true, reason: 'no active evolution run for this session' }
    }

    const oracle = {
      hasOutcome: (id: string) => this.deps.outcomes.hasOutcome(id),
      hasRouterNarrowEvidence: (id: string) => this.deps.outcomes.hasRouterNarrowEvidence(id),
      baselinePassRate: (filter: { workspaceKey?: string; taskType?: string }) =>
        this.deps.outcomes.baselinePassRate(filter),
    }

    const acceptedPolicies: string[] = []
    const rejectedProposals: Array<{ rule: string; reason: string }> = []
    for (const item of (input.addOrUpdate ?? []).slice(0, 3)) {
      const res = this.deps.policies.propose(item, oracle, now)
      if (res.accepted && res.policy !== undefined) {
        acceptedPolicies.push(res.policy.id)
      } else {
        rejectedProposals.push({
          rule: item.rule.slice(0, 80),
          reason: res.reason ?? 'rejected',
        })
      }
    }

    const retiredPolicies: string[] = []
    for (const r of (input.retire ?? []).slice(0, 3)) {
      if (this.deps.policies.retireById(r.policyId, `evolver(${binding.runId}): ${r.reason}`, now)) {
        retiredPolicies.push(r.policyId)
      }
    }

    const summary = input.summary.replace(/\s+/g, ' ').trim().slice(0, 400)
    this.finishRun({ summary, cancelSession: false, now })
    debugLog('evolver: proposal submitted', {
      runId: binding.runId,
      accepted: acceptedPolicies.length,
      rejected: rejectedProposals.length,
      retired: retiredPolicies.length,
    })

    return {
      submitted: true,
      runId: binding.runId,
      acceptedPolicies,
      rejectedProposals,
      retiredPolicies,
    }
  }

  /**
   * Called on `agent/turn-stopping` to nudge an Evolver that forgot to call `evolve_propose`.
   */
  onTurnStopping(sessionId: string): void {
    const binding = this.evolverSessions.get(sessionId)
    if (binding === undefined || this.activeRun?.runId !== binding.runId) return
    const strikes = (this.turnStrikes.get(sessionId) ?? 0) + 1
    this.turnStrikes.set(sessionId, strikes)
    if (strikes <= 1) {
      void this.deps.bridge.inject(sessionId, EVOLVER_ASK_TEXT).catch(() => {})
      return
    }
    this.finishRun({ error: 'evolver ended without calling evolve_propose', cancelSession: false })
  }

  /**
   * Called when user manually cancels an Evolver session in the UI.
   */
  cancelSession(sessionId: string, reason = 'cancelled by user'): boolean {
    if (this.activeRun?.sessionId !== sessionId) return false
    this.finishRun({ error: reason, cancelSession: false })
    return true
  }

  /** Drain a queued evolution trigger once a worker slot becomes available. */
  drain(): void {
    if (this.pendingTrigger === undefined || this.activeRun !== undefined) return
    if (this.deps.config.evolution?.enabled !== true) {
      this.pendingTrigger = undefined
      return
    }
    const pending = this.pendingTrigger
    this.pendingTrigger = undefined
    void this.startRun(pending.reason, 0, Date.now()).catch((error: unknown) => {
      this.deps.onError?.(error)
    })
  }

  dispose(): void {
    this.pendingTrigger = undefined
    if (this.activeRun !== undefined) {
      this.finishRun({ error: 'plugin unloaded', cancelSession: true })
    }
  }

  status(): EvolutionRunStatus {
    return {
      running: this.activeRun !== undefined,
      ...(this.pendingTrigger !== undefined ? { queued: true } : {}),
      ...(this.activeRun !== undefined ? { runId: this.activeRun.runId, startedAt: this.activeRun.startedAt } : {}),
      ...(this.lastRunAt !== undefined ? { lastRunAt: this.lastRunAt } : {}),
      ...(this.lastSummary !== undefined ? { lastSummary: this.lastSummary } : {}),
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
    }
  }

  snapshot(): EvolutionSnapshot {
    const evoCfg = this.deps.config.evolution
    return {
      enabled: evoCfg?.enabled === true,
      collectMetrics: evoCfg?.collectMetrics !== false,
      approvalMode: evoCfg?.approvalMode ?? 'human-approve',
      run: this.status(),
      outcomeCount: this.deps.outcomes.listOutcomes().length,
      recentHandbacks: this.deps.outcomes.listHandbacks(50).length,
      typeTierStats: this.deps.outcomes.computeTypeTierStats(),
      policies: this.deps.policies.listPolicies(),
      tuningProposals: this.deps.policies.listTuningProposals(),
      tuningOverrides: this.deps.policies.getTuningOverrides(),
    }
  }

  private registerSession(sessionId: string, binding: EvolverSessionBinding): void {
    this.evolverSessions.set(sessionId, binding)
    while (this.evolverSessions.size > EVOLVER_SESSIONS_LIMIT) {
      const oldest = this.evolverSessions.keys().next().value
      if (oldest === undefined) break
      this.evolverSessions.delete(oldest)
      this.turnStrikes.delete(oldest)
      this.scopeErrors.delete(oldest)
    }
  }

  private finishRun(outcome: { summary?: string; error?: string; cancelSession: boolean; now?: number }): void {
    const current = this.activeRun
    if (current === undefined) return
    this.activeRun = undefined
    current.cancelTimer?.()
    if (current.sessionId !== undefined) {
      this.turnStrikes.delete(current.sessionId)
      if (outcome.cancelSession) this.cancelQuietly(current.sessionId)
    }
    this.deps.slots.release(current.slotKind)
    this.lastRunAt = outcome.now ?? Date.now()
    if (outcome.summary !== undefined) this.lastSummary = outcome.summary
    if (outcome.error !== undefined) this.lastError = outcome.error
    this.deps.onSlotReleased?.()
  }

  private cancelQuietly(sessionId: string): void {
    try {
      this.deps.bridge.cancel(sessionId)
    } catch { /* ignore */ }
  }
}
