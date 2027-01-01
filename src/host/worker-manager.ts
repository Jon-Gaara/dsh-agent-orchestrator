/**
 * WorkerManager — dynamic Worker session creation, role configuration, bounded
 * retry and stop (spec §6.3).
 *
 * Rules this class owns:
 * - **One Session per Task, created on demand.** No reuse across Tasks and no
 *   fixed role pool (spec §5 表「Worker 创建」: 「每个任务动态创建一个会话；固定
 *   角色池被排除」). A Task that already carries `assignments[0].workerSessionId`
 *   is never given a second Session; `stop` keeps the id for the panel link, and
 *   a terminal Task is never launched at all.
 * - **One directory per Task.** `<workspace root>/tasks/<taskId>` is created with
 *   `mkdirSync(..., { recursive: true })` and is the Worker Session's `cwd`, so
 *   concurrent Workers cannot overwrite each other and the Router Session's
 *   directory is never touched (spec §6.3 「每个 Task 一个独立子目录」).
 * - **Assignment = original words only.** Original request text + `source.ref` +
 *   task metadata + `roleMap[type].promptFragment`. Never a plan, an acceptance
 *   checklist, a requirements expansion or a test checklist (spec §6.3).
 * - **Bounded retry.** Transient failures back off from `retry.baseMs`, doubling
 *   and capped at `retry.maxMs`, for at most `retry.attempts` retries (spec
 *   §10 表「建 Worker 会话失败」: 5s 起、翻倍至 300s、最多 3 次); everything else
 *   fails the Task at once with `failed`/`host`.
 * - **Slots are borrowed, not guessed.** A slot is released only by the launch
 *   that took it. `WorkerSlots.release()` is count-level and the +1 human
 *   exception lives inside WorkerSlots, so stopping a Task that never held a
 *   slot (a queued `pending` Task) must NOT release one.
 *
 * `buildAssignment` moved to `./prompts.ts` in Task 9 and is re-exported here.
 */
import type { Context } from '@deepseek-ai/cordis'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { RoleConfig, PluginConfig, RetryConfig } from '../config.ts'
import { makeAssignmentId } from '../ids.ts'
import { debugLog } from '../core/debug.ts'
import { shortTitle, SHORT_TITLE_MAX } from '../core/short-title.ts'
import type { Assignment, RsiPolicy, Task } from '../types.ts'
import { TaskStore, TaskTerminalError } from '../core/store.ts'
import type { WorkerSlots } from '../core/slots.ts'
import type { SessionBridge, SessionId } from './session-bridge.ts'
import { buildAssignment } from './prompts.ts'
import { describeError, toError } from '../core/errors.ts'
import { resolveWorkspaceRoot as resolveRoot, selectTierModel } from './workspace-root.ts'

/** The exact dependency bag Tasks 7/8 and `router-tools` construct. */
export interface WorkerManagerDeps {
  /** Receives the absolute directory a Task works in (for path enforcement). */
  onTaskDirectory?: (taskId: string, dir: string) => void
  ctx: Context
  store: TaskStore
  slots: WorkerSlots
  bridge: SessionBridge
  config: PluginConfig
  /** Observe failures the manager surfaces (the entry records them). */
  onError?: (error: unknown) => void
  /**
   * The Router session id, read late.
   *
   * The Router session's own cwd IS the user's workspace, and per-task
   * directories must be created inside it. `workingDirectory.defaultDirectory`
   * is the PROFILE directory instead, so building task directories from it put
   * every Worker session outside every workspace — the GUI could neither list
   * nor open them, and files landed under the profile.
   */
  routerSessionId?: () => string
  /** Optional RSI hooks for L2 modelTier overrides and L1 Worker pitfall injection. */
  rsi?: {
    resolveModelTier: (taskType: string, defaultTier: string | undefined) => string | undefined
    selectWorkerPolicies: (params: {
      taskId: string
      workspaceKey: string
      taskType: string
    }) => { policies: RsiPolicy[]; applied: Array<{ id: string; mode: 'canary' | 'active' }> }
    getRouterPolicies?: (routerSessionId: string | undefined) => Array<{ id: string; mode: 'canary' | 'active' }>
  }
}

