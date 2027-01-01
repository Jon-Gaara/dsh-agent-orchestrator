/**
 * Independent read-only final review manager (v1.4).
 *
 * Owns the lifecycle of per-task `TaskReview` runs:
 * - Automatic trigger after main Worker reports `ready` (for `cfg.review.autoForTypes`)
 *   and manual trigger from the panel (`startReview`).
 * - Bounded slot sharing via `WorkerSlots` with `slotPolicy: 'queue' | 'skip-if-busy'`.
 * - Isolated read-only review sessions tracked in `reviewSessions` (never written into
 *   `task.assignments`), rebuilt on startup from persisted `task.review`.
 * - Generation (`runId`) race protection: `attach` marks prior reviews `stale` and
 *   cancels any active review session; late `review_report` submissions with mismatched
 *   `runId` or non-`running` state are strictly refused.
 * - Server-side `model` & `heterogeneous` resolution (never trusted from model args).
 */
import { join } from 'node:path'
import type { PluginConfig } from '../config.ts'
import { makeReviewRunId } from '../ids.ts'
import type { TaskStore } from '../core/store.ts'
import type { WorkerSlots } from '../core/slots.ts'
import type {
  ReviewModelInfo,
  ReviewReport,
  RsiPolicy,
  Task,
  TaskReviewState,
} from '../types.ts'
import {
  computeHeterogeneity,
  normalizeReviewSubmission,
  type RawReviewFinding,
} from '../core/review.ts'
import { shortTitle } from '../core/short-title.ts'
import { describeError } from '../core/errors.ts'
import { debugLog } from '../core/debug.ts'
import { fiberTimer } from './dsh-adapter.ts'
import type { SessionBridge, SessionId } from './session-bridge.ts'
import { buildReviewAssignment } from './prompts.ts'
import {
  readModelFromAgent,
  resolveWorkspaceRoot,
  selectTierModel,
} from './workspace-root.ts'

export const REVIEW_ASK_TEXT = [
  '你的终审 turn 即将结束，但尚未调用 `review_report` 提交结论。',
  '',
  '请立即调用 `review_report` 提交结构化终审结果（`verdict: "passed" | "issues"`、`summary`、`findings`）。',
  '注意：只读检查，不要修改任何文件，也不要调用 `worker_report`。',
].join('\n')

const REVIEW_SESSIONS_LIMIT = 1024
const DEFAULT_REVIEW_TIMEOUT_MS = 1_800_000

export interface ReviewSessionBinding {
  taskId: string
  runId: string
  taskDir?: string
  workspaceRoot?: string
}

export interface ReviewManagerDeps {
  ctx: unknown
  store: TaskStore
  slots: WorkerSlots
  bridge: SessionBridge
  config: PluginConfig
  workDirs: Map<string, string>
  /** Notifies WorkerManager/listeners when a review releases a WorkerSlots slot. */
  onSlotReleased?: () => void
  /** Called immediately after a review session is registered so live Agents can be reclassified. */
  onSessionRegistered?: (sessionId: string, liveAgent?: unknown) => void
  routerSessionId?: () => string
  onError?: (error: unknown) => void
  /** Optional RSI hooks for L2 auto-review override, Reviewer checklist injection, and verdict telemetry. */
  rsi?: {
    isAutoReviewEnabled: (taskType: string, defaultAutoForTypes: readonly string[] | undefined) => boolean
    selectReviewerPolicies: (params: {
      taskId: string
      workspaceKey: string
      taskType: string
    }) => { policies: RsiPolicy[]; applied: Array<{ id: string; mode: 'canary' | 'active' }> }
    onReviewCompleted: (taskId: string, report: ReviewReport) => void
  }
}

export interface StartReviewResult {
  started: boolean
  runId?: string
  state?: TaskReviewState
  reason?: string
  status?: number
}

export interface SubmitReviewResult {
  submitted?: boolean
  refused?: boolean
  reason?: string
  taskId?: string
  runId?: string
  verdict?: 'passed' | 'issues'
  heterogeneous?: boolean
  trimmedFields?: string[]
}

