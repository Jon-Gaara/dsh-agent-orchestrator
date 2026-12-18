/**
 * ReportRelay — relays Worker reports upward into the Router Session's inbox
 * (spec §7 「Worker 向上汇报」).
 *
 * Rules this class owns:
 * - **Write-then-notify.** `submit` first persists the report on the Task via
 *   `store.setReport`, then injects ONE structured message
 *   (`{ type: 'worker-report', taskId, report }`) into the Router session. The
 *   Router is never made to wait: there is no `job_output`, no sleep, no
 *   polling — the report simply arrives as an inbox message.
 * - **The write is authoritative, the delivery is retried.** A delivery can
 *   fail for two ordinary reasons: the Router session is not identified yet
 *   (learned at `agent/created`, after a Worker may already be reporting), or
 *   the injection itself throws. The report is already durable, so a delivery
 *   problem must neither fail the Worker's `worker_report` tool (it would
 *   invite a duplicate retry of a write that succeeded) nor silently drop the
 *   notification (the Router would never learn the Task finished). It is queued
 *   and retried with backoff instead; `flushPending()` delivers everything the
 *   moment the Router becomes known.
 * - **Terminal-report dedup by `taskId:kind`.** A terminal report (`ready` /
 *   `blocked` / `failed`) must not produce a SECOND terminal notification for
 *   the same task+kind, so a Router that resumes a Task and gets the same
 *   milestone again does not re-see it — and a pending retry of that milestone
 *   is not duplicated either. The store still records the newest report.
 *   Progress/waiting reports inject every time so the Router keeps visibility.
 * - **Slot release hand-off.** A terminal report means the Worker is done, so
 *   the optional `workerManager` gets exactly one `complete(taskId)` call per
 *   terminal kind — the same dedup key as the notification, and `complete` is
 *   itself idempotent (its doc comment designates ReportRelay as a caller).
 * - **Terminal tasks are refused, not corrupted.** A report arriving for a
 *   Task the human already stopped is a bug upstream; `store.setReport` throws
 *   `TaskTerminalError` before anything is injected or completed, and we let
 *   that error propagate (no swallowed errors). Refusing beats ignoring
 *   because the Worker-side caller gets a real failure to diagnose.
 * - **`attention` is a Report field**, carried verbatim inside the single
 *   injected message — never a second injection or a separate Task state.
 */
import type { TaskStore } from '../core/store.ts'
import type { SessionBridge } from './session-bridge.ts'
import type { WorkerManager } from './worker-manager.ts'
import type { Report, ReportKind } from '../types.ts'
import { debugLog } from '../core/debug.ts'

const TERMINAL_KINDS: readonly ReportKind[] = ['ready', 'blocked', 'failed']

/** Backoff defaults: 1 s → 5 s → 30 s → 5 min, then every 5 min, up to the cap. */
/** Terminal keys kept for de-duplication (oldest evicted past this). */
const NOTIFIED_LIMIT = 1024

/**
 * Render a Worker report as the text the Router session receives.
 *
 * Injected text is user-visible, so it must read like a message. A JSON
 * envelope made a real session show `{"type":"worker-report",…}` to the user.
 *
 * @param taskId - the Task the report is about.
 * @param report - what the Worker said.
 * @returns a short, human-readable notice that still names the id and kind.
 */
/**
 * Render the ONE-LINE notice the Router session receives.
 *
 * Injected text is user-visible, and the user does not want a protocol dump (or
 * a long summary they can read in the panel) in their conversation. The notice
 * therefore carries only what the Router needs to react — which Task reached
 * which state — and points at `router_read` for the rest.
 *
 * @param taskId - the Task the report is about.
 * @param report - what the Worker said.
 * @returns a single short line.
 */
export const renderReportNotice = (
  taskId: string,
  report: { kind: string; headline?: string },
): string => {
  const headline = typeof report.headline === 'string' ? report.headline.replace(/\s+/g, ' ').trim() : ''
  const head = headline.length > 0 ? ` · ${headline}` : ''
  return `[Worker] ${taskId} · ${report.kind}${head} — 用 \`router_read\` 查看详情，再用 \`router_reply\` 回复用户。`
}

export const DEFAULT_RELAY_DELAYS_MS: readonly number[] = [1_000, 5_000, 30_000, 300_000]

/** Delivery-retry settings (see `config.ts`). */
export interface RelayRetryConfig {
  enabled: boolean
  delaysMs: number[]
  maxAttempts: number
}