/** Invoked after a slot was actually released (Task 8 drains the queue here). */
export type SlotFreeListener = () => void


const sleep = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => { setTimeout(resolve, Math.max(0, ms)) })

/**
 * Backoff schedule: `attempts` entries, starting at `baseMs` and doubling, each
 * capped at `maxMs`. `retry.attempts` counts RETRIES (spec §10: 「最多 3 次重试」),
 * so the number of create/inject attempts is `retryDelays(...).length + 1`.
 */
export const retryDelays = (retry: RetryConfig): number[] => {
  const attempts = Number.isFinite(retry.attempts) ? Math.max(0, Math.floor(retry.attempts)) : 0
  const base = Number.isFinite(retry.baseMs) ? Math.max(0, retry.baseMs) : 0
  const max = Number.isFinite(retry.maxMs) ? Math.max(base, retry.maxMs) : base
  const delays: number[] = []
  let next = base
  for (let i = 0; i < attempts; i++) {
    delays.push(Math.min(next, max))
    next *= 2
  }
  return delays
}

/** Error codes that mean "the transport hiccuped", not "the request is wrong". */
const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
])

/** HTTP-ish statuses that are worth retrying; 4xx validation errors are not. */
const TRANSIENT_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504])

const TRANSIENT_TEXT =
  /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network|timed? ?out|temporar|rate.?limit|overload|fetch failed|connection reset|service unavailable|bad gateway|gateway timeout|internal server error/i

/**
 * Transient = model/network class failure, per spec §10 「模型/网络类瞬时失败
 * …重试；其他失败直接 Task failed」. Everything unrecognised is permanent: a bad
 * preset name must fail fast instead of burning the retry budget.
 */
export const isTransientFailure = (error: unknown): boolean => {
  if (error === undefined || error === null) return false
  if (typeof error === 'string') return TRANSIENT_TEXT.test(error)
  if (typeof error !== 'object') return false
  const record = error as {
    name?: unknown
    code?: unknown
    status?: unknown
    statusCode?: unknown
    transient?: unknown
    message?: unknown
  }
  if (record.transient === true) return true
  if (typeof record.code === 'string' && TRANSIENT_CODES.has(record.code)) return true
  for (const status of [record.status, record.statusCode]) {
    if (typeof status === 'number' && TRANSIENT_STATUSES.has(status)) return true
  }
  if (record.name === 'TimeoutError') return true
  const message = typeof record.message === 'string' ? record.message : ''
  return TRANSIENT_TEXT.test(message)
}

// `buildAssignment` lives in ./prompts.ts since Task 9; re-exported so existing
// import sites (tests/worker-manager.spec.ts) stay valid.
export { buildAssignment } from './prompts.ts'

/**
 * The LIVE Worker session of a Task, if any.
 *
 * THIS is the single definition of liveness (CRITICAL #3). An assignment is
 * live while it holds a session id and was not ended — `complete()` no longer
 * marks an assignment `ended` (the slot ledger, not that marker, owns slot
 * ownership), so a Worker that reported `ready` keeps a DELIVERABLE session:
 * an `attach` revives the Task and the message must actually reach the
 * Worker instead of being recorded and dropped.
 *
 * `stop()` and a failed launch DO end the assignment (they cancel the
 * session), so a stopped or dead Worker is never "live".
 */
const sessionOf = (task: Task): SessionId | undefined => {
  for (const assignment of task.assignments) {
    if (assignment.workerSessionId && assignment.state !== 'ended') {
      return assignment.workerSessionId
    }
  }
  return undefined
}

export class WorkerManager {
  private readonly listeners = new Set<SlotFreeListener>()
  /**
   * Tasks whose slot this manager currently holds. `WorkerSlots.release()` is
   * count-level (extra slot first, not per-kind), so releasing on behalf of a
   * Task that never took a slot would steal another Task's capacity.
   *
   * This ledger is the ONLY source of truth for slot ownership: every release
   * goes through {@link releaseSlot}, which deletes from here first. That makes
   * `complete`/`stop`/failure-cleanup mutually idempotent — a Task can release
   * its slot exactly once no matter how many of them run.
   */
  /**
   * Task id → the slot pool it borrowed from.
   *
   * A Set was enough while `release()` guessed which pool to return; now that
   * the borrow is typed, the release must return the SAME pool, or a human
   * delivery that took a normal slot leaks it.
   */
  private readonly held = new Map<string, 'normal' | 'human'>()
  /** Tasks with a launch in flight, so a duplicate `launch` cannot mint two sessions. */
  private readonly launching = new Set<string>()
  /** Follow-ups that found no free slot, kept with delivery mode so Fast Path retains +1 priority. */
  private readonly pendingDeliveries = new Map<string, Array<{ content: string; via: 'fast-path' | 'slow-path' }>>()

