import { makeTaskId, makeInputId, makeAssignmentId } from '../ids.ts'
import type { Task, TaskState, SourceRef, Input, InputKind, Report, ReportKind, Disposition, TaskReview, ReviewModelInfo } from '../types.ts'

/** Structured error for writes attempted on a terminal (stopped) Task. */
export class TaskTerminalError extends Error {
  readonly code = 'terminal' as const
  constructor(readonly taskId: string, readonly state: TaskState) {
    super(`terminal task ${taskId} is ${state}; worker tools are refused`)
    this.name = 'TaskTerminalError'
  }
}

export type PersistFn = (tasks: Task[], dispositions: Disposition[]) => void | Promise<void>
export type PersistErrorFn = (error: unknown) => void

// Explicit stop is always allowed (spec §8 「叫停优先」): a Task can be stopped
// from ANY non-terminal state, including `pending` (slot-full queued Tasks,
// spec §11). `stopped` is the single terminal state — nothing leaves it.
// `ready`/`failed` are finished but NOT terminal: spec §8 「已结束且非人工停止
// 的 Task 恢复为 running」, so an attach to a completed Task revives it.
/**
 * Legal state moves.
 *
 * Report outcome states (`waiting`/`ready`/`blocked`/`failed`) are reachable
 * from every live state, not only from `running`: a Worker may report `waiting`
 * and then `ready`, or be revived and report again, and each report is the
 * authoritative outcome. `stopped` stays absorbing, and `running` stays the
 * revival target for `attach`.
 */
const ALLOWED: Record<TaskState, readonly TaskState[]> = {
  pending: ['running', 'waiting', 'ready', 'blocked', 'failed', 'stopped'],
  running: ['waiting', 'ready', 'blocked', 'failed', 'stopped'],
  waiting: ['running', 'ready', 'blocked', 'failed', 'stopped'],
  blocked: ['running', 'waiting', 'ready', 'failed', 'stopped'],
  ready: ['running', 'waiting', 'blocked', 'failed', 'stopped'],
  failed: ['running', 'waiting', 'ready', 'blocked', 'stopped'],
  stopped: [],
}

/**
 * The Task state a report kind implies.
 *
 * `progress` is not an outcome: the Task keeps whatever live state it had.
 * The mapping lives beside the state machine so every writer of a report gets
 * the transition, instead of each caller having to remember it (the real-session
 * bug: a Worker reported `ready`, the report was recorded, and the Task stayed
 * `running` forever — the panel showed work in progress that had finished).
 */
const REPORT_STATE: Partial<Record<ReportKind, TaskState>> = {
  waiting: 'waiting',
  ready: 'ready',
  blocked: 'blocked',
  failed: 'failed',
}

const TERMINAL: readonly TaskState[] = ['stopped']

/**
 * States in which the Task is no longer WORKING.
 *
 * Deliberately wider than TERMINAL: `ready` / `blocked` / `failed` can all be
 * revived (attach, a follow-up), but until that happens the Task has stopped,
 * which is what `ended.at` records.
 *
 * The distinction was the bug behind a finished Task elapsed time growing
 * forever: only `stopped` set `ended`, so the panel fell back to `now`.
 */
const FINISHED: readonly TaskState[] = ['ready', 'blocked', 'failed', 'stopped']

/**
 * States in which a Task still owns live work.
 *
 * Removing one would drop a Worker whose session is still running, so removal
 * is refused for these; `stop` is the way out.
 */
const IN_FLIGHT: readonly TaskState[] = ['pending', 'running', 'waiting']

export class TaskStore {
  private readonly tasks = new Map<string, Task>()
  private readonly dispositions = new Map<string, Disposition>()
  private persistFn: PersistFn | undefined
  private persistErrorFn: PersistErrorFn | undefined
  private persistError: unknown
  private readonly removeListeners = new Set<(taskId: string, task: Task) => void>()

  onPersist(fn: PersistFn): () => void {
    this.persistFn = fn
    return () => { if (this.persistFn === fn) this.persistFn = undefined }
  }

  onTaskRemoved(fn: (taskId: string, task: Task) => void): () => void {
    this.removeListeners.add(fn)
    return () => { this.removeListeners.delete(fn) }
  }

  /** Observe persistence failures instead of silently swallowing them. */
  onPersistError(fn: PersistErrorFn): () => void {
    this.persistErrorFn = fn
    return () => { if (this.persistErrorFn === fn) this.persistErrorFn = undefined }
  }

