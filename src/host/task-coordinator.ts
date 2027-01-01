/**
 * The single place a Task's lifecycle changes.
 *
 * Every Task transition has four consequences, and they were spread across
 * four modules with each caller remembering which ones to do:
 *
 *   record the report → change the state → release/borrow the slot → tell the Router
 *
 * That is why three separate bugs existed in the same shape: `TurnReportWatch`
 * wrote a `failed` report and forgot the slot and the Router; `ReportRelay` kept
 * a de-duplication key that a revived Task could never clear; `router_route`
 * attached a message to a live Worker without delivering it. Each module was
 * locally correct. None of them owned the whole sequence.
 *
 * This class owns it. Callers choose WHAT happened (`accept`, `attach`,
 * `report`, `stop`, `handback`); the coordinator decides everything that must
 * follow, in one place, once.
 */
import type { Task, Report } from '../types.ts'
import type { RouteItem, RouteResult, HandbackResult } from '../core/routing.ts'
import type { TaskStore } from '../core/store.ts'
import { routeDecision, handback as handbackDecision, handbackOrigin } from '../core/routing.ts'
import type { RouterRegistry } from './router-registry.ts'
import type { JournalSinkLike } from './journal.ts'
import { classifyReportTier } from '../core/digest.ts'
import { debugLog } from '../core/debug.ts'

/** Which path brought a follow-up in; decides how a slot is borrowed. */
export type AttachPath = 'fast-path' | 'slow-path'

/** What {@link TaskCoordinator.attach} did. */
export interface AttachResult {
  /** False when the attach was refused (reason says why). */
  attached: boolean
  /** Why it was refused, when it was. */
  reason?: string
  /** 'delivered' wrote into a live Worker; 'queued' waits for a slot. */
  delivery?: 'delivered' | 'queued'
}

export const NON_TEXT_PLACEHOLDER = '(非文本输入 / 附件)'

export type DirectWorkerRejectReason =
  | 'not-found'
  | 'terminal'
  | 'stale-session'
  | 'slots-full-no-text'
  | 'slots-full-attachment'

/** What {@link TaskCoordinator.adoptDirectWorkerInput} did. */
export type DirectWorkerInputResult =
  | { outcome: 'admitted'; routerSessionId?: string; inputId: string }
  | { outcome: 'queued'; routerSessionId?: string; inputId: string }
  | {
      outcome: 'rejected'
      reason: DirectWorkerRejectReason
      routerSessionId?: string
    }

/** The collaborators the coordinator drives. Narrow on purpose: tests stub them. */
export interface TaskCoordinatorDeps {
  store: TaskStore
  routerRegistry: RouterRegistry
  workerManager: {
    launch: (taskId: string) => Promise<void>
    /** Deliver into an existing session, borrowing a slot if the Worker had none. */
    deliverRevived: (taskId: string, content: string, via: AttachPath) => Promise<'delivered' | 'queued'>
    /** Whether the Task already owns a slot in the ledger. */
    hasSlot?: (taskId: string) => boolean
    /** Hold a slot for a Task woken directly inside its Worker session. */
    ensureSlotForDirectInput?: (taskId: string) => boolean
    /** Roll back a slot acquired for direct input if revival fails. */
    releaseDirectSlot?: (taskId: string) => void
    /** Queue follow-up text when a relaunch had to wait behind a full pool. */
    queuePendingDelivery?: (taskId: string, content: string, via?: AttachPath) => void
    stop: (taskId: string, by: string) => void
    /** Release the Task's slot; idempotent. */
    complete: (taskId: string) => void
    /** Release the Task's slot and purge queued deliveries/launches on manual interrupt. */
    interrupt?: (taskId: string) => void
  }
  relay: {
    /** Deliver a report without touching the store (the coordinator already did). */
    notify: (taskId: string, report: Report, targetRouterSessionId?: string, releaseSlot?: boolean) => Promise<void>
    /** Forget the terminal de-duplication keys so a revived Task can report again. */
    clearTerminalDedup: (taskId: string) => void
    /** Drop queued retries for a Task that will never report. */
    cancelPending: (taskId: string) => void
  }
  /** Cleared when a Task starts a new run or stops; optional for unit tests. */
  turnReportWatch?: { reset: (taskId: string) => void }
  /** Wakes a Task that is queued behind a full pool. */
  wake?: (taskId: string) => void
  /** Optional Markdown journal sink for terminal and decision records. */
  journal?: JournalSinkLike
  /** Optional independent review manager for stale/cancel invalidation and auto-triggering. */
  reviewManager?: {
    invalidateForTask: (taskId: string, targetState: 'stale' | 'cancelled', reason?: string) => void
    maybeAutoStart: (taskId: string) => void
  }
  /** Optional RSI telemetry hooks (0-token outcome/rework/interrupt/handback capture). */
  rsi?: {
    onTaskEnd: (task: Task, finalState: 'ready' | 'failed' | 'stopped' | 'blocked', failureSummary?: string) => void
    onRework: (taskId: string) => void
    onInterrupt: (task: Task) => void
    onHandback: (task: Task, reason: string) => void
  }
  /** Optional Focus/Quiet mode P1 digest buffer (v1.5). */
  digestBuffer?: {
    isQuietMode: () => boolean
    recordP1: (task: Task, report: Report, targetRouterSessionId?: string) => Promise<void> | void
    removeTask: (taskId: string) => Promise<void> | void
  }
  onError?: (error: unknown) => void
}

