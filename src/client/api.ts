/**
 * The Client's bridge to the Host's `@Remote` panel surface.
 *
 * The Host half registers one service — `routerWorkerPanel` — exposing four
 * Remote methods: `snapshot()`, `selectTarget(taskId)`, `stopTask(taskId)` and
 * `openWorker(taskId)` (see `src/host/remote.ts`). From the browser those
 * methods are reached through the Typert Gateway: the namespace service
 * `ctx.remote.<namespace>` (the namespace defaults to the Host service key) or,
 * when the deployment serves the generic `/api` channel, through the
 * Connection RPC channel.
 *
 * This module deliberately resolves the surface at CALL time and tolerates its
 * absence: a panel that cannot reach the Host shows an empty, honest state
 * instead of throwing into the render path. Every function returns `null` (or
 * `false`) on failure — the brief's rule "失败时返回 null，控制路径不受影响".
 *
 * NOTE (Task 11 report): the exact runtime shape of a `dsh-agent-orchestrator`
 * Remote on the Client could not be confirmed against a live Harness (the
 * Client inspect provider was unreachable for the whole task). Both plausible
 * shapes are attempted, in order, and the first that answers wins.
 */
import type {
  ApprovalPreviewDetail,
  EvolutionSnapshot,
  EvolutionTriggerResult,
  PanelEvolutionSummary,
  PanelSnapshot,
  PolicyAction,
  TuningAction,
} from '../types.ts'
/**
 * The plugin's own HTTP route (see src/host/panel-route.ts).
 *
 * A third-party bundle cannot appear on `ctx.remote`: that namespace is built
 * from contributions generated inside the DSH repository at its own build time,
 * so a bundle's own Host service is never mounted there. Bundles that ship a
 * Client half call their own route instead — `dsh-context` fetches
 * `api/dsh-context/...` the same way.
 *
 * The path is DOCUMENT-RELATIVE on purpose (`api/...`, not `/api/...`): the
 * Web app serves plugin routes relative to its own document, and an absolute
 * path would escape it.
 */
export const PANEL_ROUTE = 'api/dsh-agent-orchestrator/panel'

/** The subset of the Cordis Client context this module uses. */
export interface RemoteContext {
  /** The Typert Gateway client face (`ctx.remote`). */
  remote?: {
    [namespace: string]: unknown
  } & {
    $host?: unknown
  }
  /** The Connection service (`ctx.connection`), when the deployment exposes one. */
  connection?: {
    rpc?: {
      call: (channel: string, endpoint: string, payload: unknown, signal?: AbortSignal) => Promise<unknown>
    }
  }
}

/** Remote namespace of this package's Host service. */
export const REMOTE_NAMESPACE = 'routerWorkerPanel'

/** The endpoint suffix of each Remote method. */
export type RemoteMethod =
  | 'snapshot' | 'selectTarget' | 'stopTask' | 'openWorker' | 'viewSource' | 'viewReport'
  | 'viewApprovalPreview' | 'deleteTask' | 'pruneUnopenable' | 'answerApproval' | 'markSessionBroken'
  | 'startReview' | 'setQuietMode' | 'flushDigest'
  | 'evolutionSnapshot' | 'triggerEvolution' | 'applyPolicyAction' | 'applyTuningAction'

/** Read-only methods stay GET; every mutation is POST. */
const READ_METHODS = new Set<RemoteMethod>([
  'snapshot', 'viewSource', 'viewReport', 'viewApprovalPreview', 'evolutionSnapshot',
])

/**
 * MINOR: log a transport failure once per method, so a wire-format mismatch is
 * distinguishable from "no tasks" (the panel polls `snapshot()` every 2 s —
 * a per-call log would flood the console).
 */
const loggedFailures = new Set<string>()
const logFailureOnce = (channel: string, method: RemoteMethod, error: unknown): void => {
  const key = `${channel}:${method}`
  if (loggedFailures.has(key)) return
  loggedFailures.add(key)
  console.warn(
    `[dsh-agent-orchestrator] client: ${REMOTE_NAMESPACE}.${method} via ${channel} failed — ` +
      'the Host surface may be unreachable or the wire format may have changed; ' +
      `returning null. ${error instanceof Error ? error.message : String(error)}`,
  )
}

/**
 * The result of a Remote call: the Gateway's `{ ok, value }` envelope, or a
 * plain value from a deployment that answers without the envelope.
 */
