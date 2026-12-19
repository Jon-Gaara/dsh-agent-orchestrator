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

const isAbortSignalLike = (value: unknown): value is {
  readonly aborted: boolean
  readonly reason?: unknown
  addEventListener: (type: 'abort', listener: () => void, options?: { once?: boolean }) => void
  removeEventListener: (type: 'abort', listener: () => void) => void
} =>
  value !== null
  && typeof value === 'object'
  && typeof (value as { aborted?: unknown }).aborted === 'boolean'
  && typeof (value as { addEventListener?: unknown }).addEventListener === 'function'
  && typeof (value as { removeEventListener?: unknown }).removeEventListener === 'function'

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
      signal?: unknown
    } | undefined
    const sessionId = sessionIdOfAgent(req?.agent)
    const toolName = typeof req?.toolName === 'string' ? req.toolName : 'a tool'
    // Only a Worker session maps to a Task; a Router approval has no task row and
    // keeps the shipped behaviour untouched.
    const taskId = sessionId.length > 0 ? store.findByWorkerSession(sessionId) : undefined
    const callNext = next as () => Promise<ApprovalOutcome>
    if (taskId === undefined) return callNext()

    // Downstream listeners (notably DSH's `dsh-api-gateway` -> browser UI
    // "等待审批" card) stay alive until `req.signal` aborts or the browser itself
    // answers. When the Super Agent panel settles the approval first (or it
    // times out), `dsh-user-approval` has already captured the outer `signal`,
    // so replacing `req.signal` with a bridge-owned `AbortController` signal
    // lets us abort downstream on settlement and dismiss the stale card in the
    // Worker session UI without aborting the tool's own `exec.signal`.
    const hasRawSignal = req?.signal !== undefined
    const originalSignal = isAbortSignalLike(req?.signal) ? req.signal : undefined
    if (originalSignal?.aborted) return 'cancelled'

    // Never overwrite a non-undefined signal we don't recognize (e.g. a custom
    // non-AbortSignal-like object); only wrap absent or duck-typed signals.
    const shouldWrapSignal = !hasRawSignal || originalSignal !== undefined
    const bridgeController = new AbortController()
    let resolveOriginCancel: ((value: ApprovalOutcome) => void) | undefined
    const cancelledOnOrigin = new Promise<ApprovalOutcome>((resolve) => {
      resolveOriginCancel = resolve
    })
    const onOriginalAbort = () => {
      bridgeController.abort(originalSignal?.reason)
      resolveOriginCancel?.('cancelled')
    }

    let listenerAttached = false
    let signalReplaced = false
    let hadOwnSignal = false
    let savedSignalDescriptor: PropertyDescriptor | undefined
    let approvalId: string | undefined
    let captured: { summary: string; preview: string } | undefined
    let cancelTimeout: (() => void) | undefined
    let nativeSettled = false
    let outcome: ApprovalOutcome = 'cancelled'

    try {
      if (originalSignal !== undefined) {
        originalSignal.addEventListener('abort', onOriginalAbort, { once: true })
        listenerAttached = true
      }
      if (shouldWrapSignal && req !== null && typeof req === 'object') {
        try {
          hadOwnSignal = Object.prototype.hasOwnProperty.call(req, 'signal')
          savedSignalDescriptor = hadOwnSignal ? Object.getOwnPropertyDescriptor(req, 'signal') : undefined
          ;(req as { signal?: AbortSignal }).signal = bridgeController.signal
          signalReplaced = true
        } catch (error) {
          debugLog('approval: failed to wrap request signal (ignored)', { taskId, message: String(error) })
        }
      }

      const now = Date.now()
      pruneCaptured(now)
      const callId = typeof req?.callId === 'string' ? req.callId : ''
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

      const mintedId = mintApprovalId()
      approvalId = mintedId
      const reason = resolveApprovalReason(req?.displayReason, req?.reason)

      let resolvePanel: (value: ApprovalOutcome) => void = () => {}
      const fromPanel = new Promise<ApprovalOutcome>((resolve) => { resolvePanel = resolve })
      pendingById.set(mintedId, {
        id: mintedId,
        taskId,
        toolName,
        ...(captured !== undefined ? { summary: captured.summary, preview: captured.preview } : {}),
        ...(reason !== undefined ? { reason } : {}),
        answer: resolvePanel,
      })
      debugLog('approval: waiting on a human', { taskId, approvalId: mintedId, toolName })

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
        .then((value): Promise<ApprovalOutcome> =>
          value === 'unavailable' ? new Promise<ApprovalOutcome>(() => {}) : Promise.resolve(value))

      // Keep the canceller: the timer belongs to the fibre and dies with the plugin,
      // but one per approval that answers in a second would still hold a 10-minute
      // timer each.
      const timedOut = new Promise<ApprovalOutcome>((resolve) => {
        const schedule = fiberTimer(ctx)
        if (schedule === undefined) return
        cancelTimeout = schedule(() => resolve('unavailable'), APPROVAL_TIMEOUT_MS)
      })

      const winner = await Promise.race([
        fromPanel.then((value) => ({ source: 'panel' as const, value })),
        native.then((value) => ({ source: 'native' as const, value })),
        cancelledOnOrigin.then((value) => ({ source: 'origin' as const, value })),
        timedOut.then((value) => ({ source: 'timeout' as const, value })),
      ])
      nativeSettled = winner.source === 'native'
      outcome = winner.value
      return outcome
    } finally {
      // Whichever path settled it, the timeout, outer abort listener, restored
      // req.signal, and non-native downstream UI request must be cleaned up.
      try { cancelTimeout?.() } catch { /* already fired */ }
      if (listenerAttached && originalSignal !== undefined) {
        originalSignal.removeEventListener('abort', onOriginalAbort)
      }
      if (signalReplaced && req !== null && typeof req === 'object') {
        try {
          if (hadOwnSignal && savedSignalDescriptor !== undefined) {
            Object.defineProperty(req, 'signal', savedSignalDescriptor)
          } else {
            delete (req as { signal?: AbortSignal }).signal
          }
        } catch (error) {
          debugLog('approval: failed to restore request signal (ignored)', { taskId, message: String(error) })
        }
      }
      if (!nativeSettled && !bridgeController.signal.aborted) {
        bridgeController.abort(new DOMException(`approval settled (${outcome})`, 'AbortError'))
      }
      if (approvalId !== undefined) {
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