export class ReviewManager {
  private readonly reviewSessions = new Map<string, ReviewSessionBinding>()
  /** taskId -> runId currently holding a normal slot in `WorkerSlots`. */
  private readonly heldSlots = new Map<string, string>()
  private readonly launching = new Set<string>()
  private readonly selectedModels = new Map<string, ReviewModelInfo>()
  private readonly turnStrikes = new Map<string, number>()
  private readonly launchPromises = new Map<string, Promise<void>>()
  private readonly timers = new Map<string, () => void>()
  private readonly scopeErrors = new Map<string, string>()
  private queue: string[] = []
  private sessionRegisteredListener?: (sessionId: string, liveAgent?: unknown) => void
  private scopeVerifier?: (sessionId: string) => boolean

  constructor(private readonly deps: ReviewManagerDeps) {
    this.sessionRegisteredListener = deps.onSessionRegistered
  }

  setOnSessionRegistered(fn: (sessionId: string, liveAgent?: unknown) => void): void {
    this.sessionRegisteredListener = fn
  }

  setScopeVerifier(fn: (sessionId: string) => boolean): void {
    this.scopeVerifier = fn
  }

  recordScopeFailure(sessionId: string, reason: string): void {
    this.scopeErrors.set(sessionId, reason)
  }

  dispose(): void {
    for (const cancel of this.timers.values()) {
      try { cancel() } catch { /* ignore */ }
    }
    this.timers.clear()
  }

  private clearTimer(runId: string): void {
    const cancel = this.timers.get(runId)
    if (cancel === undefined) return
    this.timers.delete(runId)
    try { cancel() } catch { /* ignore */ }
  }

  private startTimeout(taskId: string, runId: string): void {
    this.clearTimer(runId)
    const rawTimeout = this.deps.config.review?.timeoutMs
    const timeoutMs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout >= 1000
      ? rawTimeout
      : DEFAULT_REVIEW_TIMEOUT_MS
    const onTimeout = () => {
      this.timers.delete(runId)
      const task = this.deps.store.getTask(taskId)
      if (task === undefined || task.review?.runId !== runId || task.review.state !== 'running') {
        return
      }
      this.turnStrikes.delete(runId)
      if (task.review.reviewSessionId !== undefined) {
        this.cancelQuietly(task.review.reviewSessionId)
      }
      this.releaseSlot(taskId, runId)
      const message = `review timed out after ${timeoutMs}ms`
      try {
        this.deps.store.setReview(taskId, {
          ...task.review,
          state: 'failed',
          error: message,
        })
      } catch (error) {
        this.deps.onError?.(error)
      }
      debugLog('review: timed out', { taskId, runId, timeoutMs })
    }
    const schedule = fiberTimer(this.deps.ctx)
    if (schedule !== undefined) {
      this.timers.set(runId, schedule(onTimeout, timeoutMs))
      return
    }
    const handle = setTimeout(onTimeout, timeoutMs)
    this.timers.set(runId, () => { clearTimeout(handle) })
  }

  getSession(sessionId: string): ReviewSessionBinding | undefined {
    return this.reviewSessions.get(sessionId)
  }

  get pendingQueueCount(): number {
    return this.queue.length
  }

  get heldSlotCount(): number {
    return this.heldSlots.size
  }

  /** Wait for all currently in-flight review launches (primarily for deterministic tests). */
  async whenIdle(): Promise<void> {
    while (this.launchPromises.size > 0) {
      await Promise.all([...this.launchPromises.values()])
    }
  }

  private rememberReviewSession(sessionId: string, binding: ReviewSessionBinding): void {
    this.reviewSessions.delete(sessionId)
    this.reviewSessions.set(sessionId, binding)
    while (this.reviewSessions.size > REVIEW_SESSIONS_LIMIT) {
      const oldest = this.reviewSessions.keys().next().value
      if (oldest === undefined) break
      this.reviewSessions.delete(oldest)
    }
  }

  /** Rebuild review session mapping on startup recovery so read-only isolation survives restarts. */
  restoreSession(
    sessionId: string,
    taskId: string,
    runId: string,
    roots?: { taskDir?: string; workspaceRoot?: string },
  ): void {
    if (sessionId.length === 0 || taskId.length === 0 || runId.length === 0) return
    this.rememberReviewSession(sessionId, {
      taskId,
      runId,
      ...(roots?.taskDir !== undefined ? { taskDir: roots.taskDir } : {}),
      ...(roots?.workspaceRoot !== undefined ? { workspaceRoot: roots.workspaceRoot } : {}),
    })
  }