  /** How many queued follow-ups are waiting for a slot (diagnostics/tests). */
  get pendingDeliveryCount(): number {
    let total = 0
    for (const list of this.pendingDeliveries.values()) total += list.length
    return total
  }

  /** Queue follow-up text for a Task waiting for a slot before its session exists. */
  queuePendingDelivery(taskId: string, content: string, via: 'fast-path' | 'slow-path' = 'slow-path'): void {
    const task = this.store.getTask(taskId)
    if (task === undefined || this.store.isTerminal(taskId)) return
    const queued = this.pendingDeliveries.get(taskId) ?? []
    queued.push({ content, via })
    this.pendingDeliveries.set(taskId, queued)
    this.slots.enqueueWake(taskId)
  }

  private routerPoliciesReader: ((routerSessionId: string | undefined) => Array<{ id: string; mode: 'canary' | 'active' }>) | undefined

  setRouterPoliciesReader(
    fn: ((routerSessionId: string | undefined) => Array<{ id: string; mode: 'canary' | 'active' }>) | undefined,
  ): void {
    this.routerPoliciesReader = fn
  }

  constructor(private readonly deps: WorkerManagerDeps) {
    this.routerPoliciesReader = deps.rsi?.getRouterPolicies
  }

  private get store(): TaskStore { return this.deps.store }
  private get slots(): WorkerSlots { return this.deps.slots }
  private get bridge(): SessionBridge { return this.deps.bridge }
  private get config(): PluginConfig { return this.deps.config }

  private requireTask(taskId: string): Task {
    const task = this.store.getTask(taskId)
    if (!task) throw new Error(`WorkerManager: unknown task ${taskId}`)
    return task
  }

  /**
   * Start a Worker for `taskId`, or queue it when every `maxWorkers` slot is
   * taken (the Task then stays `pending`, spec §11 表「槽位满」).
   *
   * The queue is drained by this class itself (see {@link drainQueue}), so no
   * external wiring is needed for a queued Task to start. `launch` **rejects**
   * when the Worker could not be started (the Task is then `failed`); a caller
   * that does not await it — the internal drain, the Task 8 tools — must use
   * `void manager.launch(id).catch(record)` rather than swallowing the promise.
   */
  async launch(taskId: string): Promise<void> {
    const task = this.requireTask(taskId)
    // A stopped Task is terminal: never start a Worker behind the user's back.
    // Its queue entry (if any) is dropped by stop(); nothing to do here either.
    if (this.store.isTerminal(taskId)) return
    // One Session per Task — a relaunch of a live Task is a no-op.
    if (sessionOf(task)) return
    // Re-entrancy guard: `launch` is async and callers may not await.
    if (this.launching.has(taskId)) return

    this.launching.add(taskId)
    try {
      const borrowed = this.slots.tryAcquire('launch')
      if (!borrowed) {
        this.slots.enqueue(taskId)
        return
      }
      // Remember the pool: a human delivery borrows the extra one, and the
      // release must return the same.
      this.held.set(taskId, borrowed)
      await this.startWorker(task)
    } finally {
      this.launching.delete(taskId)
    }
    // A launch that started a Worker also consumed the slot, so running the
    // drain here would be a no-op; a launch that left the Task `failed` already
    // drained from its own release path. Nothing further is needed.
  }

