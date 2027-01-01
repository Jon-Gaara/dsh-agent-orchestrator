/**
 * Watchdog — recover a Worker that stopped producing anything.
 *
 * The failure this exists for: a Worker session goes quiet (the model never
 * answers, or the turn ended without a terminal report). Nothing else notices,
 * so the Task stays `running`, its slot stays held, and once the pool is full
 * every later accept queues behind a Worker that will never report. The plugin
 * looks alive and does nothing.
 *
 * Design choices that matter:
 *
 * - **Heartbeat是 `session/event`.** Any event from the Worker's session proves
 *   it is still producing; a streaming reply therefore never counts as silence.
 *   Judging by "how long has this Task existed" would kill long tasks.
 * - **Baseline is `max(last activity, task.updatedAt)`.** A Task that was just
 *   created has no events yet; without this the first sweep would kill it.
 * - **`blocked`, not `failed`.** A silent Worker is recoverable: the human sees
 *   it in the panel and can attach again or stop it. `failed` would claim a
 *   verdict nobody made. (spec §11's "ask the Worker once, then fail" is the
 *   next layer, not this one.)
 * - **Slot release goes through `WorkerManager.complete`.** It owns the ledger
 *   of held slots and drains the queue; releasing anywhere else would either
 *   leak the slot or steal another Task's capacity.
 */
import { TaskStore } from '../core/store.ts'
import type { Task } from '../types.ts'
import { debugLog } from '../core/debug.ts'

/** Resolved Watchdog settings (see `config.ts` for the schema). */
/** Tasks whose queue reminder is remembered (oldest evicted past this). */
const REMINDED_LIMIT = 1024

export interface WatchdogConfig {
  enabled: boolean
  sweepMs: number
  silenceMs: number
  queueRemindMs: number
  /**
   * Window for a session that has never produced a single event since the Task
   * was (re)delivered — see `PluginConfig.watchdog.noResponseMs`.
   */
  noResponseMs: number
}

/** What one sweep did, in order — returned so callers and tests can observe it. */
export type WatchdogAction =
  | { kind: 'silenced'; taskId: string; silentMs: number }
  | { kind: 'orphaned'; taskId: string; silentMs: number }
  | { kind: 'reminded'; taskId: string; waitedMs: number }

export interface WatchdogDeps {
  store: TaskStore
  /** Cancel a Worker session (the bridge's synchronous cancel). */
  bridge: { cancel: (sessionId: string) => void }
  /** Release the slot a Task holds, then drain the queue. */
  workerManager: { complete: (taskId: string) => void }
  /**
   * Surface a Task that has been queued longer than the limit.
   *
   * Supplied by the entry, which can reach the Router session (the reminder
   * lands in its inbox). Omitted in tests and in deployments without a Router.
   */
  onQueueRemind?: (taskId: string, waitedMs: number) => void
  /** Optional observer invoked whenever Watchdog silences a stuck/orphaned Worker. */
  onSilenced?: (taskId: string, silentMs: number, at: number) => void
  /** Clock seam; defaults to `Date.now`. */
  now?: () => number
  /** Observe failures that must not abort a sweep. */
  onError?: (error: unknown) => void
}

export class Watchdog {
  /** taskId → last time its Worker produced an event. */
  private readonly activity = new Map<string, number>()
  /**
   * Tasks already reminded about their queue wait (once each).
   *
   * Bounded: the ids of finished Tasks would otherwise accumulate for the life
   * of the process. Eviction only risks a second reminder for an ancient Task.
   */
  private readonly reminded = new Set<string>()
  private stopTimer: (() => void) | undefined

  constructor(
    private readonly deps: WatchdogDeps,
    private readonly config: WatchdogConfig,
  ) {}

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  /** Whether this instance will do anything at all. */
  get enabled(): boolean {
    return this.config.enabled === true
  }

  /**
   * Record that a Worker session produced an event.
   *
   * @param sessionId - the session that emitted.
   * @param at - event time (defaults to now); the tests supply a clock.
   */
  touch(sessionId: string, at?: number): void {
    if (!this.enabled) return
    const taskId = this.deps.store.findByWorkerSession(sessionId)
    if (taskId === undefined) return
    this.activity.set(taskId, at ?? this.now())
  }

  /**
   * Start periodic sweeps.
   *
   * @param scheduler - registers a repeating callback and returns its disposer
   *   (the entry passes `ctx.setInterval`).
   * @returns the disposer that stops sweeping.
   */
  start(scheduler: (fn: () => void, ms: number) => () => void): () => void {
    if (!this.enabled) return () => {}
    this.stopTimer?.()
    const period = Math.max(1_000, this.config.sweepMs)
    this.stopTimer = scheduler(() => { this.sweepSafely() }, period)
    return () => {
      this.stopTimer?.()
      this.stopTimer = undefined
    }
  }

  /** Stop the periodic sweeps without disposing the instance. */
  stop(): void {
    this.stopTimer?.()
    this.stopTimer = undefined
  }

  /** Run one sweep, containing failures so a timer tick can never throw. */
  sweepSafely(): void {
    try {
      this.sweep()
    } catch (error) {
      this.deps.onError?.(error)
      debugLog('watchdog: sweep threw', { message: String(error) })
    }
  }

  /**
   * Judge every Task once.
   *
   * @returns what was done, in Task order; empty when nothing qualified.
   */
  sweep(): WatchdogAction[] {
    this.pruneActivity()
    if (!this.enabled) return []
    const now = this.now()
    const actions: WatchdogAction[] = []

    for (const task of this.deps.store.listTasks()) {
      if (task.state === 'running') {
        const action = this.sweepRunning(task, now)
        if (action !== undefined) actions.push(action)
        continue
      }
      if (task.state === 'pending') {
        const action = this.sweepQueued(task, now)
        if (action !== undefined) actions.push(action)
      }
    }
    return actions
  }