  /** Automatically start a review when a `ready` Task's type matches effective auto-review config. */
  maybeAutoStart(taskId: string): void {
    const task = this.deps.store.getTask(taskId)
    if (task === undefined || task.state !== 'ready') return
    const autoTypes = this.deps.config.review?.autoForTypes
    const enabled = this.deps.rsi !== undefined
      ? this.deps.rsi.isAutoReviewEnabled(task.type, autoTypes)
      : Array.isArray(autoTypes) && autoTypes.includes(task.type)
    if (!enabled) return
    void this.startReview(taskId, { trigger: 'auto' }).catch((error: unknown) => {
      this.deps.onError?.(error)
    })
  }

  async startReview(
    taskId: string,
    opts: { trigger?: 'auto' | 'manual' } = {},
  ): Promise<StartReviewResult> {
    const { store, slots, config } = this.deps
    const task = store.getTask(taskId)
    if (task === undefined) {
      return { started: false, reason: 'task not found', status: 404 }
    }
    if (store.isTerminal(taskId)) {
      return { started: false, reason: 'task is terminal', status: 409 }
    }
    if (task.state !== 'ready') {
      return { started: false, reason: 'task must be ready before review', status: 409 }
    }
    if (
      task.review?.state === 'pending'
      || task.review?.state === 'running'
      || this.launching.has(taskId)
    ) {
      return { started: false, reason: 'review already in progress', status: 409 }
    }

    const runId = makeReviewRunId()
    const slotPolicy = config.review?.slotPolicy ?? 'queue'
    const borrowed = slots.tryAcquire('launch')
    if (!borrowed) {
      if (slotPolicy === 'skip-if-busy') {
        debugLog('review: skipped because worker pool is busy', { taskId, trigger: opts.trigger ?? 'manual' })
        return { started: false, reason: 'worker pool busy (skipped by slotPolicy)', status: 409 }
      }
      store.setReview(taskId, { runId, state: 'pending' })
      if (!this.queue.includes(taskId)) this.queue.push(taskId)
      debugLog('review: queued waiting for free slot', { taskId, runId })
      return { started: true, runId, state: 'pending' }
    }

    this.heldSlots.set(taskId, runId)
    store.setReview(taskId, { runId, state: 'running' })
    this.startTimeout(taskId, runId)
    this.spawnLaunch(taskId, runId)
    return { started: true, runId, state: 'running' }
  }

  private spawnLaunch(taskId: string, runId: string): void {
    const p = this.launchReview(taskId, runId)
      .catch((error: unknown) => {
        this.deps.onError?.(error)
      })
      .finally(() => {
        if (this.launchPromises.get(runId) === p) {
          this.launchPromises.delete(runId)
        }
      })
    this.launchPromises.set(runId, p)
  }

  private releaseSlot(taskId: string, runId?: string): void {
    const heldRunId = this.heldSlots.get(taskId)
    if (heldRunId === undefined) return
    if (runId !== undefined && heldRunId !== runId) return
    this.heldSlots.delete(taskId)
    this.deps.slots.release('normal')
    this.deps.onSlotReleased?.()
  }

  private cancelQuietly(sessionId: SessionId): void {
    try {
      this.deps.bridge.cancel(sessionId)
    } catch {
      // Best-effort cancellation on abandonment or stale transition.
    }
  }

  private isRunStillActive(taskId: string, runId: string): Task | undefined {
    const task = this.deps.store.getTask(taskId)
    if (task === undefined || this.deps.store.isTerminal(taskId)) return undefined
    if (task.review?.runId !== runId || task.review.state !== 'running') return undefined
    return task
  }