  /**
   * Create/inject with bounded retry, then fail the Task and free the slot.
   *
   * Success KEEPS the slot (the Worker is live until `stop`); every failure path
   * releases it and rethrows so the caller learns the launch died.
   */
  private async startWorker(task: Task): Promise<void> {
    const taskId = task.id
    const outcome = await this.runAttempts(task)

    // Live Worker: the slot stays held. If follow-up messages queued while the
    // task had no live session yet, deliver them now that the session is ready.
    if (outcome.kind === 'launched') {
      const waiting = this.pendingDeliveries.get(taskId)
      if (waiting !== undefined && waiting.length > 0) {
        this.pendingDeliveries.delete(taskId)
        for (const item of waiting) {
          try {
            await this.deliver(taskId, item.content)
          } catch (error) {
            this.deps.onError?.(error)
          }
        }
      }
      return
    }

    if (outcome.kind === 'stopped') {
      // The Session EXISTS on disk even though the run was cancelled — cancelling
      // interrupts a turn, it does not delete anything. Dropping the link left the
      // Task claiming it never launched while the conversation sat in the sidebar
      // (task-ff34af0fe1). Record it as `ended`: `sessionOf()` ignores an ended
      // assignment, so nothing is delivered to it, but the panel can open it.
      const assignment = task.assignments[0]
      if (assignment !== undefined && outcome.sessionId !== undefined) {
        assignment.workerSessionId = outcome.sessionId
        assignment.state = 'ended'
        assignment.endedAt ??= Date.now()
      }
      this.releaseSlot(taskId)
      return
    }

    // Cancel a Session we are abandoning rather than leaving it alive behind a
    // dead Task, and detach it so a relaunch mints a fresh one instead of
    // reusing the dead id (one Session per Task means one per LIVE attempt).
    const cleanupError = outcome.sessionId === undefined
      ? undefined
      : this.cancelQuietly(outcome.sessionId)
    if (outcome.sessionId !== undefined) this.detachSession(task)

    this.releaseSlot(taskId)

    // A human stop that won the race already recorded `stopped`: never overwrite
    // it with `failed`, and do not surface the abandoned launch as a failure.
    if (this.store.isTerminal(taskId)) return

    this.store.transition(taskId, 'failed', 'host')
    throw this.wrapLaunchError(outcome.error, cleanupError)
  }

