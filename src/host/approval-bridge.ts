/**
 * The approval bridge: an answer channel for Workers whose transcript nobody can open,
 * plus safe per-call parameter capture for on-demand previewing.
 *
 * `tools/pre-execute` captures and redacts arguments keyed by `${sessionId}\0${callId}`.
 * Note DSH's real pipeline order: the entire `tools/pre-execute` waterfall finishes
 * BEFORE `serviceAsk` fires `approval/request`, so captured entries are NOT deleted in
 * `pre-execute`'s `finally` block. Instead they are consumed on `approval/request`,
 * cleaned up on `tools/result`, and bounded by a 15-minute TTL + 256-entry cap.
 *
 * Open approvals are tracked by a plugin-minted opaque `approvalId` so concurrent
 * tool approvals on the same Worker Task never overwrite each other.
 */
import { randomBytes } from 'node:crypto'
import { fiberOn, fiberTimer } from './dsh-adapter.ts'
import { buildApprovalPreview } from '../core/approval-preview.ts'
import { debugLog } from '../core/debug.ts'
import type { TaskStore } from '../core/store.ts'
import type { ApprovalPreviewDetail, PendingApprovalSummary } from '../types.ts'

/** The outcomes the Host understands. */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

export type { ApprovalPreviewDetail }

interface CapturedCall {
  toolName: string
  rawArgs: unknown
  capturedAt: number
}

interface PendingApproval {
  id: string
  taskId: string
  toolName: string
  summary?: string
  preview?: string
  reason?: string
  /** Resolves the request from the panel. */
  answer: (outcome: ApprovalOutcome) => void
}

/** How long an unanswered request stays open before it settles itself. */
const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000
/** Maximum captured in-flight calls retained before evicting oldest. */
const CAPTURED_LIMIT = 256
/** Fallback TTL for captured call parameters whose result event never arrived. */
const CAPTURED_TTL_MS = 15 * 60 * 1000

/** What the panel needs from the bridge. */
export interface ApprovalBridge {
  /** Task id → first open tool awaiting a decision (backward compatible). */
  pendingApprovalsFor: () => ReadonlyMap<string, string>
  /** Task id → all open approvals with lightweight redacted summaries. */
  pendingApprovalDetailsFor: () => ReadonlyMap<string, readonly PendingApprovalSummary[]>
  /** Fetch the full redacted parameter preview for one open approval on demand. */
  getApprovalPreview: (taskId: string, approvalId: string) => ApprovalPreviewDetail | null
  /**
   * Decide one request from the panel.
   *
   * When `approvalId` is provided, answers that exact request (verifying `taskId`).
   * When omitted, answers only if `taskId` has a single open request; refuses
   * ambiguous multi-approval states by returning `false`.
   */
  answerApproval: (taskId: string, decision: 'allow' | 'deny', approvalId?: string) => boolean
}

export interface ApprovalSettledEvent {
  approvalId: string
  taskId: string
  toolName: string
  summary?: string
  outcome: ApprovalOutcome
  settledAt: number
}

export interface ApprovalBridgeOptions {
  /** Invoked when an approval waterfall settles via any path (panel, native UI, timeout, cancel). */
  onSettled?: (event: ApprovalSettledEvent) => void
}

const sessionIdOfAgent = (agent: unknown): string => {
  const a = agent as { id?: unknown; session?: { id?: unknown } } | undefined
  if (typeof a?.session?.id === 'string' && a.session.id.length > 0) return a.session.id
  if (typeof a?.id === 'string' && a.id.length > 0) return a.id
  return ''
}

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined

/**
 * Extract a human-readable approval reason from DSH's `displayReason` map
 * (`{ en: string, [locale]: string }`) with fixed Chinese-first fallback,
 * then falling back to `reason`.
 */
export const resolveApprovalReason = (
  displayReason: unknown,
  reason: unknown,
): string | undefined => {
  if (displayReason !== null && typeof displayReason === 'object' && !Array.isArray(displayReason)) {
    const map = displayReason as Record<string, unknown>
    const picked =
      nonEmptyString(map['zh-CN'])
      ?? nonEmptyString(map.zh)
      ?? nonEmptyString(map.en)
    if (picked !== undefined) return picked
  }
  return nonEmptyString(reason)
}

/**
 * Install the bridge and return its panel-facing surface.
 *
 * @param ctx - the plugin context (for global listeners and the fibre timer).
 * @param store - the Task store, used to map a Worker session back to its Task.
 */
