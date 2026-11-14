/**
 * ReportRelay — relays Worker reports upward into the Router Session's inbox
 * (spec §7 「Worker 向上汇报」).
 *
 * Rules this class owns:
 * - **Write-then-notify.** `submit` first persists the report on the Task via
 *   `store.setReport`, then injects ONE structured message
   * (`{ type: 'worker-report', taskId, report }`) into the Router session. The
 *   Router is never made to wait: there is no `job_output`, no sleep, no
 *   polling — the report simply arrives as an inbox message.
 * - **Terminal-report dedup by `taskId:kind`.** A terminal report (`ready` /
 *   `blocked` / `failed`) must not produce a SECOND terminal notification for
 *   the same task+kind, so a Router that resumes a Task and gets the same
 *   milestone again does not re-see it. The store still records the newest
 *   report. Progress/waiting reports inject every time so the Router keeps
 *   visibility.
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

const TERMINAL_KINDS: readonly ReportKind[] = ['ready', 'blocked', 'failed']

export class ReportRelay {
  private readonly notified = new Set<string>()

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
  ) {}

  private sessionId(): string {
    return typeof this.routerSessionId === 'function' ? this.routerSessionId() : this.routerSessionId
  }

  async submit(taskId: string, report: Report): Promise<void> {
    // Throws TaskTerminalError for a stopped Task — surfaced, not swallowed.
    this.store.setReport(taskId, report)
    const key = `${taskId}:${report.kind}`
    const terminal = TERMINAL_KINDS.includes(report.kind)
    if (terminal && this.notified.has(key)) return
    if (terminal) {
      this.notified.add(key)
      // Exactly one complete() per terminal kind; WorkerManager.complete is
      // idempotent, but we keep the call site deduped too.
      this.workerManager?.complete(taskId)
    }
    await this.bridge.inject(
      this.sessionId(),
      JSON.stringify({ type: 'worker-report', taskId, report }),
    )
  }
}