/** Optional seams for the retry loop. */
export interface RelayOptions extends Partial<RelayRetryConfig> {
  /**
   * Register a one-shot delayed callback and return its canceller.
   *
   * The entry passes `ctx.setTimeout`; tests pass a manual queue. Without it the
   * relay cannot retry and degrades to the single-attempt behaviour (logged).
   */
  schedule?: (fn: () => void, ms: number) => () => void
  /** Observe failures that must not abort the relay. */
  onError?: (error: unknown) => void
  /** Observe a notification abandoned after every attempt failed. */
  onGiveUp?: (info: { taskId: string; kind: ReportKind; attempts: number }) => void
}

/** One notification waiting for a successful delivery. */
interface PendingDelivery {
  /** Dedup identity: the terminal key, or a unique id for non-terminal kinds. */
  key: string
  taskId: string
  kind: ReportKind
  message: string
  /** Delivery attempts made so far (0 before the first try). */
  attempts: number
  inFlight?: boolean
  cancelTimer?: () => void
  /**
   * Which Router this one belongs to.
   *
   * With several Router sessions live, "the" Router is not an answer: a report
   * must go to the Router that OWNS the Task. Absent for reports queued before
   * the Task's Router was known, which fall back to the wired reader.
   */
  targetRouterSessionId?: string
}

export class ReportRelay {
  /** Terminal `taskId:kind` keys already announced. */
  /**
   * Terminal keys already notified (`taskId:kind`).
   *
   * Bounded: a long-lived process would otherwise accumulate one entry per
   * finished Task forever. Evicting the oldest only risks a duplicate
   * notification for an ancient Task, which is far cheaper than unbounded growth.
   */
  private readonly notified = new Set<string>()
  /** Notifications awaiting delivery, in submission order. */
  private readonly pending = new Map<string, PendingDelivery>()
  /** Monotonic id for non-terminal deliveries (progress never dedups). */
  private sequence = 0
  /** Late-bound slot owner (see {@link attachWorkerManager}). */
  private manager: WorkerManager | undefined

  constructor(
    private readonly store: TaskStore,
    private readonly bridge: SessionBridge,
    /**
     * The Router session id. A plain string, or a reader returning it, because
     * the Router session is learned at `agent/created` time (Task 8) — after
     * this object is constructed. A reader keeps that late binding in one place
     * instead of leaving a stale empty id behind.
     */
    private readonly routerSessionId: string | (() => string),
    private readonly workerManager?: WorkerManager,
    private readonly options: RelayOptions = {},
  ) {}

  private get retryEnabled(): boolean {
    return this.options.enabled === true
  }

  private get delays(): readonly number[] {
    const configured = this.options.delaysMs
    return configured !== undefined && configured.length > 0 ? configured : DEFAULT_RELAY_DELAYS_MS
  }

  private get maxAttempts(): number {
    const configured = this.options.maxAttempts
    return Number.isFinite(configured) && (configured as number) > 0 ? (configured as number) : 10
  }

  /**
   * Record a terminal key, evicting the oldest once the cap is reached.
   *
   * @param key - the `taskId:kind` milestone that was notified.
   */
  private rememberNotified(key: string): void {
    this.notified.add(key)
    if (this.notified.size <= NOTIFIED_LIMIT) return
    const excess = this.notified.size - NOTIFIED_LIMIT
    let dropped = 0
    for (const old of this.notified) {
      if (dropped >= excess) break
      this.notified.delete(old)
      dropped++
    }
  }
  /**
   * Forget every de-duplication key for one Task.
   *
   * A terminal key is `taskId:kind` and lives forever, which is right for a
   * Task that finishes once. A REVIVED Task finishes again: after a follow-up
   * it reports `ready` a second time, the old key matched, and the Router was
   * never told the follow-up completed (the report was stored, the notification
   * silently dropped). Called wherever a Task is revived to `running`.
   *
   * @param taskId - the Task that started a new run.
   */
  forgetTask(taskId: string): void {
    const prefix = `${taskId}:`
    for (const key of [...this.notified]) {
      if (key.startsWith(prefix)) this.notified.delete(key)
    }
    this.cancelPending(taskId)
  }
  private sessionId(): string {
    return typeof this.routerSessionId === 'function' ? this.routerSessionId() : this.routerSessionId
  }

  /**
   * Bind the WorkerManager that owns the slot ledger.
   *
   * The entry builds this relay before the manager (the manager needs the
   * bridge first), so the hand-off is late rather than circular.
   *
   * @param manager - the manager to call `complete(taskId)` on.
   */
  attachWorkerManager(manager: WorkerManager): void {
    this.manager = manager
  }