  private async launchReview(taskId: string, runId: string): Promise<void> {
    const { ctx, store, bridge, config, workDirs, routerSessionId, onError } = this.deps
    if (this.isRunStillActive(taskId, runId) === undefined) {
      this.releaseSlot(taskId, runId)
      return
    }

    this.launching.add(taskId)
    let reviewSessionId: SessionId | undefined
    try {
      const task = this.isRunStillActive(taskId, runId)
      if (task === undefined) {
        this.releaseSlot(taskId, runId)
        return
      }
      const workspaceRoot = await resolveWorkspaceRoot(ctx, bridge, task, routerSessionId?.())
      const taskDir = workDirs.get(taskId) ?? join(workspaceRoot, 'tasks', taskId)

      reviewSessionId = await bridge.createWorkerSession(taskId, config.workerPreset, workspaceRoot)
      // Register the session mapping immediately so the classifier switches it
      // to read-only reviewer mode even if `agent/created` ran during creation.
      this.rememberReviewSession(reviewSessionId, { taskId, runId, taskDir, workspaceRoot })

      if (this.isRunStillActive(taskId, runId) === undefined) {
        this.cancelQuietly(reviewSessionId)
        this.releaseSlot(taskId, runId)
        return
      }

      store.setReview(taskId, {
        runId,
        state: 'running',
        reviewSessionId,
      })

      try {
        this.sessionRegisteredListener?.(reviewSessionId)
      } catch (error) {
        debugLog('review: onSessionRegistered failed (non-fatal)', {
          taskId,
          reviewSessionId,
          message: String(error),
        })
      }

      // Enforce fail-closed read-only scoping BEFORE selecting model or injecting
      // assignment: if the live agent was not yet visible on `ctx.agents`, resolve
      // it explicitly and classify before proceeding.
      if (this.scopeVerifier !== undefined && !this.scopeVerifier(reviewSessionId)) {
        try {
          const resolvedAgent = await bridge.resolveAgent(reviewSessionId)
          this.sessionRegisteredListener?.(reviewSessionId, resolvedAgent)
        } catch (error) {
          throw new Error(
            `cannot enforce read-only allowlist: failed to resolve review agent (${describeError(error)})`,
          )
        }
      }
      const scopeFailure = this.scopeErrors.get(reviewSessionId)
      this.scopeErrors.delete(reviewSessionId)
      if (scopeFailure !== undefined) {
        throw new Error(scopeFailure)
      }
      if (this.scopeVerifier !== undefined && !this.scopeVerifier(reviewSessionId)) {
        throw new Error('cannot enforce read-only allowlist on review session')
      }

      const appliedModel = await selectTierModel({
        bridge,
        sessionId: reviewSessionId,
        tier: config.review?.modelTier,
        modelTiers: config.modelTiers,
        roleLabel: 'review',
        taskId,
        onError,
      })
      if (appliedModel !== undefined) {
        this.selectedModels.set(reviewSessionId, appliedModel)
      }

      const activeAfterModel = this.isRunStillActive(taskId, runId)
      if (activeAfterModel === undefined) {
        this.cancelQuietly(reviewSessionId)
        this.releaseSlot(taskId, runId)
        return
      }

      try {
        void bridge
          .rename(reviewSessionId, `[终审] ${shortTitle(activeAfterModel.source.text, 32, activeAfterModel.id)}`)
          .catch((error: unknown) => {
            debugLog('review: title not set', { taskId, message: String(error) })
          })
      } catch (error) {
        debugLog('review: title not set', { taskId, message: String(error) })
      }

      const reviewerRsi = this.deps.rsi?.selectReviewerPolicies({
        taskId,
        workspaceKey: workspaceRoot,
        taskType: activeAfterModel.type,
      })
      if (reviewerRsi?.applied !== undefined && reviewerRsi.applied.length > 0) {
        const existing = activeAfterModel.appliedPolicies ?? []
        const seen = new Set(existing.map((e) => e.id))
        const merged = [...existing]
        for (const entry of reviewerRsi.applied) {
          if (!seen.has(entry.id)) {
            seen.add(entry.id)
            merged.push(entry)
          }
        }
        activeAfterModel.appliedPolicies = merged
        activeAfterModel.appliedPolicyIds = merged.map((e) => e.id)
      }
      await bridge.inject(
        reviewSessionId,
        buildReviewAssignment(activeAfterModel, taskDir, workspaceRoot, config.review, reviewerRsi?.policies),
      )
      debugLog('review: launched', { taskId, runId, reviewSessionId })
    } catch (error) {
      this.clearTimer(runId)
      if (reviewSessionId !== undefined) this.cancelQuietly(reviewSessionId)
      this.releaseSlot(taskId, runId)
      const current = store.getTask(taskId)
      if (current?.review?.runId === runId && current.review.state === 'running') {
        try {
          store.setReview(taskId, {
            ...current.review,
            state: 'failed',
            error: describeError(error),
          })
        } catch (persistErr) {
          onError?.(persistErr)
        }
      }
      onError?.(error)
    } finally {
      this.launching.delete(taskId)
    }
  }