  private async runAttempts(task: Task): Promise<
    | { kind: 'launched' }
    | { kind: 'stopped'; sessionId?: SessionId }
    | { kind: 'failed'; sessionId?: SessionId; error: unknown }
  > {
    const taskId = task.id
    const delays = retryDelays(this.config.retry)
    let sessionId: SessionId | undefined
    let lastError: unknown

    for (let attempt = 0; attempt <= delays.length; attempt++) {
      if (attempt > 0) await sleep(delays[attempt - 1])

      // A human stop during the backoff wins (spec §6.5 「叫停优先」): stop()
      // already transitioned and released the slot, so leave without touching
      // the state and without a second cancel.
      if (this.store.isTerminal(taskId)) {
        return { kind: 'stopped', sessionId: undefined }
      }

      try {
        // A revived Task (ready/failed -> running by the Fast Path) is already
        // `running`; running -> running is illegal and unnecessary.
        if (task.state !== 'running') this.store.transition(taskId, 'running', 'router')
        // The Task's OWN directory: created here, and named in the assignment.
        const workDir = await this.ensureTaskDirectory(task)
        const workspaceRoot = await this.resolveWorkspaceRoot(task)
        if (!sessionId) {
          // The SESSION's cwd is the WORKSPACE ROOT, not the task directory. The
          // GUI groups sessions by workspace, so a child cwd is shown as
          // "ungrouped" — its transcript and its approval UI (which lives in the
          // conversation composer) become hard to reach. Isolation comes from the
          // assignment naming `workDir` instead of from the cwd.
          const created = await this.bridge.createWorkerSession(
            taskId,
            this.config.workerPreset,
            workspaceRoot,
          )
          // A stop may land while the Host is creating the Session; the
          // assignment link does not exist yet, so cancel the fresh one here.
          if (this.store.isTerminal(taskId)) {
            this.cancelQuietly(created)
            // RECORD IT ANYWAY. Cancelling interrupts the turn; it does not
            // delete the Session, which stays on disk and in the sidebar. A Task
            // that points at nothing then reads as "never launched" while the
            // user can see the conversation (task-ff34af0fe1 was exactly that).
            return { kind: 'stopped', sessionId: created }
          }
          sessionId = created
          this.attachSession(task, sessionId)
          // Apply the role's configured (or L2 RSI-overridden) model tier when
          // `modelTiers` maps it to a concrete provider/model.
          const configuredTier = this.config.roleMap[task.type]?.modelTier
          const effectiveTier = this.deps.rsi?.resolveModelTier(task.type, configuredTier) ?? configuredTier
          const appliedModel = await selectTierModel({
            bridge: this.bridge,
            sessionId,
            tier: effectiveTier,
            modelTiers: this.config.modelTiers,
            roleLabel: 'worker',
            taskId,
            onError: this.deps.onError,
          })
          if (appliedModel !== undefined) {
            this.store.setWorkerModel(taskId, appliedModel)
          }
          // selectModel is async too: a human stop can land while the model is
          // being applied, before the assignment is injected.
          if (this.store.isTerminal(taskId)) {
            this.cancelQuietly(sessionId)
            return { kind: 'stopped', sessionId }
          }
          // Give the Session a title: `rename` existed but nobody called it, so
          // every Worker appeared as an untitled row in the sidebar. Derived
          // from the original request, which is what a person recognises.
          try {
            void this.bridge
              .rename(sessionId, this.sessionTitleFor(task))
              .catch((error: unknown) => {
                // A deployment without `sessionController.rename` must not fail
                // the launch over a cosmetic title.
                debugLog('worker: title not set', { taskId, message: String(error) })
              })
          } catch (error) {
            // A synchronous throw (a stub bridge in a test, or a Host that
            // removed the method) must be contained the same way.
            debugLog('worker: title not set', { taskId, message: String(error) })
          }
        }
        const rsiSelection = this.deps.rsi?.selectWorkerPolicies({
          taskId,
          workspaceKey: workspaceRoot,
          taskType: task.type,
        })
        const routerApplied = this.routerPoliciesReader?.(task.routerSessionId ?? this.deps.routerSessionId?.()) ?? []
        const allApplied = [...routerApplied, ...(rsiSelection?.applied ?? [])]
        if (allApplied.length > 0) {
          const existing = task.appliedPolicies ?? []
          const seen = new Set(existing.map((e) => e.id))
          const merged = [...existing]
          for (const entry of allApplied) {
            if (!seen.has(entry.id)) {
              seen.add(entry.id)
              merged.push(entry)
            }
          }
          task.appliedPolicies = merged
          task.appliedPolicyIds = merged.map((e) => e.id)
        }
        await this.bridge.inject(
          sessionId,
          buildAssignment(task, this.config.roleMap[task.type], workDir, rsiSelection?.policies),
        )
        return { kind: 'launched' }
      } catch (error) {
        lastError = error
        if (!isTransientFailure(error)) break
      }
    }

    // Out of attempts, or a permanent failure. On a transient retry the Session
    // may already exist (the inject failed): the caller cancels and detaches.
    return { kind: 'failed', sessionId, error: lastError }
  }