  /** The manager to release slots through, whichever way it was supplied. */
  private get slots(): WorkerManager | undefined {
    return this.manager ?? this.workerManager
  }

  /** How many notifications are waiting for delivery (diagnostics/tests). */
  get pendingCount(): number {
    return this.pending.size
  }

  /**
   * Record a report, release the slot it implies, and tell the Router.
   *
   * @param taskId - the Task the report is about.
   * @param report - what was reported.
   * @param by - who reported. The Worker is the default; the plugin's own
   *   verdicts pass `host` / `watchdog` so the panel does not read them as the
   *   Worker's own claim.
   */
  async submit(taskId: string, report: Report, by = 'worker'): Promise<void> {
    // Throws TaskTerminalError for a stopped Task — surfaced, not swallowed.
    this.store.setReport(taskId, report, by)
    await this.notify(taskId, report)
  }

  /**
   * Deliver a report WITHOUT touching the store or the slot ledger.
   *
   * `TaskCoordinator.report` records the report and releases the slot itself, so
   * it needs the notification half alone. Splitting them keeps one implementation
   * of the de-duplication and retry rules while letting the coordinator own the
   * state change.
   *
   * @param taskId - the Task the report is about.
   * @param report - what was reported.
   * @param targetRouterSessionId - where to send it; defaults to the wired reader.
   */
  async notify(
    taskId: string,
    report: Report,
    targetRouterSessionId?: string,
    /** Release the Task's slot too. `false` when the coordinator already did. */
    releaseSlot = true,
  ): Promise<void> {
    // Spec §9.2: `progress` is an internal note, never an announcement.
    if (report.kind === 'progress') return
    const terminal = TERMINAL_KINDS.includes(report.kind)

    const key = terminal ? `${taskId}:${report.kind}` : `${taskId}:${report.kind}:${++this.sequence}`
    // A terminal milestone is CLAIMED when it is first queued, not when it is
    // finally delivered: otherwise a second identical report arriving while the
    // first one is still retrying would enqueue (and later deliver) again.
    if (terminal && (this.notified.has(key) || this.pending.has(key))) return

    // AFTER the claim: a duplicate terminal report must not release a slot that
    // belongs to the current run.
    if (terminal && releaseSlot) this.slots?.complete(taskId)


    // A READABLE notice, not a JSON envelope: whatever is injected lands in the
    // Router session's transcript, which the user reads. The task id and kind
    // are still present — the Router needs them to act — but the text reads like
    // a message instead of a protocol dump.
    const message = renderReportNotice(taskId, report)
    const delivery: PendingDelivery = {
      key, taskId, kind: report.kind, message, attempts: 0,
      ...(targetRouterSessionId === undefined ? {} : { targetRouterSessionId }),
    }

    if (!this.retryEnabled) {
      // Preserved legacy behaviour: one attempt, the caller sees the failure.
      await this.deliverOrThrow(delivery, terminal)
      return
    }

    this.pending.set(key, delivery)
    await this.attempt(delivery)
  }

  /**
   * Forget a Task's terminal de-duplication keys.
   *
   * Alias of {@link forgetTask} with the name the coordinator uses; a revived
   * Task finishes again and must be able to announce it.
   *
   * @param taskId - the Task starting a new run.
   */
  clearTerminalDedup(taskId: string): void {
    this.forgetTask(taskId)
  }

  /** Record a terminal milestone as notified (used after aggregated digest delivery succeeds). */
  markTerminalNotified(taskId: string, kind: ReportKind): void {
    const task = this.store.getTask(taskId)
    if (task !== undefined && task.state === 'running') return
    if (TERMINAL_KINDS.includes(kind)) {
      this.rememberNotified(`${taskId}:${kind}`)
    }
  }

  /**
   * Drop every queued or retrying notification for one Task.
   *
   * A stopped Task will never report, so its retries are pure noise — and its
   * claimed key would suppress a legitimate later notification.
   *
   * @param taskId - the Task that will no longer report.
   */
  cancelPending(taskId: string): void {
    const prefix = `${taskId}:`
    for (const [key, delivery] of [...this.pending]) {
      if (!key.startsWith(prefix)) continue
      delivery.cancelTimer?.()
      this.pending.delete(key)
    }
  }