type RemoteOutcome = { ok: boolean; value?: unknown } | unknown

/**
 * Unwrap one Remote outcome into its value, or `null` when it failed.
 * @param outcome - what the call returned.
 * @returns the business value, or null.
 */
function unwrap(outcome: RemoteOutcome): unknown {
  if (outcome === null || outcome === undefined) return null
  if (typeof outcome === 'object' && 'ok' in (outcome as Record<string, unknown>)) {
    const record = outcome as { ok: boolean; value?: unknown }
    return record.ok ? (record.value ?? null) : null
  }
  return outcome
}

/**
 * Invoke one Remote method through the namespace service, if the deployment
 * mounted it.
 * @param ctx - the Client context.
 * @param method - the Remote method name.
 * @param args - the named wire arguments.
 * @returns the unwrapped value, or null when the namespace is absent.
 */
async function callNamespace(
  ctx: RemoteContext,
  method: RemoteMethod,
  args: Record<string, unknown>,
): Promise<unknown> {
  const remote = ctx.remote
  if (remote === undefined) return null
  const namespace = (remote as Record<string, unknown>)[REMOTE_NAMESPACE]
  if (namespace === undefined || namespace === null) return null
  const fn = (namespace as Record<string, unknown>)[method]
  if (typeof fn !== 'function') return null
  try {
    return unwrap(await (fn as (input: unknown) => Promise<RemoteOutcome>)(args))
  } catch (error) {
    logFailureOnce('namespace', method, error)
    return null
  }
}

/**
 * Invoke one Remote method through the generic `/api` Connection channel.
 * @param ctx - the Client context.
 * @param method - the Remote method name.
 * @param args - the named wire arguments.
 * @returns the unwrapped value, or null when the channel is absent.
 */
async function callChannel(
  ctx: RemoteContext,
  method: RemoteMethod,
  args: Record<string, unknown>,
): Promise<unknown> {
  const rpc = ctx.connection?.rpc
  if (rpc === undefined) return null
  try {
    const result = await rpc.call('/api', `${REMOTE_NAMESPACE}/${method}`, { args })
    if (result !== null && typeof result === 'object' && 'ok' in (result as Record<string, unknown>)) {
      const record = result as { ok: boolean; value?: unknown }
      return record.ok ? (record.value ?? null) : null
    }
    return result ?? null
  } catch (error) {
    logFailureOnce('channel', method, error)
    return null
  }
}

/**
 * Invoke one Remote method, trying the namespace service first and the
 * generic channel second.
 * @param ctx - the Client context.
 * @param method - the Remote method name.
 * @param args - the named wire arguments.
 * @returns the unwrapped value, or null.
 */
const HTTP_TIMEOUT_MS = 15_000

type HttpCallResult =
  | { kind: 'ok'; value: unknown }
  | { kind: 'client-error'; status: number }
  | { kind: 'bad-payload' }
  | { kind: 'aborted' }
  | { kind: 'transport-error' }

async function callHttp(method: RemoteMethod, args: Record<string, unknown>): Promise<HttpCallResult> {
  try {
    let response: Response
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(HTTP_TIMEOUT_MS)
      : undefined
    if (READ_METHODS.has(method)) {
      const query = new URLSearchParams({ action: method })
      for (const [key, value] of Object.entries(args)) {
        if (typeof value === 'string') query.set(key, value)
      }
      response = await fetch(`${PANEL_ROUTE}?${query.toString()}`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
        ...(signal !== undefined ? { signal } : {}),
      })
    } else {
      response = await fetch(PANEL_ROUTE, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ action: method, args }),
        ...(signal !== undefined ? { signal } : {}),
      })
    }
    if (!response.ok) {
      const isJson = (response.headers.get('content-type') ?? '').includes('application/json')
      if (response.status === 400 || response.status === 409 || (response.status === 404 && isJson)) {
        return { kind: 'client-error', status: response.status }
      }
      if (response.status >= 500) {
        logFailureOnce('http', method, new Error(`HTTP ${response.status}`))
      }
      return { kind: 'transport-error' }
    }
    try {
      return { kind: 'ok', value: await response.json() }
    } catch (error) {
      logFailureOnce('http', method, error)
      return { kind: 'bad-payload' }
    }
  } catch (error) {
    logFailureOnce('http', method, error)
    const name = (error as { name?: string } | undefined)?.name
    if (name === 'TimeoutError' || name === 'AbortError') {
      return { kind: 'aborted' }
    }
    return { kind: 'transport-error' }
  }
}