export class TaskCoordinator {
  /**
   * Handback de-duplication, PER instance.
   *
   * It used to be a module-level Set in `routing.ts`, which meant two plugin
   * instances (or two tests) shared it — a handed-back input stayed "already
   * handed back" across a reload.
   */
  private readonly handedBack = new Set<string>()

  constructor(private readonly deps: TaskCoordinatorDeps) {}

  /**
   * Create a Task from a routing decision and start its Worker.
   *
   * @param item - the Router's decision for one message.
   * @param routerSessionId - the Router that accepted it (stored on the Task).
   * @returns the routing result, unchanged.
   */
  accept(item: RouteItem, routerSessionId: string): RouteResult {
    const result = routeDecision(item, this.deps.store, routerSessionId)
    if (!result.refused && result.taskId !== undefined) {
      this.deps.routerRegistry.touch(routerSessionId)
      void this.deps.workerManager.launch(result.taskId).catch((error: unknown) => this.deps.onError?.(error))
    }
    return result
  }

  /**
   * Bring a follow-up to a Task: record it, revive the Task, and DELIVER it.
   *
   * Both paths (Fast Path `@task-id` and Slow Path `attach`) come here so the
   * sequence exists once. The previous split is what let Slow Path `attach`
   * record an Input and never send it: it called `launch`, which is a no-op once
   * a session exists.
   *
   * @param params - the Task, the user's message, and where the message came from.
   * @returns whether it was attached, and whether the message was delivered or queued.
   */
  private runRsiHook(fn: () => void): void {
    try {
      fn()
    } catch (error) {
      this.deps.onError?.(error)
    }
  }

  async attach(params: {
    taskId: string
    content: string
    sourceRef: string
    via: AttachPath
    routerSessionId?: string
  }): Promise<AttachResult> {
    const { store, routerRegistry } = this.deps
    const task = store.getTask(params.taskId)
    if (task === undefined) return { attached: false, reason: 'task not found' }
    if (task.stoppedByHuman) return { attached: false, reason: 'task stopped by human' }
    if (store.isTerminal(params.taskId)) return { attached: false, reason: 'task is terminal' }
    const content = params.content.trim()
    if (content.length === 0) return { attached: false, reason: 'attach requires the original request text' }
    // A handed-back message must never be attached straight back to its origin.
    const origin = handbackOrigin(params.sourceRef, store)
    if (origin !== undefined && origin === params.taskId) {
      return { attached: false, reason: 'handback origin: cannot re-attach to the originating task' }
    }

    const wasWaiting = task.state === 'waiting'
    const wasReady = task.state === 'ready'
    // A Task that finished will finish again: its terminal keys, give-up
    // counter, and any prior review are all stale now.
    this.deps.reviewManager?.invalidateForTask(params.taskId, 'stale')
    this.deps.relay.clearTerminalDedup(params.taskId)
    void this.deps.digestBuffer?.removeTask(params.taskId)
    this.deps.turnReportWatch?.reset(params.taskId)

    if (task.state !== 'running') {
      try {
        store.transition(params.taskId, 'running', 'router')
      } catch (error) {
        this.deps.onError?.(error)
        return { attached: false, reason: 'could not revive the task' }
      }
    }
    if (wasReady) {
      this.runRsiHook(() => { this.deps.rsi?.onRework(params.taskId) })
    }
    // ONE Input for this message, whatever path brought it.
    const input = store.addInput(params.taskId, 'fan-out', content)

    const delivery = await this.deliver(params.taskId, content, params.via)
    if (params.routerSessionId !== undefined) routerRegistry.touch(params.routerSessionId)
    if (wasWaiting) {
      this.deps.journal?.recordDecision({
        taskId: params.taskId,
        inputId: input.id,
        content,
        at: input.deliveredAt,
      })
    }
    return { attached: true, delivery }
  }