  /** Drain queued pending reviews while normal Worker slots remain free. */
  drain(): void {
    const { store, slots } = this.deps
    while (this.queue.length > 0) {
      const nextTaskId = this.queue[0]!
      const task = store.getTask(nextTaskId)
      if (
        task === undefined
        || store.isTerminal(nextTaskId)
        || task.state !== 'ready'
        || task.review?.state !== 'pending'
      ) {
        this.queue.shift()
        continue
      }
      const borrowed = slots.tryAcquire('launch')
      if (!borrowed) break
      this.queue.shift()
      const runId = task.review.runId
      this.heldSlots.set(nextTaskId, runId)
      store.setReview(nextTaskId, { ...task.review, state: 'running' })
      this.startTimeout(nextTaskId, runId)
      this.spawnLaunch(nextTaskId, runId)
    }
  }

  /**
   * Invalidate an existing review when the main Task is revived (`stale`) or
   * stopped (`cancelled`). Cancels any live review session and frees its slot.
   */
  invalidateForTask(taskId: string, targetState: 'stale' | 'cancelled', reason?: string): void {
    this.queue = this.queue.filter((id) => id !== taskId)
    const task = this.deps.store.getTask(taskId)
    if (task?.review === undefined) {
      this.releaseSlot(taskId)
      return
    }
    this.turnStrikes.delete(task.review.runId)
    this.clearTimer(task.review.runId)
    if (
      targetState === 'cancelled'
      && task.review.state !== 'pending'
      && task.review.state !== 'running'
    ) {
      this.releaseSlot(taskId, task.review.runId)
      return
    }
    if (task.review.state === 'running' && task.review.reviewSessionId !== undefined) {
      this.cancelQuietly(task.review.reviewSessionId)
    }
    this.releaseSlot(taskId, task.review.runId)
    if (task.review.state !== targetState) {
      try {
        this.deps.store.setReview(taskId, {
          ...task.review,
          state: targetState,
          ...(reason !== undefined ? { error: reason } : {}),
        })
      } catch (error) {
        this.deps.onError?.(error)
      }
    }
  }

  /** Ensure a silent Reviewer that stops talking without calling `review_report` does not leak a slot. */
  onTurnStopping(sessionId: string): 'ignored' | 'asked' | 'failed' {
    const binding = this.reviewSessions.get(sessionId)
    if (binding === undefined) return 'ignored'
    const task = this.deps.store.getTask(binding.taskId)
    if (
      task === undefined
      || task.review === undefined
      || task.review.runId !== binding.runId
      || task.review.state !== 'running'
    ) {
      this.turnStrikes.delete(binding.runId)
      return 'ignored'
    }

    const strikes = (this.turnStrikes.get(binding.runId) ?? 0) + 1
    if (strikes >= 2) {
      this.turnStrikes.delete(binding.runId)
      this.clearTimer(binding.runId)
      this.cancelQuietly(sessionId)
      try {
        this.deps.store.setReview(binding.taskId, {
          ...task.review,
          state: 'failed',
          error: 'reviewer turn ended without calling review_report',
        })
      } catch (error) {
        this.deps.onError?.(error)
      } finally {
        this.releaseSlot(binding.taskId, binding.runId)
      }
      debugLog('review: gave up after silent turn stops', { taskId: binding.taskId, runId: binding.runId, strikes })
      return 'failed'
    }

    this.turnStrikes.set(binding.runId, strikes)
    try {
      void this.deps.bridge.inject(sessionId, REVIEW_ASK_TEXT).catch((error: unknown) => {
        this.deps.onError?.(error)
      })
    } catch (error) {
      this.deps.onError?.(error)
    }
    return 'asked'
  }