export const installApprovalBridge = (
  ctx: unknown,
  store: TaskStore,
  opts?: ApprovalBridgeOptions,
): ApprovalBridge => {
  const capturedCalls = new Map<string, CapturedCall>()
  const pendingById = new Map<string, PendingApproval>()
  let seq = 0

  const mintApprovalId = (): string => `apr-${++seq}-${randomBytes(2).toString('hex')}`

  const pruneCaptured = (now = Date.now()): void => {
    for (const [key, entry] of capturedCalls) {
      if (now - entry.capturedAt > CAPTURED_TTL_MS) {
        capturedCalls.delete(key)
      }
    }
    while (capturedCalls.size > CAPTURED_LIMIT) {
      const oldest = capturedCalls.keys().next().value
      if (oldest === undefined) break
      capturedCalls.delete(oldest)
    }
  }

  const pendingApprovalsFor = (): ReadonlyMap<string, string> => {
    const out = new Map<string, string>()
    for (const pending of pendingById.values()) {
      if (!out.has(pending.taskId)) out.set(pending.taskId, pending.toolName)
    }
    return out
  }

  const pendingApprovalDetailsFor = (): ReadonlyMap<string, readonly PendingApprovalSummary[]> => {
    const out = new Map<string, PendingApprovalSummary[]>()
    for (const pending of pendingById.values()) {
      let list = out.get(pending.taskId)
      if (list === undefined) {
        list = []
        out.set(pending.taskId, list)
      }
      list.push({
        id: pending.id,
        toolName: pending.toolName,
        ...(pending.summary !== undefined && pending.summary.length > 0 ? { summary: pending.summary } : {}),
        ...(pending.reason !== undefined ? { reason: pending.reason } : {}),
        hasPreview: pending.preview !== undefined && pending.preview.length > 0,
      })
    }
    return out
  }

  const getApprovalPreview = (taskId: string, approvalId: string): ApprovalPreviewDetail | null => {
    const pending = pendingById.get(approvalId)
    if (pending === undefined || pending.taskId !== taskId) return null
    return {
      id: pending.id,
      toolName: pending.toolName,
      ...(pending.summary !== undefined && pending.summary.length > 0 ? { summary: pending.summary } : {}),
      ...(pending.preview !== undefined && pending.preview.length > 0 ? { preview: pending.preview } : {}),
      ...(pending.reason !== undefined ? { reason: pending.reason } : {}),
    }
  }

  const answerApproval = (
    taskId: string,
    decision: 'allow' | 'deny',
    approvalId?: string,
  ): boolean => {
    let pending: PendingApproval | undefined
    if (approvalId !== undefined && approvalId.length > 0) {
      const candidate = pendingById.get(approvalId)
      if (candidate !== undefined && candidate.taskId === taskId) {
        pending = candidate
      }
    } else {
      const matches: PendingApproval[] = []
      for (const entry of pendingById.values()) {
        if (entry.taskId === taskId) matches.push(entry)
      }
      if (matches.length === 1) {
        pending = matches[0]
      } else if (matches.length > 1) {
        debugLog('approval: ambiguous answer without approvalId', { taskId, count: matches.length })
        return false
      }
    }

    if (pending === undefined) {
      debugLog('approval: answer for a request that is no longer open', { taskId, approvalId })
      return false
    }
    // Remove immediately so duplicate concurrent POSTs in the same microtask
    // window cannot answer the same request twice.
    pendingById.delete(pending.id)
    const outcome: ApprovalOutcome = decision === 'allow' ? 'allowed-once' : 'rejected'
    debugLog('approval: answered from the panel', {
      taskId,
      approvalId: pending.id,
      tool: pending.toolName,
      outcome,
    })
    pending.answer(outcome)
    return true
  }

  // Capture lightweight argument reference BEFORE the waterfall resolves into `serviceAsk`.
  // Do NOT redact/stringify here on the hot path, and do NOT delete in `finally`:
  // `approval/request` fires after this waterfall exits.
  fiberOn(ctx, 'tools/pre-execute', (execution: unknown, next: unknown) => {
    try {
      const exec = execution as {
        callId?: unknown
        name?: unknown
        arguments?: unknown
        agent?: unknown
      } | undefined
      const sessionId = sessionIdOfAgent(exec?.agent)
      const callId = typeof exec?.callId === 'string' ? exec.callId : ''
      if (sessionId.length > 0 && callId.length > 0 && store.findByWorkerSession(sessionId) !== undefined) {
        const toolName = typeof exec?.name === 'string' ? exec.name : 'a tool'
        const now = Date.now()
        capturedCalls.set(`${sessionId}\0${callId}`, {
          toolName,
          rawArgs: exec?.arguments,
          capturedAt: now,
        })
        pruneCaptured(now)
      }
    } catch (error) {
      debugLog('approval: pre-execute capture failed (ignored)', { message: String(error) })
    }
    return typeof next === 'function' ? (next as () => unknown)() : Promise.resolve({ kind: 'allow' })
  }, { prepend: true })

  // Clean up parameters for every completed tool call that never needed approval
  // (or after approval finished).
  fiberOn(ctx, 'tools/result', (execution: unknown) => {
    const exec = execution as { callId?: unknown; agent?: unknown } | undefined
    const sessionId = sessionIdOfAgent(exec?.agent)
    const callId = typeof exec?.callId === 'string' ? exec.callId : ''
    if (sessionId.length > 0 && callId.length > 0) {
      capturedCalls.delete(`${sessionId}\0${callId}`)
    }
  })

  fiberOn(ctx, 'approval/request', async (request: unknown, next: unknown) => {
    const req = request as {
      agent?: unknown
      toolName?: unknown
      callId?: unknown
      reason?: unknown
      displayReason?: unknown
    } | undefined
    const sessionId = sessionIdOfAgent(req?.agent)
    const toolName = typeof req?.toolName === 'string' ? req.toolName : 'a tool'
    // Only a Worker session maps to a Task; a Router approval has no task row and
    // keeps the shipped behaviour untouched.
    const taskId = sessionId.length > 0 ? store.findByWorkerSession(sessionId) : undefined
    const callNext = next as () => Promise<ApprovalOutcome>
    if (taskId === undefined) return callNext()

    const now = Date.now()
    pruneCaptured(now)
    const callId = typeof req?.callId === 'string' ? req.callId : ''
    let captured: { summary: string; preview: string } | undefined
    if (callId.length > 0) {
      const key = `${sessionId}\0${callId}`
      const rawCaptured = capturedCalls.get(key)
      capturedCalls.delete(key)
      if (rawCaptured !== undefined) {
        try {
          captured = buildApprovalPreview(rawCaptured.toolName || toolName, rawCaptured.rawArgs)
        } catch (error) {
          debugLog('approval: preview build failed (ignored)', {
            taskId,
            toolName,
            message: String(error),
          })
        }
      }
    }

    const approvalId = mintApprovalId()
    const reason = resolveApprovalReason(req?.displayReason, req?.reason)

    let resolvePanel: (outcome: ApprovalOutcome) => void = () => {}
    const fromPanel = new Promise<ApprovalOutcome>((resolve) => { resolvePanel = resolve })
    pendingById.set(approvalId, {
      id: approvalId,
      taskId,
      toolName,
      ...(captured !== undefined ? { summary: captured.summary, preview: captured.preview } : {}),
      ...(reason !== undefined ? { reason } : {}),
      answer: resolvePanel,
    })
    debugLog('approval: waiting on a human', { taskId, approvalId, toolName })

    // The native answerer keeps its own waiting, but `unavailable` is NOT a
    // decision: it means "no answerer could handle this" (the shipped UI lives in
    // the conversation composer, which an unopenable Worker session never
    // reaches). Treating it as final would close the request before the panel could
    // answer — the exact case this channel exists for. So a real native outcome
    // wins, `unavailable` is ignored, and the panel keeps it open until it answers
    // or the timeout fires.
    const native = (async () => {
      if (typeof callNext !== 'function') return 'unavailable' as ApprovalOutcome
      return await callNext()
    })()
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
    let outcome: ApprovalOutcome = 'cancelled'
    try {
      outcome = await Promise.race([fromPanel, native, timedOut])
      return outcome
    } finally {
      // Whichever path settled it, the timeout must not outlive the request.
      try { cancelTimeout?.() } catch { /* already fired */ }
      pendingById.delete(approvalId)
      debugLog('approval: settled', { taskId, approvalId, outcome })
      try {
        opts?.onSettled?.({
          approvalId,
          taskId,
          toolName,
          ...(captured?.summary !== undefined ? { summary: captured.summary } : {}),
          outcome,
          settledAt: Date.now(),
        })
      } catch (error) {
        debugLog('approval: onSettled threw (ignored)', { message: String(error) })
      }
    }
  }, { prepend: true })

  debugLog('approval: listener installed')
  return {
    pendingApprovalsFor,
    pendingApprovalDetailsFor,
    getApprovalPreview,
    answerApproval,
  }
}