  /** Silence check for one running Task. */
  private sweepRunning(task: Task, now: number): WatchdogAction | undefined {
    const sessionId = task.assignments[0]?.workerSessionId
    if (sessionId === undefined || sessionId.length === 0) {
      // A Task can be `running` with NO Worker session at all: the launch died
      // before recording one (a crash during the create retries), and a restart
      // then persists exactly that shape. Nothing will ever drive it — there is
      // no session to heartbeat, so the silence rule below can never fire.
      const stuckMs = now - task.updatedAt
      if (stuckMs < this.config.silenceMs) return undefined
      debugLog('watchdog: orphaned running task', { taskId: task.id, stuckMs })
      try {
        this.deps.store.setReport(task.id, {
          kind: 'blocked',
          summary:
            'This task is running but owns no Worker session (its launch never completed), ' +
            'so nothing can make progress. Attach to retry it, or stop the task.',
          producedAt: now,
        }, 'watchdog')
        this.deps.store.endAssignment(task.id)
        this.deps.workerManager.complete(task.id)
        this.deps.onSilenced?.(task.id, stuckMs, now)
      } catch (error) {
        this.deps.onError?.(error)
      }
      return { kind: 'orphaned', taskId: task.id, silentMs: stuckMs }
    }

    const lastActivity = this.activity.get(task.id)
    // A freshly created Task has no events yet: its own update time is the
    // baseline, or the very first sweep would kill work that just began.
    const baseline = Math.max(lastActivity ?? 0, task.updatedAt)
    const silentMs = now - baseline
    // A session that has NEVER spoken is a different failure from one that went
    // quiet: a delivery went in and nothing came back, so waiting the full
    // silence window only delays a recovery the user is already noticing.
    const limit = lastActivity === undefined ? this.config.noResponseMs : this.config.silenceMs
    if (silentMs < limit) return undefined

    debugLog('watchdog: worker silent', { taskId: task.id, sessionId, silentMs })
    this.silence(task, sessionId, silentMs, now, lastActivity === undefined)
    return { kind: 'silenced', taskId: task.id, silentMs }
  }

  /** Interrupt the Worker, record why, and give the slot back. */
  private silence(task: Task, sessionId: string, silentMs: number, now: number, neverSpoke = false): void {
    // Cancel first: a broken cancel must not keep a turn running, and it is
    // surfaced rather than swallowed.
    try {
      this.deps.bridge.cancel(sessionId)
    } catch (error) {
      this.deps.onError?.(error)
      debugLog('watchdog: cancel failed', { taskId: task.id, message: String(error) })
    }

    // The report IS the state change (`TaskStore.setReport` moves the Task to
    // the state its kind implies), so this both records the cause and makes the
    // row look recovered in the panel.
    try {
      this.deps.store.setReport(task.id, {
        kind: 'blocked',
        summary: neverSpoke
          ? ('The Worker session produced no activity at all in the ' +
            `${Math.round(silentMs / 60000)} min since this task was (re)delivered, so it ` +
            'is not working on the request. Attach to retry it, or stop the task.')
          : (`Worker silent for ${Math.round(silentMs / 60000)} min; the Watchdog cancelled its turn ` +
            'and released the slot. Attach to revive it, or stop the task.'),
        producedAt: now,
      }, 'watchdog')
        this.deps.store.endAssignment(task.id)
    } catch (error) {
      this.deps.onError?.(error)
      debugLog('watchdog: recording the silence failed', { taskId: task.id, message: String(error) })
    }

    // Slot ownership belongs to WorkerManager's ledger; `complete` is the
    // documented way to return it (and it drains the queue afterwards).
    try {
      this.deps.workerManager.complete(task.id)
    } catch (error) {
      this.deps.onError?.(error)
      debugLog('watchdog: releasing the slot failed', { taskId: task.id, message: String(error) })
    }

    try {
      this.deps.onSilenced?.(task.id, silentMs, now)
    } catch (error) {
      this.deps.onError?.(error)
    }

    this.activity.delete(task.id)
  }

  /**
   * Forget activity for Tasks that are no longer in flight.
   *
   * `silence()` removes an entry when IT recovers a Worker; a Task that ends
   * normally (a terminal report, a human stop) left its entry behind, so the map
   * only ever grew with the process.
   */
  private pruneActivity(): void {
    for (const taskId of [...this.activity.keys()]) {
      const task = this.deps.store.getTask(taskId)
      if (task === undefined) { this.activity.delete(taskId); continue }
      if (task.state !== 'running' && task.state !== 'pending') this.activity.delete(taskId)
    }
  }

  /** Queue-wait reminder for one pending Task, at most once. */
  private sweepQueued(task: Task, now: number): WatchdogAction | undefined {
    if (this.reminded.has(task.id)) return undefined
    const waitedMs = now - task.updatedAt
    if (waitedMs < this.config.queueRemindMs) return undefined

    this.reminded.add(task.id)
    if (this.reminded.size > REMINDED_LIMIT) {
      const excess = this.reminded.size - REMINDED_LIMIT
      let dropped = 0
      for (const old of this.reminded) {
        if (dropped >= excess) break
        this.reminded.delete(old)
        dropped++
      }
    }
    debugLog('watchdog: queued too long', { taskId: task.id, waitedMs })
    try {
      this.deps.onQueueRemind?.(task.id, waitedMs)
    } catch (error) {
      this.deps.onError?.(error)
    }
    return { kind: 'reminded', taskId: task.id, waitedMs }
  }
}