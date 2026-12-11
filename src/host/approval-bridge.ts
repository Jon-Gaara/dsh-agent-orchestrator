/**
 * The approval bridge: an answer channel for Workers whose transcript nobody can open.
 *
 * A Worker blocked on a tool it has no permission for is still `running`, so the
 * Task state cannot show the wait, and the shipped approval UI lives INSIDE the
 * conversation composer — which a Worker session whose transcript cannot be opened
 * never reaches. That combination is a Worker stuck forever on a prompt nobody can
 * see, so this module keeps a ledger of open requests and lets the panel decide.
 *
 * `approval/request` is a WATERFALL run around the decision. The bridge starts the
 * native path with `next()` and races it against the panel's answer, so both remain
 * usable and whoever decides first wins. It must be registered with `prepend`: the
 * shipped UI hides every listener registered after it.
 */
import { fiberOn, fiberTimer } from './dsh-adapter.ts'
import { debugLog } from '../core/debug.ts'
import type { TaskStore } from '../core/store.ts'

/** The outcomes the Host understands. */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** One open request, keyed by the Task whose Worker is waiting on it. */
interface PendingApproval {
  taskId: string
  toolName: string
  /** Resolves the request from the panel. */
  answer: (outcome: ApprovalOutcome) => void
}

/** How long an unanswered request stays open before it settles itself. */
const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000

/** What the panel needs from the bridge. */
export interface ApprovalBridge {
  /** Task id → the tool awaiting a decision. */
  pendingApprovalsFor: () => ReadonlyMap<string, string>
  /**
   * Decide one request from the panel.
   *
   * @param taskId - the Task to answer for.
   * @param decision - allow it once, or reject it.
   * @returns false when no request is open for that Task any more.
   */
  answerApproval: (taskId: string, decision: 'allow' | 'deny') => boolean
}

/**
 * Install the bridge and return its panel-facing surface.
 *
 * @param ctx - the plugin context (for the global listener and the fibre timer).
 * @param store - the Task store, used to map a Worker session back to its Task.
 * @returns the two functions the Remote and the HTTP route expose.
 */
export const installApprovalBridge = (ctx: unknown, store: TaskStore): ApprovalBridge => {
  const pendingApprovals = new Map<string, string>()
  const pendingApprovalRequests = new Map<string, PendingApproval>()

  const pendingApprovalsFor = (): ReadonlyMap<string, string> => pendingApprovals

  const answerApproval = (taskId: string, decision: 'allow' | 'deny'): boolean => {
    const pending = pendingApprovalRequests.get(taskId)
    if (pending === undefined) {
      debugLog('approval: answer for a request that is no longer open', { taskId })
      return false
    }
    const outcome: ApprovalOutcome = decision === 'allow' ? 'allowed-once' : 'rejected'
    debugLog('approval: answered from the panel', { taskId, tool: pending.toolName, outcome })
    pending.answer(outcome)
    return true
  }

  fiberOn(ctx, 'approval/request', async (request: unknown, next: unknown) => {
    const req = request as { agent?: { id?: unknown }; toolName?: unknown } | undefined
    const sessionId = String(req?.agent?.id ?? '')
    const toolName = typeof req?.toolName === 'string' ? req.toolName : 'a tool'
    // Only a Worker session maps to a Task; a Router approval has no task row and
    // keeps the shipped behaviour untouched.
    const taskId = sessionId.length > 0 ? store.findByWorkerSession(sessionId) : undefined
    const callNext = next as () => Promise<ApprovalOutcome>
    if (taskId === undefined) return callNext()

    let resolvePanel: (outcome: ApprovalOutcome) => void = () => {}
    const fromPanel = new Promise<ApprovalOutcome>((resolve) => { resolvePanel = resolve })
    pendingApprovals.set(taskId, toolName)
    pendingApprovalRequests.set(taskId, { taskId, toolName, answer: resolvePanel })
    debugLog('approval: waiting on a human', { taskId, toolName })

    // The native answerer keeps its own waiting, but `unavailable` is NOT a
    // decision: it means "no answerer could handle this" (the shipped UI lives in
    // the conversation composer, which an unopenable Worker session never
    // reaches). Treating it as final would close the request before the panel could
    // answer — the exact case this channel exists for. So a real native outcome
    // wins, `unavailable` is ignored, and the panel keeps it open until it answers
    // or the timeout fires.
    const native = callNext()
      .catch((): ApprovalOutcome => 'unavailable')
      .then((outcome): Promise<ApprovalOutcome> =>
        outcome === 'unavailable' ? new Promise<ApprovalOutcome>(() => {}) : Promise.resolve(outcome))

    // Keep the canceller: the timer belongs to the fibre and dies with the plugin,
    // but one per approval that answers in a second would still hold a 10-minute
    // timer each.
    let cancelTimeout: (() => void) | undefined
    const timedOut = new Promise<ApprovalOutcome>((resolve) => {
      const schedule = fiberTimer(ctx)
      if (schedule === undefined) return
      cancelTimeout = schedule(() => resolve('unavailable'), APPROVAL_TIMEOUT_MS)
    })
    try {
      return await Promise.race([fromPanel, native, timedOut])
    } finally {
      // Whichever path settled it, the timeout must not outlive the request.
      try { cancelTimeout?.() } catch { /* already fired */ }
      pendingApprovals.delete(taskId)
      pendingApprovalRequests.delete(taskId)
      debugLog('approval: settled', { taskId })
    }
  }, { prepend: true })

  debugLog('approval: listener installed')
  return { pendingApprovalsFor, answerApproval }
}