  /**
   * Send a message to the Task's Worker, borrowing a slot for a revived one.
   *
   * @param taskId - the Task to deliver to.
   * @param content - the message.
   * @param via - which path, so a Fast Path message may take the +1 human slot.
   * @returns 'delivered', or 'queued' when the pool is full.
   */
  private async deliver(taskId: string, content: string, via: AttachPath): Promise<'delivered' | 'queued'> {
    const { workerManager, store } = this.deps
    try {
      return await workerManager.deliverRevived(taskId, content, via)
    } catch (error) {
      // No live session at all: launch a fresh Worker session, then deliver or
      // queue the follow-up message so `content` is never silently dropped.
      this.deps.onError?.(error)
      try {
        await workerManager.launch(taskId)
      } catch (launchError) {
        this.deps.onError?.(launchError)
        workerManager.queuePendingDelivery?.(taskId, content, via)
        this.deps.wake?.(taskId)
        return 'queued'
      }
      const task = store.getTask(taskId)
      const hasLiveSession = task?.assignments.some((a) => a.workerSessionId && a.state !== 'ended') ?? false
      if (hasLiveSession) {
        try {
          return await workerManager.deliverRevived(taskId, content, via)
        } catch (retryError) {
          this.deps.onError?.(retryError)
        }
      }
      workerManager.queuePendingDelivery?.(taskId, content, via)
      this.deps.wake?.(taskId)
      return 'queued'
    }
  }

  /**
   * Record a report and apply every consequence of it.
   *
   * @param taskId - the Task the report is about.
   * @param report - what was reported.
   * @param by - who reported: a Worker, the Watchdog, or the turn watcher.
   */
  async report(taskId: string, report: Report, by: 'worker' | 'watchdog' | 'turn-watch' = 'worker'): Promise<void> {
    const { store, relay, workerManager, routerRegistry } = this.deps
    // `setReport` is the state machine; it throws for a stopped Task, and that
    // must surface rather than be swallowed.
    store.setReport(taskId, report, by)
    // The Task is talking again; a pending give-up counter is history.
    this.deps.turnReportWatch?.reset(taskId)

    const terminal = report.kind === 'ready' || report.kind === 'blocked' || report.kind === 'failed'
    if (terminal) {
      // Idempotent, and EVERY terminal report needs it: a Task that ends without
      // releasing its slot strands the pool (three of them deadlock maxWorkers).
      workerManager.complete(taskId)
      const currentTask = store.getTask(taskId)
      if (currentTask !== undefined) {
        this.deps.journal?.recordTerminal({
          task: currentTask,
          kind: report.kind as 'ready' | 'blocked' | 'failed',
          report,
          at: report.producedAt,
        })
        if (report.kind === 'ready' || report.kind === 'failed') {
          this.runRsiHook(() => {
            this.deps.rsi?.onTaskEnd(currentTask, report.kind as 'ready' | 'failed', report.headline ?? report.summary)
          })
        }
      }
    }
    // `progress` is an internal note (spec §9.2): recorded, never announced.
    if (report.kind !== 'progress') {
      const targetTask = store.getTask(taskId)
      const target = routerRegistry.resolveTargetRouter(targetTask)
      const targetRouter = target.length > 0 ? target : undefined
      const tier = classifyReportTier(report)
      if (tier === 'P0') {
        void this.deps.digestBuffer?.removeTask(taskId)
      }
      if (
        this.deps.digestBuffer?.isQuietMode() === true
        && tier === 'P1'
        && targetTask !== undefined
      ) {
        try {
          await this.deps.digestBuffer.recordP1(targetTask, report, targetRouter)
        } catch (error) {
          this.deps.onError?.(error)
        }
      } else {
        await relay.notify(taskId, report, targetRouter, false)
      }
    }
    if (report.kind === 'ready') {
      this.deps.reviewManager?.maybeAutoStart(taskId)
    }
  }