export async function callRemote(
  ctx: RemoteContext,
  method: RemoteMethod,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  // The bundle's own HTTP route first: it is the only carrier a third-party
  // bundle can rely on (see PANEL_ROUTE). Do NOT fall back to RPC transports
  // when HTTP refused with a business error, or when a mutating request aborted/
  // returned a malformed 2xx payload (the server already executed the mutation).
  const http = await callHttp(method, args)
  if (http.kind === 'ok') return http.value
  if (http.kind === 'client-error') return null
  if ((http.kind === 'aborted' || http.kind === 'bad-payload') && !READ_METHODS.has(method)) return null
  const direct = await callNamespace(ctx, method, args)
  if (direct !== null) return direct
  return callChannel(ctx, method, args)
}

/**
 * Read the current panel snapshot from the Host.
 * @param ctx - the Client context.
 * @returns the snapshot, or null when the Host cannot be reached.
 */
export async function snapshot(ctx: RemoteContext): Promise<PanelSnapshot | null> {
  const value = await callRemote(ctx, 'snapshot')
  if (value === null || typeof value !== 'object') return null
  const candidate = value as Partial<PanelSnapshot>
  if (!Array.isArray(candidate.tasks)) return null
  return {
    ...(candidate.selectedTaskId !== undefined ? { selectedTaskId: candidate.selectedTaskId } : {}),
    ...(candidate.selectedTargets !== undefined ? { selectedTargets: candidate.selectedTargets } : {}),
    ...(typeof candidate.quietMode === 'boolean' ? { quietMode: candidate.quietMode } : {}),
    ...(candidate.digestPendingByRouter !== null && candidate.digestPendingByRouter !== undefined && typeof candidate.digestPendingByRouter === 'object'
      ? { digestPendingByRouter: candidate.digestPendingByRouter }
      : {}),
    ...(candidate.triggers !== null && candidate.triggers !== undefined && typeof candidate.triggers === 'object'
      ? { triggers: candidate.triggers }
      : {}),
    ...(candidate.journal !== null && candidate.journal !== undefined && typeof candidate.journal === 'object'
      ? { journal: candidate.journal }
      : {}),
    ...(isPanelEvolutionSummary(candidate.evolutionSummary)
      ? { evolutionSummary: candidate.evolutionSummary }
      : {}),
    running: candidate.running ?? 0,
    maxWorkers: candidate.maxWorkers ?? 0,
    queued: candidate.queued ?? 0,
    needsHuman: candidate.needsHuman ?? 0,
    tasks: candidate.tasks,
  }
}

/**
 * Make the task the target of the next human message.
 * @param ctx - the Client context.
 * @param taskId - the task id.
 * @returns true when the Host accepted the call.
 */
/**
 * Arm — or CLEAR — the Fast Path target.
 *
 * @param ctx - the Remote context.
 * @param taskId - the Task to arm; `undefined` clears the current target.
 * @returns true when the Host answered.
 */
export async function selectTarget(ctx: RemoteContext, taskId: string | undefined): Promise<boolean> {
  // An empty id is the wire form of "clear": query parameters cannot carry
  // `undefined`, and the Host treats a missing taskId as a clear.
  return (await callRemote(ctx, 'selectTarget', { taskId: taskId ?? '' })) !== null
}

/**
 * Stop the task.
 * @param ctx - the Client context.
 * @param taskId - the task id.
 * @returns true when the Host accepted the call.
 */
export async function stopTask(ctx: RemoteContext, taskId: string): Promise<boolean> {
  return (await callRemote(ctx, 'stopTask', { taskId })) !== null
}

/**
 * Open the Worker session that runs the task.
 * @param ctx - the Client context.
 * @param taskId - the task id.
 * @returns true when the Host accepted the call.
 */
export async function openWorker(ctx: RemoteContext, taskId: string): Promise<boolean> {
  return (await callRemote(ctx, 'openWorker', { taskId })) !== null
}

