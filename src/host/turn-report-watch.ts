/**
 * A Worker that stops talking without saying how it went.
 *
 * Spec §11 promises one specific recovery for this:
 *
 * > turn 结束无终态 Report → 向该 Worker 请求一次状态；仍无则 Task `failed`
 *
 * Without it, a Worker that ends its turn without calling `worker_report` leaves
 * the Task `running`. Nothing notices until the Watchdog's silence window
 * expires — minutes of a user waiting on work that already stopped.
 *
 * The check is simple because the state machine already carries the answer: a
 * terminal report TRANSITIONS the Task out of `running` (to `ready` / `blocked`
 * / `failed`). So "the turn ended and the state is still `running`" IS "no
 * terminal report yet" — no timestamp arithmetic, no bookkeeping of reports.
 *
 * Asked once per Task: the injected prompt starts a new turn, and the second
 * turn end with the Task still `running` means the Worker ignored the request,
 * which is the point to stop waiting.
 */
import type { SessionBridge } from './session-bridge.ts'
import type { TaskStore } from '../core/store.ts'
import { debugLog } from '../core/debug.ts'

/** What the Worker is told when its turn ends without a terminal report. */
export const ASK_TEXT = [
  '你的 turn 即将结束，但这个任务还没有终态报告。',
  '',
  '请用 `worker_report` 汇报：仍在进行用 `progress`，需要人决定用 `waiting`（必须带 `attention.question`），',
  '完成用 `ready`，做不下去用 `blocked`，失败用 `failed`。',
  '如果你确实已经结束工作，请给出 `ready` 或 `failed`。',
].join('\n')

export interface TurnReportWatchDeps {
  store: TaskStore
  bridge: Pick<SessionBridge, 'inject'>
  /**
   * Called when the watcher gives up on a Task.
   *
   * Everything a failure must do lives here, because the watcher only knows the
   * Task id: `setReport` alone changed the state and NOTHING else — the slot was
   * never released (three give-ups deadlocked a maxWorkers pool for good) and the
   * Router was never told. Supplied by the entry as `reportRelay.submit(…, 'host')`,
   * which records the report, releases the slot and notifies.
   *
   * Omitted only in unit tests that assert the decision itself.
   */
  onGaveUp?: (taskId: string, report: { kind: 'failed'; summary: string; producedAt: number }) => void
  /**
   * Give up after this many turn ends without a terminal report.
   *
   * 2 = ask once, then fail on the next one (spec §11). Kept configurable so a
   * deployment that wants more patience can raise it.
   */
  giveUpAfter?: number
  onError?: (error: unknown) => void
}

/**
 * Watches Worker turns for a missing terminal report.
 *
 * Fed by the plugin's `agent/turn-stopping` listener; the module knows nothing
 * about DSH events, so it is testable without a host.
 */
export class TurnReportWatch {
  /** Task id → how many turn ends have passed without a terminal report. */
  private readonly strikes = new Map<string, number>()
  private readonly giveUpAfter: number

  constructor(private readonly deps: TurnReportWatchDeps) {
    this.giveUpAfter = Math.max(1, deps.giveUpAfter ?? 2)
  }

  /**
   * One Worker turn is about to close.
   *
   * @param sessionId - the Session whose turn is ending.
   * @returns what this call did, for tests and logging.
   */
  onTurnStopping(sessionId: string): 'ignored' | 'asked' | 'failed' {
    const taskId = this.deps.store.findByWorkerSession(sessionId)
    if (taskId === undefined) return 'ignored'
    const task = this.deps.store.getTask(taskId)
    if (task === undefined) return 'ignored'

    // A terminal report moves the Task out of `running`; anything else is a
    // Task that is no longer in flight for unrelated reasons (a human stop, a
    // queued Task that never launched).
    if (task.state !== 'running') {
      this.strikes.delete(taskId)
      return 'ignored'
    }

    const strikes = (this.strikes.get(taskId) ?? 0) + 1
    if (strikes >= this.giveUpAfter) {
      this.strikes.delete(taskId)
      debugLog('turn-report: giving up after an unanswered ask', { taskId, strikes })
      const report = {
        kind: 'failed' as const,
        summary:
          `Worker 的 turn 已结束 ${strikes} 次，仍未提交终态报告（已催报一次）。` +
          '任务被判定为失败；可在面板里重新设为追问目标以继续。',
        producedAt: Date.now(),
      }
      try {
        if (this.deps.onGaveUp !== undefined) {
          this.deps.onGaveUp(taskId, report)
        } else {
          // No hand-off configured (unit tests): still record the verdict, with
          // the right attribution, so the state change is at least honest.
          this.deps.store.setReport(taskId, report, 'host')
        }
      } catch (error) {
        this.deps.onError?.(error)
      }
      return 'failed'
    }

    const prevStrikes = this.strikes.get(taskId)
    this.strikes.set(taskId, strikes)
    const rollbackStrike = (): void => {
      if (this.strikes.get(taskId) !== strikes) return
      if (prevStrikes === undefined) this.strikes.delete(taskId)
      else this.strikes.set(taskId, prevStrikes)
    }
    debugLog('turn-report: asking for a status report', { taskId, strikes })
    try {
      void this.deps.bridge.inject(sessionId, ASK_TEXT).catch((error: unknown) => {
        rollbackStrike()
        this.deps.onError?.(error)
      })
    } catch (error) {
      // A synchronous throw (torn-down bridge) must not escape into the host's
      // serial dispatch, and must not advance the failure strike count.
      rollbackStrike()
      this.deps.onError?.(error)
    }
    return 'asked'
  }

  /** Forget a Task's strikes (a new Task, or one that reported and was revived). */
  reset(taskId: string): void {
    this.strikes.delete(taskId)
  }

  /** How many Tasks currently have an outstanding ask. */
  get pendingAsks(): number {
    return this.strikes.size
  }
}