  /** Most recent persistence failure (cleared on the next successful write). */
  get lastPersistError(): unknown {
    return this.persistError
  }

  /** Rebuild state from a serialized snapshot (used by restoreStore). */
  load(snapshot: { tasks?: Task[]; dispositions?: Disposition[] }): void {
    this.tasks.clear()
    this.dispositions.clear()
    for (const t of snapshot.tasks ?? []) this.tasks.set(t.id, t)
    for (const d of snapshot.dispositions ?? []) this.dispositions.set(d.sourceRef, d)
  }

  private persist(): void {
    if (!this.persistFn) return
    let result: void | Promise<void>
    try {
      result = this.persistFn(this.listTasks(), this.listDispositions())
    } catch (error) {
      // A synchronous throw must NOT abort the in-memory mutation; record it.
      this.persistError = error
      this.persistErrorFn?.(error)
      return
    }
    if (result && typeof (result as Promise<void>).then === 'function') {
      void (result as Promise<void>).then(
        () => { this.persistError = undefined },
        (error: unknown) => {
          this.persistError = error
          this.persistErrorFn?.(error)
        },
      )
      return
    }
    this.persistError = undefined
  }

  private require(id: string): Task {
    const t = this.tasks.get(id)
    if (!t) throw new Error(`unknown task ${id}`)
    return t
  }

  private assertNotTerminal(id: string): Task {
    const t = this.require(id)
    if (this.isTerminal(id)) throw new TaskTerminalError(id, t.state)
    return t
  }

  createTask(source: SourceRef, type: string, routingNote?: string, routerSessionId?: string): Task {
    const existing = this.dispositions.get(source.ref)
    if (existing?.taskId) {
      const t = this.tasks.get(existing.taskId)
      if (t) return t
    }
    const now = Date.now()
    let id = makeTaskId()
    while (this.tasks.has(id)) id = makeTaskId()
    const task: Task = {
      id,
      threadId: id,
      type,
      source,
      ...(routingNote !== undefined ? { routingNote } : {}),
      ...(typeof routerSessionId === 'string' && routerSessionId.length > 0 ? { routerSessionId } : {}),
      state: 'pending',
      assignments: [{ id: makeAssignmentId(), taskId: id, state: 'pending' }],
      inputs: [],
      createdAt: now,
      updatedAt: now,
      stoppedByHuman: false,
    }
    this.tasks.set(id, task)
    this.upsertDisposition(source.ref, 'accept', id)
    return task
  }

  getTask(id: string): Task | undefined {
    return this.tasks.get(id)
  }

  listTasks(): Task[] {
    return [...this.tasks.values()]
  }

  listDispositions(): Disposition[] {
    return [...this.dispositions.values()]
  }

  transition(id: string, state: TaskState, by: string, reason = ''): Task {
    const t = this.require(id)
    if (t.stoppedByHuman) {
      throw new Error(`illegal transition ${t.state} -> ${state}: task ${id} was stopped by a human`)
    }
    if (!ALLOWED[t.state].includes(state)) {
      throw new Error(`illegal transition ${t.state} -> ${state} for task ${id}`)
    }
    const now = Date.now()
    t.state = state
    t.updatedAt = now
    if (FINISHED.includes(state)) {
      t.ended = { at: now, by, reason, outcome: state }
    } else {
      // A revived Task is working again: its stop time no longer applies.
      t.ended = undefined
    }
    if (state === 'stopped' && by === 'human') t.stoppedByHuman = true
    this.persist()
    return t
  }

  addInput(taskId: string, kind: InputKind, content: string): Input {
    const t = this.assertNotTerminal(taskId)
    const input: Input = {
      id: makeInputId(), taskId, kind, content, deliveredAt: Date.now(),
    }
    t.inputs.push(input)
    t.updatedAt = Date.now()
    this.persist()
    return input
  }