/**
 * Read the ORIGINAL REQUEST behind a task.
 *
 * This is a READ-ONLY method on the Host (`routerWorkerPanel.viewSource`); it
 * is deliberately NOT aliased to `selectTarget` — aliasing a read to a
 * mutating action silently changed the follow-up target.
 * @param ctx - the Client context.
 * @param taskId - the task id.
 * @returns the original request text, or null when the Host cannot be reached.
 */
export async function viewSource(ctx: RemoteContext, taskId: string): Promise<string | null> {
  const value = await callRemote(ctx, 'viewSource', { taskId })
  if (value === null || typeof value !== 'object') return null
  const record = value as { ref?: unknown; text?: unknown }
  if (typeof record.text !== 'string') return null
  return record.text
}

/**
 * Read the FULL (untruncated) report summary behind a task.
 *
 * IMPORTANT #11: the truncated-summary affordance calls THIS, not
 * `viewSource` (which returns the original request and which has its own
 * unconditional button).
 * @param ctx - the Client context.
 * @param taskId - the task id.
 * @returns the full report summary, or null when the Host cannot be reached.
 */
export async function viewReport(ctx: RemoteContext, taskId: string): Promise<string | null> {
  const value = await callRemote(ctx, 'viewReport', { taskId })
  if (value === null || typeof value !== 'object') return null
  const record = value as { summary?: unknown }
  if (typeof record.summary !== 'string') return null
  return record.summary
}

/**
 * Remove one finished task from the panel.
 *
 * @param ctx - the Client context.
 * @param taskId - the task to remove.
 * @returns true when the Host removed it (false when it is still in flight).
 */
export async function deleteTask(ctx: RemoteContext, taskId: string): Promise<boolean> {
  return (await callRemote(ctx, 'deleteTask', { taskId })) !== null
}

/**
 * Remove every finished task whose Worker session the GUI cannot open.
 *
 * @param ctx - the Client context.
 * @returns how many were removed, or null when the Host could not be reached.
 */
export async function pruneUnopenable(ctx: RemoteContext): Promise<number | null> {
  const value = await callRemote(ctx, 'pruneUnopenable')
  if (value === null || typeof value !== 'object') return null
  const removed = (value as { removed?: unknown }).removed
  return typeof removed === 'number' ? removed : null
}

/**
 * Decide one pending approval from the panel.
 *
 * The shipped approval UI lives in the conversation composer, which a Worker
 * session whose transcript cannot be opened never reaches — this is the only
 * way to unblock such a Worker.
 *
 * @param ctx - the Client context.
 * @param taskId - the Task whose Worker is waiting.
 * @param decision - `allow` (once) or `deny`.
 * @returns true when the Host answered an open request; false when none was open.
 */
export async function viewApprovalPreview(
  ctx: RemoteContext,
  taskId: string,
  approvalId: string,
): Promise<ApprovalPreviewDetail | null> {
  const value = await callRemote(ctx, 'viewApprovalPreview', { taskId, approvalId })
  if (value === null || typeof value !== 'object') return null
  const record = value as Partial<ApprovalPreviewDetail>
  if (typeof record.id !== 'string' || typeof record.toolName !== 'string') return null
  return {
    id: record.id,
    toolName: record.toolName,
    ...(typeof record.summary === 'string' ? { summary: record.summary } : {}),
    ...(typeof record.preview === 'string' ? { preview: record.preview } : {}),
    ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
  }
}

export async function answerApproval(
  ctx: RemoteContext,
  taskId: string,
  decision: 'allow' | 'deny',
  approvalId?: string,
): Promise<boolean> {
  return (await callRemote(ctx, 'answerApproval', {
    taskId,
    decision,
    ...(approvalId !== undefined && approvalId.length > 0 ? { approvalId } : {}),
  })) !== null
}

/**
 * Mark a Task's Worker session as unusable (it opened to an empty page).
 *
 * The Host cannot detect this on its own: the session's data is complete, so
 * only the person who opened it can say. Afterwards the row stops offering the
 * button.
 *
 * @param ctx - the Remote context.
 * @param taskId - the Task to mark.
 * @returns true when the Host accepted the mark.
 */
export async function markSessionBroken(
  ctx: RemoteContext,
  taskId: string,
  broken = true,
): Promise<boolean> {
  const value = await callRemote(ctx, 'markSessionBroken', { taskId, broken: broken ? '1' : '0' })
  return value !== null
}

/**
 * Trigger an independent read-only final review for a `ready` Task.
 */