  /**
   * Synchronize a manual user Stop click triggered inside a Worker session UI.
   *
   * Unlike panel `stop()` (which sets the irreversible `stopped` terminal state),
   * stopping inside a Worker pauses the task as recoverable `blocked`, releases
   * its slot, clears pending retries/give-up state, and preserves `stoppedByHuman:
   * false` so the user can resume it via follow-up target, `@taskId`, or direct
   * Worker input.
   */
  interruptFromWorker(taskId: string): { interrupted: boolean; routerSessionId?: string } {
    const { store, workerManager, relay, routerRegistry } = this.deps
    const task = store.getTask(taskId)
    if (task === undefined || store.isTerminal(taskId)) return { interrupted: false }
    if (task.state !== 'running' && task.state !== 'waiting' && task.state !== 'pending') {
      return { interrupted: false }
    }
    const now = Date.now()
    const report: Report = {
      kind: 'blocked',
      headline: '用户在执行器会话中手动中断',
      summary:
        '用户在执行器会话中手动中断了当前执行，并发槽位已释放；' +
        '可在面板「设为追问目标」、使用 @taskId 或直接在执行器会话中继续追问恢复，或在面板点「停止」彻底终止。',
      producedAt: now,
    }
    store.setReport(taskId, report, 'human')
    if (workerManager.interrupt !== undefined) workerManager.interrupt(taskId)
    else workerManager.complete(taskId)
    this.deps.turnReportWatch?.reset(taskId)
    relay.cancelPending(taskId)
    void this.deps.digestBuffer?.removeTask(taskId)
    const currentTask = store.getTask(taskId)
    if (currentTask !== undefined) {
      currentTask.interruptCount = (currentTask.interruptCount ?? 0) + 1
      this.deps.journal?.recordTerminal({
        task: currentTask,
        kind: 'blocked',
        report,
        at: now,
      })
      this.runRsiHook(() => { this.deps.rsi?.onInterrupt(currentTask) })
    }
    const target = routerRegistry.resolveTargetRouter(currentTask ?? task)
    return {
      interrupted: true,
      ...(target.length > 0 ? { routerSessionId: target } : {}),
    }
  }

  /**
   * Stop a Task and clear the state that was waiting on it.
   *
   * @param taskId - the Task to stop.
   * @param by - who stopped it ('human' is the only terminal kind).
   */
  stop(taskId: string, by: 'human' | 'router'): void {
    const { workerManager, relay, routerRegistry } = this.deps
    const wasTerminal = this.deps.store.isTerminal(taskId)
    this.deps.reviewManager?.invalidateForTask(taskId, 'cancelled')
    workerManager.stop(taskId, by)
    this.deps.turnReportWatch?.reset(taskId)
    // A stopped Task will never report, so retries for it must go.
    relay.cancelPending(taskId)
    void this.deps.digestBuffer?.removeTask(taskId)
    // A selection pointing at a stopped Task would be a dead highlight.
    routerRegistry.clearSelectedTaskIfMatches(taskId)
    if (!wasTerminal) {
      const stoppedTask = this.deps.store.getTask(taskId)
      if (stoppedTask !== undefined && stoppedTask.state === 'stopped') {
        this.deps.journal?.recordTerminal({
          task: stoppedTask,
          kind: 'stopped',
          at: stoppedTask.ended?.at ?? Date.now(),
        })
        this.runRsiHook(() => {
          this.deps.rsi?.onTaskEnd(stoppedTask, 'stopped', stoppedTask.ended?.reason)
        })
      }
    }
  }