  /**
   * Synchronize a manual user stop triggered directly inside a Reviewer session.
   * Marks the running review `cancelled`, clears its timeout, and releases its slot.
   */
  cancelFromUser(sessionId: string): { taskId: string; runId: string } | undefined {
    const binding = this.reviewSessions.get(sessionId)
    if (binding === undefined) return undefined
    const task = this.deps.store.getTask(binding.taskId)
    if (
      task === undefined
      || task.review === undefined
      || task.review.runId !== binding.runId
      || task.review.state !== 'running'
    ) {
      return undefined
    }
    this.turnStrikes.delete(binding.runId)
    this.clearTimer(binding.runId)
    try {
      this.deps.store.setReview(binding.taskId, {
        ...task.review,
        state: 'cancelled',
        error: '用户已在终审会话中手动停止',
      })
    } catch (error) {
      this.deps.onError?.(error)
      return undefined
    } finally {
      this.releaseSlot(binding.taskId, binding.runId)
    }
    debugLog('review: cancelled by user inside reviewer session', {
      sessionId,
      taskId: binding.taskId,
      runId: binding.runId,
    })
    return { taskId: binding.taskId, runId: binding.runId }
  }

  private async resolveSessionModel(sessionId: string | undefined): Promise<ReviewModelInfo | undefined> {
    if (sessionId === undefined || sessionId.length === 0) return undefined
    const recorded = this.selectedModels.get(sessionId)
    try {
      const agent = await this.deps.bridge.resolveAgent(sessionId)
      const fromAgent = readModelFromAgent(this.deps.ctx, agent)
      if (fromAgent !== undefined) return fromAgent
    } catch {
      // Agent may be unloaded; fall back to recorded selection if present.
    }
    return recorded
  }

  /** Validate and record one `review_report` tool submission. */
  async submitReport(
    callerSessionId: string,
    args: {
      verdict: 'passed' | 'issues'
      summary: string
      findings?: readonly RawReviewFinding[]
    },
    callerAgent?: unknown,
  ): Promise<SubmitReviewResult> {
    const binding = this.reviewSessions.get(callerSessionId)
    if (binding === undefined) {
      return {
        refused: true,
        reason: 'forbidden: caller session is not registered as an independent review session',
      }
    }

    const task = this.deps.store.getTask(binding.taskId)
    if (
      task === undefined
      || task.review === undefined
      || task.review.runId !== binding.runId
      || task.review.state !== 'running'
    ) {
      this.clearTimer(binding.runId)
      this.releaseSlot(binding.taskId, binding.runId)
      return {
        refused: true,
        reason: `stale or inactive review run: ${binding.runId}`,
      }
    }

    const normalized = normalizeReviewSubmission(args)
    const reviewerModel =
      readModelFromAgent(this.deps.ctx, callerAgent)
      ?? (await this.resolveSessionModel(callerSessionId))
    const workerModel =
      task.assignments[0]?.workerModel
      ?? (await this.resolveSessionModel(task.assignments[0]?.workerSessionId))

    const heterogeneous = computeHeterogeneity(workerModel, reviewerModel)
    if (!heterogeneous && this.deps.config.review?.requireHeterogeneous !== false) {
      console.warn('[dsh-agent-orchestrator] review completed without confirmed heterogeneous models', {
        taskId: binding.taskId,
        runId: binding.runId,
        workerModel,
        reviewerModel,
      })
      debugLog('review: homogeneous or unconfirmed model warning', {
        taskId: binding.taskId,
        runId: binding.runId,
        workerModel,
        reviewerModel,
      })
    }

    const report: ReviewReport = {
      runId: binding.runId,
      verdict: normalized.verdict,
      summary: normalized.summary,
      findings: normalized.findings,
      ...(normalized.trimmedFields.length > 0 ? { trimmedFields: normalized.trimmedFields } : {}),
      ...(reviewerModel !== undefined ? { model: reviewerModel } : {}),
      heterogeneous,
      producedAt: Date.now(),
    }

    this.turnStrikes.delete(binding.runId)
    this.clearTimer(binding.runId)
    try {
      this.deps.store.setReview(binding.taskId, {
        ...task.review,
        state: report.verdict,
        report,
      })
    } finally {
      this.releaseSlot(binding.taskId, binding.runId)
    }
    debugLog('review: report submitted', {
      taskId: binding.taskId,
      runId: binding.runId,
      verdict: report.verdict,
      heterogeneous,
      findings: report.findings.length,
    })
    try {
      this.deps.rsi?.onReviewCompleted(binding.taskId, report)
    } catch (error) {
      this.deps.onError?.(error)
    }
    return {
      submitted: true,
      taskId: binding.taskId,
      runId: binding.runId,
      verdict: report.verdict,
      heterogeneous,
      ...(normalized.trimmedFields.length > 0 ? { trimmedFields: normalized.trimmedFields } : {}),
    }
  }
}