  /**
   * Deliver the backlog addressed to ONE Router.
   *
   * With several Routers live, flushing everything when any of them appears
   * would deliver reports belonging to a Router that is still absent — and the
   * injection would land in a session that is not theirs. Unbound deliveries
   * (queued before the Task's Router was known) go to whoever flushed.
   *
   * @param routerSessionId - the Router that just became available.
   */
  flushForRouter(routerSessionId: string): void {
    for (const delivery of [...this.pending.values()]) {
      const target = delivery.targetRouterSessionId
      if (target !== undefined && target !== routerSessionId) continue
      void this.attempt(delivery)
    }
  }
  /**
   * Try every pending notification once.
   *
   * Called by the entry when the Router session becomes known: reports that
   * arrived before identification are delivered then instead of being lost.
   */
  flushPending(): void {
    for (const delivery of [...this.pending.values()]) {
      void this.attempt(delivery)
    }
  }

  /** Cancel every pending retry (plugin teardown). */
  dispose(): void {
    for (const delivery of this.pending.values()) {
      delivery.cancelTimer?.()
      delivery.cancelTimer = undefined
    }
    this.pending.clear()
  }

  /** One delivery attempt plus its retry scheduling. */
  private async attempt(delivery: PendingDelivery): Promise<void> {
    // Only the active queued entry may run, and never two attempts concurrently.
    const current = this.pending.get(delivery.key)
    if (current !== delivery || delivery.inFlight) return
    const sessionId = delivery.targetRouterSessionId ?? this.sessionId()
    if (sessionId.length === 0) {
      // The Router is not identified yet. This is NOT a failure and must not
      // consume an attempt: the notification waits for `flushPending`.
      debugLog('relay: deferred until the Router session is known', {
        taskId: delivery.taskId,
        kind: delivery.kind,
      })
      return
    }

    delivery.inFlight = true
    delivery.attempts++
    try {
      await this.bridge.inject(sessionId, delivery.message)
      this.settle(delivery)
    } catch (error) {
      this.options.onError?.(error)
      debugLog('relay: delivery failed', {
        taskId: delivery.taskId,
        kind: delivery.kind,
        attempt: delivery.attempts,
        message: String(error),
      })
      this.scheduleRetry(delivery)
    } finally {
      delivery.inFlight = false
    }
  }

  /** Mark a delivery finished: stop retrying, and consume the terminal key. */
  private settle(delivery: PendingDelivery): void {
    delivery.cancelTimer?.()
    delivery.cancelTimer = undefined
    // If forgetTask / cancelPending (or a newer delivery) already removed or
    // replaced this entry while `inject` was in flight, do NOT re-record `notified`.
    if (this.pending.get(delivery.key) !== delivery) return
    this.pending.delete(delivery.key)
    if (TERMINAL_KINDS.includes(delivery.kind)) this.rememberNotified(delivery.key)
  }

  /** Queue the next attempt, or give up when the budget is spent. */
  private scheduleRetry(delivery: PendingDelivery): void {
    if (this.pending.get(delivery.key) !== delivery) return
    if (delivery.attempts >= this.maxAttempts) {
      if (this.pending.get(delivery.key) === delivery) this.pending.delete(delivery.key)
      debugLog('relay: giving up', {
        taskId: delivery.taskId,
        kind: delivery.kind,
        attempts: delivery.attempts,
      })
      this.options.onGiveUp?.({ taskId: delivery.taskId, kind: delivery.kind, attempts: delivery.attempts })
      return
    }
    const schedule = this.options.schedule
    if (typeof schedule !== 'function') {
      // No timer service: keep the notification so `flushPending` can still
      // deliver it, but say why nothing is being retried automatically.
      debugLog('relay: no scheduler; delivery stays pending', { taskId: delivery.taskId })
      return
    }
    const delays = this.delays
    const index = Math.min(delivery.attempts - 1, delays.length - 1)
    const delay = delays[index]
    delivery.cancelTimer?.()
    delivery.cancelTimer = schedule(() => {
      delivery.cancelTimer = undefined
      void this.attempt(delivery)
    }, delay)
  }

  /** Legacy path (retry disabled): one attempt, failure reaches the caller. */
  private async deliverOrThrow(delivery: PendingDelivery, terminal: boolean): Promise<void> {
    const sessionId = delivery.targetRouterSessionId ?? this.sessionId()
    if (sessionId.length === 0) {
      // Historical behaviour: nothing to notify, the dedup key stays unconsumed
      // so the same terminal kind can still notify once the session is known.
      return
    }
    await this.bridge.inject(sessionId, delivery.message)
    if (terminal) this.rememberNotified(delivery.key)
  }
}