  /**
   * Record a report and apply the state it implies.
   *
   * The report IS the outcome: recording it without moving the Task left a
   * finished Worker looking `running` forever, so the slot/panel accounting and
   * `attach` revival all ran against a stale state. `waiting` is a live state
   * (the Worker asked a question), `ready`/`blocked`/`failed` are finished but
   * revivable, and `progress` leaves the state alone.
   */
  /**
   * Record a report and apply the state it implies.
   *
   * @param taskId - the Task the report is about.
   * @param report - what was reported.
   * @param by - who reported. The Watchdog writes reports too, and storing its
   *   verdict as `worker` made the panel show a human-looking `blocked` that the
   *   Worker never sent (session 69fac36c3b read exactly like that).
   */
  setReport(taskId: string, report: Report, by = 'worker'): void {
    const t = this.assertNotTerminal(taskId)
    t.latestReport = report
    const next = REPORT_STATE[report.kind]
    // A human stop wins over any report (叫停优先); `transition` would throw,
    // and a late report must not resurrect or rewrite a stopped Task.
    if (next !== undefined && next !== t.state && !t.stoppedByHuman) {
      if (ALLOWED[t.state].includes(next)) {
        this.transition(taskId, next, by, `report: ${report.kind}`)
        return
      }
    }
    t.updatedAt = Date.now()
    this.persist()
  }

  markInputRead(taskId: string, inputId: string): void {
    const t = this.assertNotTerminal(taskId)
    const input = t.inputs.find(i => i.id === inputId)
    if (!input) throw new Error(`unknown input ${inputId} for task ${taskId}`)
    if (input.readAt === undefined) input.readAt = Date.now()
    t.updatedAt = Date.now()
    this.persist()
  }

  /**
   * Remove a finished Task from the store, together with the dispositions that
   * name it.
   *
   * Cleaning up history is a real operation (a crash can leave rows that can
   * never be re-opened), but it must never race a live Worker: an in-flight
   * Task (`pending` / `running` / `waiting`) is refused, and `stop` is the
   * documented way to end one first. The dispositions are dropped with it — a
   * stale `accept` row would claim its source message was routed to a Task that
   * no longer exists, so re-sending that message would be silently swallowed.
   *
   * @param taskId - the Task to remove; unknown ids are a no-op.
   * @throws when the Task is still in flight.
   */
  removeTask(taskId: string): void {
    const task = this.tasks.get(taskId)
    if (task === undefined) return
    if (IN_FLIGHT.includes(task.state)) {
      throw new Error(`cannot remove task ${taskId}: it is in flight (${task.state}); stop it first`)
    }
    if (task.review?.state === 'pending' || task.review?.state === 'running') {
      throw new Error(`cannot remove task ${taskId}: review is ${task.review.state}; stop it first`)
    }
    this.tasks.delete(taskId)
    for (const [sourceRef, disposition] of [...this.dispositions]) {
      if (disposition.taskId === taskId) this.dispositions.delete(sourceRef)
    }
    for (const fn of this.removeListeners) {
      try { fn(taskId, task) } catch { /* ignore */ }
    }
    this.persist()
  }

  /**
   * Re-attach a Worker session that already belongs to this Task.
   *
   * The link is lost when a Task is stopped (`detachSession` clears it so a
   * relaunch mints a fresh Session) and by a crash between creating the Session
   * and recording it. The Session itself survives, and its directory name
   * carries the Task id, so the link can be restored instead of leaving the row
   * permanently un-openable. Never overwrites an existing link.
   *
   * @param taskId - the Task to relink.
   * @param workerSessionId - the Session that serves it.
   * @returns true when the link was written.
   */
  /**
   * Mark the Task's assignment finished while KEEPING its session id.
   *
   * `detachSession` deletes the id, which is right when a relaunch must mint a
   * fresh one. It is wrong when the Worker stopped working but the Session still
   * exists: the panel should still be able to open it. `sessionOf()` ignores an
   * `ended` assignment, so nothing is delivered there.
   *
   * @param taskId - the Task whose assignment ended.
   */
  /**
   * Record that this Task's Worker session cannot be shown.
   *
   * Called when a person opened it and found an empty page: the projection
   * cache cannot detect that case, because the data is genuinely complete. The
   * panel stops offering the button afterwards.
   *
   * @param taskId - the Task whose session is unusable.
   */
  markWorkerSessionBroken(taskId: string, broken = true): void {
    const task = this.tasks.get(taskId)
    if (task === undefined) return
    if ((task.workerSessionBroken === true) === broken) return
    if (broken) task.workerSessionBroken = true
    else delete task.workerSessionBroken
    task.updatedAt = Date.now()
    this.persist()
  }
  setReview(taskId: string, review: TaskReview): void {
    const task = this.require(taskId)
    task.review = review
    task.updatedAt = Date.now()
    this.persist()
  }
  setWorkerModel(taskId: string, model: ReviewModelInfo): void {
    const task = this.tasks.get(taskId)
    const assignment = task?.assignments[0]
    if (task === undefined || assignment === undefined) return
    if (
      assignment.workerModel?.provider === model.provider
      && assignment.workerModel?.model === model.model
    ) return
    assignment.workerModel = { provider: model.provider, model: model.model }
    this.persist()
  }
  markAssignmentRunning(taskId: string): boolean {
    if (this.isTerminal(taskId)) return false
    const task = this.tasks.get(taskId)
    const assignment = task?.assignments[0]
    if (task === undefined || assignment === undefined || assignment.state === 'ended') return false
    const now = Date.now()
    assignment.state = 'running'
    assignment.startedAt ??= now
    task.updatedAt = now
    this.persist()
    return true
  }
  endAssignment(taskId: string): void {
    const task = this.tasks.get(taskId)
    const assignment = task?.assignments[0]
    if (task === undefined || assignment === undefined) return
    if (assignment.state === 'ended') return
    assignment.state = 'ended'
    assignment.endedAt ??= Date.now()
    task.updatedAt = Date.now()
    this.persist()
  }
  /**
   * Whether `workerSessionId` belongs to the Task's latest assignment carrying a
   * session id. Prevents reviving superseded older sessions even after the newer
   * assignment has also ended.
   */
  isLatestWorkerSession(taskId: string, workerSessionId: string): boolean {
    const task = this.tasks.get(taskId)
    if (task === undefined) return false
    let latestSessionId: string | undefined
    for (const a of task.assignments) {
      if (a.workerSessionId !== undefined && a.workerSessionId.length > 0) {
        latestSessionId = a.workerSessionId
      }
    }
    return latestSessionId === workerSessionId
  }