export async function startReview(ctx: RemoteContext, taskId: string): Promise<boolean> {
  const value = await callRemote(ctx, 'startReview', { taskId })
  if (value === null || typeof value !== 'object') return false
  return (value as { started?: unknown }).started === true
}

/** Toggle Focus / Quiet mode on the Host. */
export async function setQuietMode(ctx: RemoteContext, enabled: boolean): Promise<{ quietMode: boolean; flushedTasks: number } | null> {
  const value = await callRemote(ctx, 'setQuietMode', { enabled })
  if (value === null || typeof value !== 'object') return null
  const r = value as { quietMode?: unknown; flushedTasks?: unknown }
  return {
    quietMode: r.quietMode === true,
    flushedTasks: typeof r.flushedTasks === 'number' ? r.flushedTasks : 0,
  }
}

/** Push buffered P1 digests to active Routers immediately. */
export async function flushDigest(ctx: RemoteContext, routerSessionId?: string): Promise<boolean> {
  const value = await callRemote(
    ctx,
    'flushDigest',
    routerSessionId ? { routerSessionId } : {},
  )
  return value !== null
}

/** Read full RSI evolution snapshot (READ-ONLY). */
export async function evolutionSnapshot(ctx: RemoteContext): Promise<EvolutionSnapshot | null> {
  const value = await callRemote(ctx, 'evolutionSnapshot', {})
  if (!isEvolutionSnapshot(value)) return null
  return value
}

/** Trigger an asynchronous RSI reflection & L2 tuning pass. */
export async function triggerEvolution(
  ctx: RemoteContext,
): Promise<EvolutionTriggerResult | null> {
  const value = await callRemote(ctx, 'triggerEvolution', {})
  if (value === null || typeof value !== 'object') return null
  const r = value as Partial<EvolutionTriggerResult>
  if (typeof r.started !== 'boolean') return null
  return {
    started: r.started,
    ...(typeof r.queued === 'boolean' ? { queued: r.queued } : {}),
    ...(typeof r.runId === 'string' ? { runId: r.runId } : {}),
    ...(typeof r.reason === 'string' ? { reason: r.reason } : {}),
    ...(typeof r.tuningProposalsAdded === 'number' ? { tuningProposalsAdded: r.tuningProposalsAdded } : {}),
  }
}

/** Apply a human action on an L1 RSI policy. */
export async function applyPolicyAction(
  ctx: RemoteContext,
  policyId: string,
  policyAction: PolicyAction,
): Promise<boolean> {
  const value = await callRemote(ctx, 'applyPolicyAction', { policyId, policyAction })
  return value !== null && (value as { ok?: unknown }).ok === true
}

/** Apply a human action on an L2 tuning proposal. */
export async function applyTuningAction(
  ctx: RemoteContext,
  proposalId: string,
  tuningAction: TuningAction,
): Promise<boolean> {
  const value = await callRemote(ctx, 'applyTuningAction', { proposalId, tuningAction })
  return value !== null && (value as { ok?: unknown }).ok === true
}

const isPanelEvolutionSummary = (v: unknown): v is PanelEvolutionSummary => {
  if (v === null || typeof v !== 'object') return false
  const s = v as Partial<PanelEvolutionSummary>
  return (
    typeof s.enabled === 'boolean'
    && typeof s.collectMetrics === 'boolean'
    && typeof s.pendingPolicyProposals === 'number'
    && typeof s.pendingTuningProposals === 'number'
    && typeof s.activePolicies === 'number'
    && typeof s.canaryPolicies === 'number'
    && typeof s.running === 'boolean'
  )
}

const isEvolutionSnapshot = (v: unknown): v is EvolutionSnapshot => {
  if (v === null || typeof v !== 'object') return false
  const s = v as Partial<EvolutionSnapshot>
  return (
    typeof s.enabled === 'boolean'
    && typeof s.collectMetrics === 'boolean'
    && s.run !== null
    && typeof s.run === 'object'
    && typeof s.run.running === 'boolean'
    && typeof s.outcomeCount === 'number'
    && typeof s.recentHandbacks === 'number'
    && Array.isArray(s.typeTierStats)
    && Array.isArray(s.policies)
    && Array.isArray(s.tuningProposals)
    && s.tuningOverrides !== null
    && typeof s.tuningOverrides === 'object'
  )
}