  /**
   * Adopt a direct human message typed into a bound Worker session's composer.
   *
   * Enforces the same lifecycle invariants as `attach()` (terminal check,
   * assignment ownership check, slot borrowing/queuing, revival, terminal dedup
   * reset, stale review invalidation, Input & Journal decision recording) so
   * direct input never bypasses the orchestrator.
   */
  adoptDirectWorkerInput(params: {
    taskId: string
    sessionId: string
    text: string
    hasNonTextParts?: boolean
  }): DirectWorkerInputResult {
    const { store, routerRegistry } = this.deps
    const task = store.getTask(params.taskId)
    if (task === undefined) return { outcome: 'rejected', reason: 'not-found' }

    const target = routerRegistry.resolveTargetRouter(task)
    const routerSessionId = target.length > 0 ? target : undefined
    const routerField = routerSessionId !== undefined ? { routerSessionId } : {}

    if (task.stoppedByHuman || store.isTerminal(params.taskId)) {
      return { outcome: 'rejected', reason: 'terminal', ...routerField }
    }

    if (!store.isLatestWorkerSession(params.taskId, params.sessionId)) {
      return { outcome: 'rejected', reason: 'stale-session', ...routerField }
    }

    const alreadyHeld = this.deps.workerManager.hasSlot?.(params.taskId) ?? false
    const slotAcquired = this.deps.workerManager.ensureSlotForDirectInput?.(params.taskId) ?? true
    const acquiredHere = slotAcquired && !alreadyHeld
    const trimmed = params.text.trim()
    if (!slotAcquired) {
      if (trimmed.length === 0) {
        return { outcome: 'rejected', reason: 'slots-full-no-text', ...routerField }
      }
      if (params.hasNonTextParts === true) {
        return { outcome: 'rejected', reason: 'slots-full-attachment', ...routerField }
      }
    }

    let input: ReturnType<TaskStore['addInput']>
    try {
      const wasWaiting = task.state === 'waiting'
      const wasReady = task.state === 'ready'
      store.reviveAssignment(params.taskId, params.sessionId)
      this.deps.reviewManager?.invalidateForTask(params.taskId, 'stale')
      this.deps.relay.clearTerminalDedup(params.taskId)
      void this.deps.digestBuffer?.removeTask(params.taskId)
      this.deps.turnReportWatch?.reset(params.taskId)

      if (task.state !== 'running') {
        store.transition(params.taskId, 'running', 'human', 'direct worker input')
      }
      if (wasReady) {
        this.runRsiHook(() => { this.deps.rsi?.onRework(params.taskId) })
      }
      const recordedContent = trimmed.length > 0 ? trimmed : NON_TEXT_PLACEHOLDER
      input = store.addInput(params.taskId, 'fan-out', recordedContent)
      if (wasWaiting) {
        this.deps.journal?.recordDecision({
          taskId: params.taskId,
          inputId: input.id,
          content: recordedContent,
          at: input.deliveredAt,
        })
      }
      if (routerSessionId !== undefined) routerRegistry.touch(routerSessionId)
    } catch (error) {
      if (acquiredHere) this.deps.workerManager.releaseDirectSlot?.(params.taskId)
      throw error
    }

    if (slotAcquired) {
      return { outcome: 'admitted', ...routerField, inputId: input.id }
    }
    this.deps.workerManager.queuePendingDelivery?.(params.taskId, trimmed, 'fast-path')
    this.deps.wake?.(params.taskId)
    return { outcome: 'queued', ...routerField, inputId: input.id }
  }

  /**
   * Hand one Input back to the Slow Path (at most once per input).
   *
   * @param taskId - the Task that rejected the message.
   * @param inputId - the Input to hand back.
   * @param reason - why it is out of scope.
   * @returns whether it was requeued, and the origin Task the Router must not re-attach to.
   */
  handback(taskId: string, inputId: string, reason: string): HandbackResult {
    const key = `${taskId}:${inputId}`
    if (this.handedBack.has(key)) return { requeue: false }
    this.handedBack.add(key)
    const result = handbackDecision(taskId, inputId, reason, this.deps.store)
    if (!result.requeue) {
      // The decision refused (the input is gone): do not keep the key, or a
      // later retry with a valid input would be blocked by it.
      this.handedBack.delete(key)
    } else {
      const currentTask = this.deps.store.getTask(taskId)
      if (currentTask !== undefined) {
        currentTask.handbackCount = (currentTask.handbackCount ?? 0) + 1
        this.runRsiHook(() => { this.deps.rsi?.onHandback(currentTask, reason) })
      }
    }
    debugLog('coordinator: handback', { taskId, inputId, requeue: result.requeue })
    return result
  }

  /** Whether this input was already handed back (diagnostics and tests). */
  wasHandedBack(taskId: string, inputId: string): boolean {
    return this.handedBack.has(`${taskId}:${inputId}`)
  }

  /** The Task a Router currently has armed for the Fast Path, if any. */
  selectedTarget(routerSessionId: string): string | undefined {
    return this.deps.routerRegistry.getSelectedTarget(routerSessionId)
  }

  /** Arm (or clear) a Router's Fast Path target. */
  selectTarget(taskId: string | undefined, routerSessionId?: string): void {
    this.deps.routerRegistry.setSelectedTarget(taskId, routerSessionId)
  }

  /** Look at a Task without going through the store (convenience for callers). */
  task(taskId: string): Task | undefined {
    return this.deps.store.getTask(taskId)
  }
}