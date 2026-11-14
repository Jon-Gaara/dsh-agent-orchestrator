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
 * `buildAssignment` is a local constant here on purpose: Task 9 moves it to
 * `src/host/prompts.ts`. The signature `buildAssignment(task, role)` is kept
 * identical so that swap stays a one-line import change.
 */
import type { Context } from '@deepseek-ai/cordis'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { RoleConfig, PluginConfig, RetryConfig } from '../config.ts'
import { makeAssignmentId } from '../ids.ts'
import type { Assignment, Task } from '../types.ts'
import { TaskStore, TaskTerminalError } from '../core/store.ts'
import type { WorkerSlots } from '../core/slots.ts'
import type { SessionBridge, SessionId } from './session-bridge.ts'

/** The exact dependency bag Tasks 7/8 and `router-tools` construct. */
export interface WorkerManagerDeps {
  ctx: Context
  store: TaskStore
  slots: WorkerSlots
  bridge: SessionBridge
  config: PluginConfig
}

/** Invoked after a slot was actually released (Task 8 drains the queue here). */
export type SlotFreeListener = () => void

const describe = (error: unknown): string => {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message
  }
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

const toError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(describe(error) || 'worker launch failed')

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

/**
 * Compose the Worker's opening message: the original request verbatim, its
 * source reference, task metadata and the role fragment. Deliberately NOTHING
 * else — no plan, no acceptance or test checklist, no rewritten requirement.
 */
export const buildAssignment = (task: Task, role: RoleConfig | undefined): string => {
  const lines = [
    '# 任务交接',
    '',
    '以下内容只含原始请求、来源引用与任务元信息。请按原始请求执行，不要自行扩充范围。',
    '',
    '## 原始请求',
    '',
    task.source.text,
    '',
    '## 来源引用',
    '',
    task.source.ref,
    '',
    '## 任务元信息',
    '',
    `- Task ID: ${task.id}`,
    `- 类型: ${task.type}`,
    ...(task.routingNote ? [`- 路由备注: ${task.routingNote}`] : []),
    `- 创建时间: ${new Date(task.createdAt).toISOString()}`,
  ]
  if (role && role.promptFragment.trim().length > 0) {
    lines.push('', '## 角色配置', '', role.promptFragment)
  }
  return `${lines.join('\n')}\n`
}

const sessionOf = (task: Task): SessionId | undefined => {
  for (const assignment of task.assignments) {
    if (assignment.workerSessionId) return assignment.workerSessionId
  }
  return undefined
}

/**
 * A Task that already produced a non-progress report has finished at least one
 * phase, so a new message to it is a `resume` rather than a `fan-out`
 * (spec §6.5: attach/revive reuses the same Worker, it is not a new dispatch).
 */
const isResumeOfFinishedPhase = (task: Task): boolean =>
  task.latestReport !== undefined && task.latestReport.kind !== 'progress'

export class WorkerManager {
  private readonly listeners = new Set<SlotFreeListener>()
  /**
   * Tasks whose slot this manager currently holds. `WorkerSlots.release()` is
   * count-level (extra slot first, not per-kind), so releasing on behalf of a
   * Task that never took a slot would steal another Task's capacity.
   */
  private readonly held = new Set<string>()
  /** Tasks with a launch in flight, so a duplicate `launch` cannot mint two sessions. */
  private readonly launching = new Set<string>()

  constructor(private readonly deps: WorkerManagerDeps) {}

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
   */
  async launch(taskId: string): Promise<void> {
    const task = this.requireTask(taskId)
    // A stopped Task is terminal: never start a Worker behind the user's back.
    // Returning is the documented no-op used by the queue drain in Task 8.
    if (this.store.isTerminal(taskId)) return
    // One Session per Task — a relaunch of a live Task is a no-op.
    if (sessionOf(task)) return
    // Re-entrancy guard: `launch` is async and callers may not await.
    if (this.launching.has(taskId)) return

    this.launching.add(taskId)
    try {
      if (!this.slots.tryAcquire('launch')) {
        this.slots.enqueue(taskId)
        return
      }
      this.held.add(taskId)
      await this.startWorker(task)
    } finally {
      this.launching.delete(taskId)
    }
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

    // Live Worker: the slot stays held, nothing else to do.
    if (outcome.kind === 'launched') return

    if (outcome.kind === 'stopped') {
      // stop() already cancelled the Session (if any) and released the slot;
      // here we only drop the assignment link so the Task stays clean.
      if (outcome.sessionId !== undefined) this.detachSession(task)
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
        const cwd = this.ensureTaskDirectory(taskId)
        if (!sessionId) {
          const created = await this.bridge.createWorkerSession(
            taskId,
            this.config.workerPreset,
            cwd,
          )
          // A stop may land while the Host is creating the Session; the
          // assignment link does not exist yet, so cancel the fresh one here.
          if (this.store.isTerminal(taskId)) {
            this.cancelQuietly(created)
            return { kind: 'stopped', sessionId: undefined }
          }
          sessionId = created
          this.attachSession(task, sessionId)
        }
        await this.bridge.inject(sessionId, buildAssignment(task, this.config.roleMap[task.type]))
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

  /** Deliver a follow-up message into the Task's existing Worker Session. */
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
    // Inject first: a refused injection must not be recorded as delivered input.
    await this.bridge.inject(sessionId, content)
    this.store.addInput(taskId, isResumeOfFinishedPhase(task) ? 'resume' : 'fan-out', content)
  }

  /**
   * Stop a Task: cancel its Worker turn, mark it `stopped`, free its slot and
   * notify slot-free listeners. Works for a queued `pending` Task with no
   * Session yet — then there is nothing to cancel and no slot to release.
   */
  stop(taskId: string, by: string): void {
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

    if (cancelError !== undefined) throw toError(cancelError)
  }

  /** How many Tasks are waiting for a slot. */
  pendingCount(): number {
    return this.slots.pendingCount()
  }

  /** Register a slot-free listener; returns its disposer (Task 8 drains here). */
  onSlotFree(fn: SlotFreeListener): () => void {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }

  /**
   * Release the slot this manager took for `taskId`, exactly once, then notify.
   * A Task that never held a slot (queued, or already released by `stop`) is a
   * no-op — releasing blindly would hand another Task's capacity away.
   */
  private releaseSlot(taskId: string): void {
    if (!this.held.delete(taskId)) return
    this.slots.release()
    // Copy: a listener may unsubscribe itself while being notified.
    for (const fn of [...this.listeners]) fn()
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
  private resolveWorkspaceRoot(): string {
    type DirectoryService = { defaultDirectory?: unknown }
    const ctx = this.deps.ctx as unknown as
      | { get?: (name: string) => unknown; workingDirectory?: DirectoryService }
      | undefined
    const candidates: unknown[] = []
    if (ctx && typeof ctx.get === 'function') candidates.push(ctx.get('workingDirectory'))
    candidates.push(ctx?.workingDirectory)
    for (const candidate of candidates) {
      const root = (candidate as DirectoryService | undefined)?.defaultDirectory
      if (typeof root === 'string' && root.trim().length > 0) return root
    }
    throw new Error(
      'WorkerManager: cannot resolve the workspace root for per-task directories; provide the ' +
        '`workingDirectory` service (its `defaultDirectory` is used) before launching Workers.',
    )
  }

  private ensureTaskDirectory(taskId: string): string {
    const dir = join(this.resolveWorkspaceRoot(), 'tasks', taskId)
    mkdirSync(dir, { recursive: true })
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