  reviveAssignment(taskId: string, workerSessionId: string): boolean {
    if (this.isTerminal(taskId)) return false
    const task = this.tasks.get(taskId)
    if (task === undefined) return false
    if (!this.isLatestWorkerSession(taskId, workerSessionId)) return false
    const assignment = task.assignments.find((a) => a.workerSessionId === workerSessionId)
    if (assignment === undefined) return false
    if (assignment.state === 'ended') {
      const now = Date.now()
      assignment.state = 'running'
      delete assignment.endedAt
      assignment.startedAt ??= now
      task.updatedAt = now
      this.persist()
    }
    return true
  }
  relinkWorkerSession(taskId: string, workerSessionId: string): boolean {
    const task = this.tasks.get(taskId)
    if (task === undefined || workerSessionId.length === 0) return false
    const assignment = task.assignments[0]
    if (assignment === undefined) return false
    if (assignment.workerSessionId !== undefined) return false
    assignment.workerSessionId = workerSessionId
    // Follow the TASK's state rather than assuming it is live: recovery can
    // relink a Task that has already finished, and marking that assignment
    // `running` would make `sessionOf()` claim a live Worker for a dead Task.
    const inFlight = task.state === 'running' || task.state === 'pending' || task.state === 'waiting'
    assignment.state = inFlight ? 'running' : 'ended'
    if (!inFlight) assignment.endedAt ??= Date.now()
    assignment.startedAt ??= Date.now()
    task.updatedAt = Date.now()
    this.persist()
    return true
  }

  findByThread(threadId: string): string | undefined {
    for (const t of this.tasks.values()) if (t.threadId === threadId) return t.id
    return undefined
  }

  /**
   * The Task a Worker session belongs to, if any.
   *
   * The Worker session id is recorded on the Task's assignment, so this is the
   * reverse lookup the Worker tool scoping needs: the calling session (from the
   * tool run context) → the Task it may act on.
   */
  findByWorkerSession(workerSessionId: string): string | undefined {
    for (const t of this.tasks.values()) {
      if (t.assignments.some(a => a.workerSessionId === workerSessionId)) return t.id
    }
    return undefined
  }

  isTerminal(taskId: string): boolean {
    const t = this.tasks.get(taskId)
    return t ? TERMINAL.includes(t.state) || t.stoppedByHuman : false
  }

  upsertDisposition(sourceRef: string, kind: string, taskId?: string, reason?: string): Disposition {
    const d: Disposition = {
      sourceRef, kind,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(reason !== undefined ? { reason } : {}),
      at: Date.now(),
    }
    this.dispositions.set(sourceRef, d)
    this.persist()
    return d
  }
}