  /**
   * Deliver a follow-up message into the Task's existing Worker Session.
   *
   * IMPORTANT #6: this injects ONLY. The durable Input row is written by the
   * caller (`recordFanOut` in the Fast Path, `routeDecision` on attach), so
   * exactly one Input exists per message — a second `deliver`-recorded row
   * made `worker_handback` able to hand one twin back while the other stayed.
   */
  async deliver(taskId: string, content: string): Promise<void> {
    const task = this.requireTask(taskId)
    if (this.store.isTerminal(taskId)) throw new TaskTerminalError(taskId, task.state)
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new Error(`WorkerManager.deliver: content for task ${taskId} must be non-empty`)
    }
    const sessionId = sessionOf(task)
    if (!sessionId) {
      throw new Error(
        `WorkerManager.deliver: task ${taskId} has no worker session yet; launch it first`,
      )
    }
    await this.bridge.inject(sessionId, content)
  }

  /** Whether this Task currently holds a slot in the manager's ledger. */
  hasSlot(taskId: string): boolean {
    return this.held.has(taskId)
  }

  /**
   * Hold a slot for a Task woken directly inside its Worker session.
   * Returns true if the Task already holds a slot or acquired one (normal or +1 human).
   * Returns false when the pool + extra human slot are completely saturated.
   */
  ensureSlotForDirectInput(taskId: string): boolean {
    if (this.held.has(taskId)) return true
    const borrowed = this.slots.tryAcquire('human')
    if (borrowed === false) return false
    this.held.set(taskId, borrowed)
    return true
  }

  /** Roll back a slot acquired by {@link ensureSlotForDirectInput} if revival fails. */
  releaseDirectSlot(taskId: string): void {
    this.releaseSlot(taskId)
  }

  /**
   * Deliver a follow-up into the Task live session, borrowing a slot if it has none.
   *
   * A finished Task released its slot at `complete()`, but its Worker session is
   * still alive and runs again for a follow-up. Sending the message without
   * re-borrowing let revived work run OUTSIDE `maxWorkers`: the pool held N tasks
   * while N+1 were actually working.
   *
   * The borrow lives until the Task reaches a terminal report again (which calls
   * `complete`). A Fast Path message (a person typing) may take the documented +1
   * `human` slot (spec §7); a Slow Path attach takes a normal one and WAITS when
   * the pool is full.
   *
   * @param taskId - the Task to deliver into.
   * @param content - the message.
   * @param via - fast-path (human) or slow-path (Router-initiated).
   * @returns delivered, or queued when no slot is available.
   */
  async deliverRevived(
    taskId: string,
    content: string,
    via: ('fast-path' | 'slow-path'),
  ): Promise<'delivered' | 'queued'> {
    // A Worker that never released its slot (still running, or waiting) needs no
    // borrow: it already owns one, and taking a second would double-count it.
    if (this.held.has(taskId)) {
      await this.deliver(taskId, content)
      return 'delivered'
    }
    const borrowed = this.slots.tryAcquire(via === 'fast-path' ? 'human' : 'launch')
    if (!borrowed) {
      // No slot: keep the TEXT as well as the wake. A wake alone made drainQueue
      // call launch, which is a no-op for a Task that already has a session — so
      // the message waited for a slot and then never reached the Worker.
      const queued = this.pendingDeliveries.get(taskId) ?? []
      queued.push({ content, via })
      this.pendingDeliveries.set(taskId, queued)
      this.slots.enqueueWake(taskId)
      return 'queued'
    }
    this.held.set(taskId, borrowed)
    try {
      await this.deliver(taskId, content)
    } catch (error) {
      // Never keep a slot for a message that did not land.
      this.releaseSlot(taskId)
      throw error
    }
    return 'delivered'
  }

  /**
   * Mark a Task as finished with its Worker and give its slot back.
   *
   * **Call this when a Task reaches a terminal report state** (`ready` /
   * `blocked` / `failed`), from wherever that is detected — Task 7's
   * `ReportRelay.submit` or Task 8's tool layer. A Worker Session that reports
   * `ready` is done working, so its slot must return to the pool or later
   * accepts queue forever (spec §11 表「槽位满」).
   *
   * Idempotent and slot-safe: the release goes through the same `held` ledger as
   * `stop`, so calling `complete` and then `stop` (or twice) frees exactly one
   * slot. It does NOT change the Task's state — the report already did — and it
   * does NOT cancel the Session, because the panel still links to it.
   */
  complete(taskId: string): void {
    // An unknown Task is an error (the caller must name a real Task).
    this.requireTask(taskId)
    // The assignment is NOT marked `ended` here (CRITICAL #3). Slot ownership
    // is tracked solely by the `held` ledger, so the `ended` marker was
    // redundant — and harmful: it made `sessionOf()` report "no live session"
    // for a Worker that is still alive, so an `attach` recorded an Input that
    // was never injected. A Worker that reported `ready` keeps its session:
    // `stop()` is what ends it (and cancels it).
    this.releaseSlot(taskId)
  }

  /**
   * Release a Task's slot and purge any queued deliveries/launches when the
   * user manually interrupts it inside its Worker session (recoverable `blocked`).
   */
  interrupt(taskId: string): void {
    this.requireTask(taskId)
    this.pendingDeliveries.delete(taskId)
    this.slots.remove(taskId)
    this.releaseSlot(taskId)
  }

  /**
   * Stop a Task: cancel its Worker turn, mark it `stopped`, free its slot and
   * drain the queue. Works for a queued `pending` Task with no Session yet —
   * then there is nothing to cancel and no slot to release, but the stale queue
   * entry must still go.
   */
  stop(taskId: string, by: string): void {
    // A follow-up still waiting for a slot belongs to a Task that ends here.
    this.pendingDeliveries.delete(taskId)
    const task = this.requireTask(taskId)
    const sessionId = sessionOf(task)
    const assignment = task.assignments[0]
    // Idempotent: a Task already stopped AND already detached has nothing left
    // to cancel or to release, so a repeated panel click is a plain no-op.
    if (this.store.isTerminal(taskId) && assignment?.state === 'ended') return

    // Cancel first so a broken cancel cannot keep the turn running; its error is
    // surfaced after the stop is recorded rather than swallowed.
    let cancelError: unknown
    if (sessionId) {
      try {
        this.bridge.cancel(sessionId)
      } catch (error) {
        cancelError = error
      }
    }

    if (!this.store.isTerminal(taskId)) this.store.transition(taskId, 'stopped', by)
    if (assignment) {
      assignment.state = 'ended'
      assignment.endedAt = Date.now()
    }
    this.releaseSlot(taskId)
    // A queued Task occupies no slot, so releaseSlot's early return skips the
    // drain — but its id is still sitting in WorkerSlots' queue and would keep
    // `pendingCount()` non-zero forever. Purge the queue unconditionally; the
    // drain re-enqueues only ids that are still launchable.
    this.drainQueue()

    if (cancelError !== undefined) throw toError(cancelError)
  }

  /** How many Tasks are waiting for a slot. */
  pendingCount(): number {
    return this.slots.pendingCount()
  }

  /**
   * Register a slot-free listener, invoked AFTER the slot was released and after
   * the internal drain ran; returns its disposer.
   *
   * The queue is already drained by this class, so listeners are a notification
   * hook (panel refresh, logging), not the mechanism that starts queued Tasks.
   * A listener that starts work itself must not throw into this synchronous
   * callback: use `void manager.launch(id).catch(record)`.
   */
  onSlotFree(fn: SlotFreeListener): () => void {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }

  /**
   * Start as many queued Tasks as there are free slots.
   *
   * `launch` is the only entry point on purpose: it already skips terminal and
   * already-launched Tasks, re-enqueues itself when the pool is still full, and
   * is re-entrancy guarded per Task. Because its `tryAcquire` runs synchronously
   * before its first `await`, iterating in drain order takes slots in queue
   * order; every id that cannot start is put straight back into the queue by
   * `launch` itself, so nothing is lost and order is preserved.
   *
   * Re-entrancy needs no flag: `slots.drain()` clears the queue atomically
   * before the loop starts, so a nested drain (from a release this loop caused)
   * sees an empty queue and returns immediately.
   */
  private drainQueue(): void {
    const queued = this.slots.drain()
    for (const id of queued) {
      // Terminal FIRST: a Task stopped while its follow-up waited must not be
      // delivered to, or the delivery throws TaskTerminalError into onError for a
      // Task the user already closed.
      if (this.store.getTask(id) === undefined || this.store.isTerminal(id)) {
        this.pendingDeliveries.delete(id)
        continue
      }
      // A Task waiting to DELIVER already has a live session, OR needs a fresh
      // launch before its queued follow-ups can be delivered (`startWorker`
      // drains `pendingDeliveries` once the new session is ready).
      const waiting = this.pendingDeliveries.get(id)
      if (waiting !== undefined && waiting.length > 0) {
        const queuedTask = this.store.getTask(id)
        if (queuedTask !== undefined && sessionOf(queuedTask) !== undefined) {
          this.pendingDeliveries.delete(id)
          for (const item of waiting) {
            void this.deliverRevived(id, item.content, item.via).catch((error: unknown) => {
              this.deps.onError?.(error)
            })
          }
          continue
        }
      }
      // Unknown or terminal ids can never start: drop them instead of leaving
      // them to occupy a queue slot forever (a stopped queued Task).
      if (this.store.getTask(id) === undefined || this.store.isTerminal(id)) continue
      // Observe the rejection (MINOR): a real failure already failed the Task,
      // but it must be LOGGED — silently swallowing a queued Task's launch
      // failure left a `failed` Task with no visible cause.
      void this.launch(id).catch((error: unknown) => {
        this.deps.onError?.(error)
        console.error('[dsh-agent-orchestrator] drainQueue: launch of queued task failed', id, error)
      })
    }
  }

  /**
   * Release the slot this manager took for `taskId`, exactly once, then drain
   * the queue and notify listeners. A Task that never held a slot (queued, or
   * already released) is a no-op for the slot count — releasing blindly would
   * hand another Task's capacity away — but the queue is still drained so a
   * pending Task gets its chance.
   */
  /** Drain queued tasks and notify slot-free listeners. */
  notifySlotFree(): void {
    this.drainQueue()
    // Copy: a listener may unsubscribe itself while being notified.
    for (const fn of [...this.listeners]) fn()
  }

  private releaseSlot(taskId: string): void {
    const borrowed = this.held.get(taskId)
    if (borrowed === undefined) return
    this.held.delete(taskId)
    this.slots.release(borrowed)
    // Drain before notifying so a listener already sees the free slot taken by
    // the next queued Task rather than racing the internal drain.
    this.notifySlotFree()
  }

  /**
   * Resolve the workspace root the per-Task directories live under.
   *
   * `workingDirectory.get(session)` needs a Session object this class does not
   * hold (it only has a taskId), so the deployment's absolute
   * `defaultDirectory` is used. Both access shapes are tried because the plugin
   * declares `workingDirectory` in `inject` (so the accessor exists) while a
   * test double only provides `ctx.get`. Failing loudly beats silently creating
   * `tasks/<id>` under the process cwd, which would put Task directories
   * outside the user's workspace.
   */
  private async resolveWorkspaceRoot(task?: Task): Promise<string> {
    return resolveRoot(this.deps.ctx, this.bridge, task, this.deps.routerSessionId?.())
  }

  /**
   * A short, recognisable title for a Worker session.
   *
   * Built from the ORIGINAL request (never from a Router summary) so the
   * sidebar row reads like what the user asked for.
   *
   * @param task - the Task the session serves.
   * @returns at most 40 characters, single line.
   */
  /**
   * The session name, derived from the request.
   *
   * Delegates to core/short-title.ts so the sidebar row and the panel card cannot
   * disagree: two truncation rules would make one Task look like two.
   */
  private sessionTitleFor(task: Task): string {
    return shortTitle(task.source.text, SHORT_TITLE_MAX, task.id)
  }
  private async ensureTaskDirectory(task: Task): Promise<string> {
    const taskId = task.id
    const dir = join(await this.resolveWorkspaceRoot(task), 'tasks', taskId)
    mkdirSync(dir, { recursive: true })
    // Reported so the plugin can ENFORCE it: the file tools a Worker sees are
    // wrapped to resolve relative paths here, because the session cwd is the
    // workspace root.
    try {
      this.deps.onTaskDirectory?.(taskId, dir)
    } catch {
      // Reporting is advisory; a failure must not abort the launch.
    }
    return dir
  }

  private ensureAssignment(task: Task): Assignment {
    const existing = task.assignments[0]
    if (existing) return existing
    const created: Assignment = { id: makeAssignmentId(), taskId: task.id, state: 'pending' }
    task.assignments.push(created)
    return created
  }

  private attachSession(task: Task, sessionId: SessionId): void {
    const assignment = this.ensureAssignment(task)
    assignment.workerSessionId = sessionId
    assignment.state = 'running'
    assignment.startedAt ??= Date.now()
  }

  private detachSession(task: Task): void {
    const assignment = task.assignments[0]
    if (!assignment) return
    delete assignment.workerSessionId
    assignment.state = 'ended'
    assignment.endedAt = Date.now()
  }

  /** Cancel a Session we are abandoning; the failure becomes a cause, not silence. */
  private cancelQuietly(sessionId: SessionId): unknown {
    try {
      this.bridge.cancel(sessionId)
      return undefined
    } catch (error) {
      return error
    }
  }

  private wrapLaunchError(error: unknown, cleanupError: unknown): Error {
    const failure = toError(error)
    if (cleanupError === undefined) return failure
    // Keep the primary message (callers branch on it) and carry the cleanup
    // failure as the cause instead of hiding it.
    return new Error(failure.message, { cause: { failure, cleanupError } })
  }
}
