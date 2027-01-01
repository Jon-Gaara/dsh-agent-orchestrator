/**
 * Panel Remote surface (`@Remote` methods callable from the Client) and the
 * pure snapshot projection the Client renders.
 *
 * `makeSnapshot` is a pure function of the store plus config: Task 11's panel
 * tests reuse it directly with no DSH services in play.
 *
 * Why the Remote methods are marked WITHOUT the `@Remote(...)` decorator:
 * this repository's test transform (vite 8 / rolldown `oxc`) compiles decorators
 * as TS *legacy* decorators — `(target, propertyKey, descriptor)` — while
 * `dsh-typert-protocol`'s `Remote` reads a TC39 decorator context
 * (`context.name`), so applying it to a method in this build throws
 * "typert-protocol: Remote decorators require a public instance method with a
 * string name". `markRemoteMethod` below writes exactly the record
 * `Remote(...)` writes — the same prototype descriptor key, the same marker
 * shape (`{ method, invocation: { kind: 'direct' } }`, version 1) — which is
 * what `remoteMethods()` and the Typert Gateway's SRC discovery read. The
 * production bundle (tsdown, TC39 decorators) would get the identical marker
 * from the decorator itself; this is the one place the two build paths must
 * agree, and they agree on the written artifact, not on syntax.
 *
 * `vitest.config.ts` sets `oxc.decorator.legacy: true` for the same reason this
 * file exists: it only lets the transform PARSE the legacy decorator syntax
 * found in the dependency graph — it does not make those decorators TC39, and
 * it is not what makes these methods work. Recorded as an approved deviation
 * (Task 8 review, fix round 1).
 */
import { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { TaskStore } from '../core/store.ts'
import { shortTitle, SHORT_TITLE_MAX } from '../core/short-title.ts'
import { isTaskNeedingHuman } from '../core/report-align.ts'
import { debugLog } from '../core/debug.ts'
import type { PluginConfig } from '../config.ts'
import type { ApprovalPreviewDetail } from './approval-bridge.ts'
import type {
  EvolutionSnapshot,
  EvolutionTriggerResult,
  PanelEvolutionSummary,
  PanelJournalStatus,
  PanelSnapshot,
  PanelTask,
  PanelTriggerStatus,
  PendingApprovalSummary,
  PolicyAction,
  Task,
  TuningAction,
} from '../types.ts'

/** Prototype descriptor key typert-protocol's `Remote` decorator writes. */
const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'

/**
 * Attach one `direct` Remote marker to `prototype[method]`, byte-identical to
 * what `Remote('name')` writes (same frozen marker record and descriptor).
 */
function markRemoteMethod(prototype: object, method: string): void {
  const current = (prototype as Record<string, unknown>)[REMOTE_METHOD_DESCRIPTOR] as
    | { version: 1; methods: readonly unknown[] }
    | undefined
  const marker = Object.freeze({ method, invocation: Object.freeze({ kind: 'direct' as const }) })
  Object.defineProperty(prototype, REMOTE_METHOD_DESCRIPTOR, {
    configurable: true,
    value: Object.freeze({
      version: 1 as const,
      methods: Object.freeze([...(current?.methods ?? []), marker]),
    }),
  })
}

/** Panel summary budget. Longer summaries are truncated and flagged. */
const SUMMARY_LIMIT = 600

/**
 * Shared predicate determining whether a Task's Worker session is openable in the UI.
 */
export const isWorkerSessionOpenable = (
  task: Task,
  storedSessions: ReadonlySet<string> | undefined,
  sessionOpenable?: (sessionId: string) => boolean,
): boolean => {
  const sessionId = task.assignments[0]?.workerSessionId
  if (storedSessions === undefined || sessionId === undefined) return true
  return (
    storedSessions.has(sessionId)
    && (sessionOpenable?.(sessionId) ?? true)
    && task.workerSessionBroken !== true
  )
}

const panelTask = (
  task: Task,
  now: number,
  storedSessions?: ReadonlySet<string>,
  /**
   * Extra verdict on whether a Worker session is worth OPENING.
   *
   * `storedSessions` only says the session is listed. A session can be listed,
   * be in the workspace, and still come up blank — `openable` has to mean the
   * GUI can show something, or the panel offers a button that leads nowhere.
   * Supplied by the entry; omitted means "trust the stored list".
   */
  pendingApprovals?: ReadonlyMap<string, string>,
  sessionOpenable?: (sessionId: string) => boolean,
  pendingApprovalDetails?: ReadonlyMap<string, readonly PendingApprovalSummary[]>,
): PanelTask => {
  const raw = task.latestReport?.summary
  const truncated = raw !== undefined && raw.length > SUMMARY_LIMIT
  const details = pendingApprovalDetails?.get(task.id)
  const approvalsList = details !== undefined && details.length > 0 ? [...details] : undefined
  const legacyApprovalTool = approvalsList !== undefined ? approvalsList[0].toolName : pendingApprovals?.get(task.id)
  const headline = task.latestReport?.headline
  const align = task.latestReport?.align
  const actionNeeded = align?.actionNeeded
  const trimmedFields = task.latestReport?.trimmedFields
  return {
    id: task.id,
    type: task.type,
    state: task.state,
    ...(task.routerSessionId === undefined ? {} : { routerSessionId: task.routerSessionId }),
    // Measured to the END, not to "now": a finished Task's elapsed time used
    // to grow forever, and the panel sorts by it, so week-old tasks were pinned
    // to the top of the list.
    elapsedMs: Math.max(0, (task.ended?.at ?? now) - task.createdAt),
    ...(task.assignments[0]?.workerSessionId !== undefined
      ? {
          workerSessionId: task.assignments[0].workerSessionId,
          // Only reported when the Host could read the session index; otherwise
          // the flag stays absent so the panel does not disable a row on a guess.
          ...(storedSessions === undefined
            ? {}
            : {
                // Both checks must pass: the session is listed AND is worth
                // opening. A listed-but-blank session still gets no button.
                workerSessionOpenable: isWorkerSessionOpenable(task, storedSessions, sessionOpenable),
              }),
        }
      : {}),
    ...(raw !== undefined ? { summary: truncated ? raw.slice(0, SUMMARY_LIMIT) : raw } : {}),
    ...(headline !== undefined && headline.length > 0 ? { headline } : {}),
    ...(align !== undefined ? { align } : {}),
    ...(actionNeeded !== undefined ? { actionNeeded } : {}),
    ...(trimmedFields !== undefined && trimmedFields.length > 0 ? { trimmedFields } : {}),
    // The short name, from the request itself. Same helper the sidebar uses,
    // so one Task cannot read as two different things.
    title: shortTitle(task.source.text, SHORT_TITLE_MAX, task.id),
    // The question, only when it really is a non-empty string: the panel renders
    // it as a banner, and an empty one would be a banner about nothing.
    ...(typeof task.latestReport?.attention?.question === 'string'
      && task.latestReport.attention.question.trim().length > 0
      ? { attentionQuestion: task.latestReport.attention.question }
      : {}),
    ...(truncated ? { truncated: true } : {}),
    // The REF only. The panel never renders the request text from the snapshot
    // (it fetches it on demand with `viewSource`), and shipping it meant every
    // poll carried the full original request of every task.
    ...(task.source !== undefined ? { source: { ref: task.source.ref } } : {}),
    // An open approval request means a human must act before the Worker can
    // continue, even though the Task itself is still `running`.
    ...(legacyApprovalTool === undefined ? {} : { pendingApprovalTool: legacyApprovalTool }),
    ...(approvalsList === undefined ? {} : { pendingApprovals: approvalsList }),
    needsHuman: isTaskNeedingHuman(task, approvalsList ?? (legacyApprovalTool !== undefined)),
    stoppedByHuman: task.stoppedByHuman,
    ...(task.review === undefined ? {} : { review: task.review }),
  }
}

/** Pure panel projection: no DSH service is read, so it is directly testable. */
export function makeSnapshot(
  store: TaskStore,
  cfg: PluginConfig,
  liveCounts?: () => { running: number; queued: number },
  /**
   * Ids of sessions the GUI can actually OPEN.
   *
   * Not merely "stored": a Session reaches the GUI through a Workspace, so a
   * session whose cwd is outside every registered workspace cannot be shown at
   * all (the mis-placed task directories under the profile produced exactly
   * that). `agents.get()` is a different question again — an idle Worker's
   * Agent is unloaded while its log stays readable.
   * Omitted when the index is unavailable, which the panel treats as unknown.
   */
  storedSessions?: ReadonlySet<string>,
  /** Task id → tool name for approvals currently waiting on a human. */
  pendingApprovals?: () => ReadonlyMap<string, string>,
  /** Extra verdict on whether a Worker session is worth opening (see panelTask). */
  sessionOpenable?: (sessionId: string) => boolean,
  /** The Task currently selected as the Fast Path target (Host state). */
  selectedTaskId?: string,
  /** Every Router's Fast Path target, for the panel's multi-highlight. */
  selectedTargets?: Record<string, string>,
  /** Task id → lightweight approval summaries for all open approvals. */
  pendingApprovalDetails?: () => ReadonlyMap<string, readonly PendingApprovalSummary[]>,
  /** Focus / Quiet mode status and buffered P1 digest counts per Router (v1.5). */
  quietState?: {
    quietMode: boolean
    digestPendingByRouter?: Record<string, number>
  },
  /** Optional Triggers & Journal observability strips (v1.5). */
  observabilityState?: {
    triggers?: PanelTriggerStatus
    journal?: PanelJournalStatus
    evolutionSummary?: PanelEvolutionSummary
  },
): PanelSnapshot {
  const now = Date.now()
  const approvals = pendingApprovals?.()
  const approvalDetails = pendingApprovalDetails?.()
  const projected = store.listTasks().map(t =>
    panelTask(t, now, storedSessions, approvals, sessionOpenable, approvalDetails),
  )
  const counts = liveCounts?.() ?? { running: 0, queued: 0 }
  const pendingByRouter = quietState?.digestPendingByRouter
  return {
    // The HOST owns this: sending a message consumes the selection, so a
    // panel-side copy went on highlighting a target that no longer existed.
    ...(selectedTaskId === undefined ? {} : { selectedTaskId }),
    ...(selectedTargets === undefined ? {} : { selectedTargets }),
    ...(quietState !== undefined ? { quietMode: quietState.quietMode } : {}),
    ...(pendingByRouter !== undefined && Object.keys(pendingByRouter).length > 0
      ? { digestPendingByRouter: pendingByRouter }
      : {}),
    ...(observabilityState?.triggers !== undefined ? { triggers: observabilityState.triggers } : {}),
    ...(observabilityState?.journal !== undefined ? { journal: observabilityState.journal } : {}),
    ...(observabilityState?.evolutionSummary !== undefined
      ? { evolutionSummary: observabilityState.evolutionSummary }
      : {}),
    // IMPORTANT #8: the live slot counters come from the entry's
    // WorkerSlots/WorkerManager (`runningCount` counts NORMAL slots only —
    // the documented meaning the panel shows as `running / maxWorkers`).
    running: counts.running,
    maxWorkers: cfg.maxWorkers,
    queued: counts.queued,
    needsHuman: projected.filter(t => t.needsHuman).length,
    tasks: projected,
  }
}

export interface RemoteDeps {
  store: TaskStore
  cfg: PluginConfig
  /**
   * IMPORTANT #8: live slot occupancy, supplied by the plugin entry (the
   * WorkerSlots/WorkerManager the Snapshots are projected from). A pure
   * projection cannot see the live counters, so the panel's `running` /
   * `queued` were hardcoded to 0.
   */
  liveCounts?: () => { running: number; queued: number }
  /**
   * Whether a stored Worker session is actually worth opening.
   *
   * storedSessions answers "is it listed"; this answers "will the GUI show
   * anything", which is the question the button actually needs.
   */
  sessionOpenable?: (sessionId: string) => boolean
  /** The Task currently selected as the Fast Path target. */
  selectedTaskId?: () => string | undefined
  /** Every Router target, for the panel multi-highlight. */
  selectedTargets?: () => Record<string, string>
  /** `undefined` CLEARS the target: arming by mistake must be undoable. */
  onSelectTarget?: (taskId: string | undefined) => void
  /** Stop a task from the panel (spec §13 叫停优先). */
  onStopTask?: (taskId: string) => void
  /** Open the worker session's transcript for a task. */
  onOpenWorker?: (taskId: string) => void
  /**
   * Task id → tool name for approvals currently waiting on a human.
   *
   * Supplied by the entry, which listens to `approval/request`: a Worker blocked
   * on an unapproved tool is `running`, so the Task state alone cannot show it.
   */
  pendingApprovals?: () => ReadonlyMap<string, string>
  /** Task id → lightweight approval summaries for all open approvals. */
  pendingApprovalDetails?: () => ReadonlyMap<string, readonly PendingApprovalSummary[]>
  /** On-demand read of the full redacted parameter preview for one approval. */
  viewApprovalPreview?: (taskId: string, approvalId: string) => ApprovalPreviewDetail | null
  /**
   * Decide one pending approval.
   *
   * Returns false when no request is open for that Task (already decided,
   * ambiguous without `approvalId`, or never one), so the panel can say
   * "no longer waiting" instead of pretending the click did something.
   */
  answerApproval?: (taskId: string, decision: 'allow' | 'deny', approvalId?: string) => boolean
  /**
   * Read the ids of sessions whose transcript is stored.
   *
   * Supplied by the plugin entry through `sessionPersistence.list()`. The
   * snapshot is asynchronous, so the carrier awaits this once per pull.
   */
  listStoredSessions?: () => Promise<ReadonlySet<string> | undefined>
  /** Start an independent read-only final review for a `ready` Task (POST write action). */
  onStartReview?: (taskId: string) => Promise<{
    started: boolean
    runId?: string
    state?: string
    reason?: string
    status?: number
  }> | {
    started: boolean
    runId?: string
    state?: string
    reason?: string
    status?: number
  }
  /** Read current Focus/Quiet mode state and pending digest counts. */
  quietState?: () => { quietMode: boolean; digestPendingByRouter?: Record<string, number> }
  /** Toggle Focus/Quiet mode on Host. */
  onSetQuietMode?: (enabled: boolean) => Promise<{ quietMode: boolean; flushedTasks: number }> | { quietMode: boolean; flushedTasks: number }
  /** Immediately push buffered digests to active Routers. */
  onFlushDigest?: (routerSessionId?: string) => Promise<{ flushedRouters: number; flushedTasks: number; failedRouters: number }> | { flushedRouters: number; flushedTasks: number; failedRouters: number }
  /** Optional Triggers, Journal & RSI evolution observability state reader. */
  observabilityState?: () => {
    triggers?: PanelTriggerStatus
    journal?: PanelJournalStatus
    evolutionSummary?: PanelEvolutionSummary
  }
  /** Read full RSI evolution snapshot (GET read action). */
  evolutionSnapshot?: () => EvolutionSnapshot
  /** Manually trigger one RSI reflection & L2 tuning pass (POST write action). */
  onTriggerEvolution?: () => Promise<EvolutionTriggerResult>
  /** Apply human decision on an L1 RSI policy (POST write action). */
  onPolicyAction?: (
    policyId: string,
    action: PolicyAction,
  ) => { ok: boolean; reason?: string }
  /** Apply human decision on an L2 tuning proposal (POST write action). */
  onTuningAction?: (
    proposalId: string,
    action: TuningAction,
  ) => { ok: boolean; reason?: string }
}

/**
 * The panel's Remote service.
 *
 * It extends `TypertRemoteService` — NOT a plain Cordis `Service` — because
 * the Typert Gateway's source-mode discovery only finds services that expose
 * a `typertRemote` binding. A plain Service registers fine, but the Gateway
 * refuses the endpoint, so EVERY Client call returns null and the panel
 * silently shows an empty task list forever. `TypertRemoteService`'s
 * constructor takes `(ctx, serviceKey, options?)` and binds
 * `{ service, serviceKey, namespace }`; the wire namespace defaults to the
 * service key, so it is given explicitly here.
 *
 * The namespace MUST equal the string the Client uses:
 * `ctx.remote.routerWorkerPanel` (src/client/api.ts, `REMOTE_NAMESPACE`).
 */
export class RouterWorkerPanel extends TypertRemoteService {
  private readonly deps: RemoteDeps

  constructor(ctx: Context, deps: RemoteDeps) {
    super(ctx, 'routerWorkerPanel', { namespace: 'routerWorkerPanel' })
    this.deps = deps
  }

  async snapshot(): Promise<PanelSnapshot> {
    const storedSessions = await this.deps.listStoredSessions?.().catch(() => undefined)
    const snapshot = makeSnapshot(
      this.deps.store, this.deps.cfg, this.deps.liveCounts, storedSessions,
      this.deps.pendingApprovals, this.deps.sessionOpenable,
      this.deps.selectedTaskId?.(),
      this.deps.selectedTargets?.(),
      this.deps.pendingApprovalDetails,
      this.deps.quietState?.(),
      this.deps.observabilityState?.(),
    )
    // Served-snapshot diagnostics: this line distinguishes "the Client never
    // called" (a Client-half loading problem) from "the Client called and got
    // an empty projection" (a Host store/restore problem) — the two look
    // identical in the UI as an empty task list.
    debugLog('remote: snapshot served', {
      tasks: snapshot.tasks.length,
      maxWorkers: snapshot.maxWorkers,
      running: snapshot.running,
      queued: snapshot.queued,
    })
    return snapshot
  }

  async selectTarget(taskId: string): Promise<{ selected: string }> {
    this.deps.onSelectTarget?.(taskId)
    return { selected: taskId }
  }

  async stopTask(taskId: string): Promise<{ stopped: string }> {
    if (taskId.length === 0 || this.deps.store.getTask(taskId) === undefined || this.deps.onStopTask === undefined) {
      return { stopped: '' }
    }
    this.deps.onStopTask(taskId)
    return { stopped: taskId }
  }

  async openWorker(taskId: string): Promise<{ opened: string }> {
    if (taskId.length === 0 || this.deps.store.getTask(taskId) === undefined || this.deps.onOpenWorker === undefined) {
      return { opened: '' }
    }
    this.deps.onOpenWorker(taskId)
    return { opened: taskId }
  }

  /**
   * The original request behind a task — a READ-ONLY method.
   *
   * It exists so the panel's "view original request" action is a genuine
   * read, never an alias of a mutating action (the review's IMPORTANT #2).
   */
  async viewSource(taskId: string): Promise<{ taskId: string; ref: string; text: string } | null> {
    const task = this.deps.store.getTask(taskId)
    if (task === undefined) return null
    return { taskId, ref: task.source.ref, text: task.source.text }
  }

  /**
   * Decide one pending approval on behalf of the user.
   *
   * @param taskId - the Task whose Worker is waiting.
   * @param decision - `allow` (once) or `deny`.
   * @param approvalId - optional specific approval id for concurrent approvals.
   * @returns whether a request was open and has now been answered.
   */
  async answerApproval(taskId: string, decision: string, approvalId?: string): Promise<{ answered: boolean }> {
    if (taskId.length === 0 || (decision !== 'allow' && decision !== 'deny')) {
      return { answered: false }
    }
    return { answered: this.deps.answerApproval?.(taskId, decision, approvalId) === true }
  }

  /**
   * Read the full redacted parameter preview for one pending approval (READ-ONLY).
   */
  async viewApprovalPreview(taskId: string, approvalId: string): Promise<ApprovalPreviewDetail | null> {
    return this.deps.viewApprovalPreview?.(taskId, approvalId) ?? null
  }

  /**
   * Record that this Task's Worker session shows an empty page.
   *
   * The projection cache cannot detect it — the session's data is complete — so
   * the person who opened it is the one who reports it. Afterwards the panel
   * stops offering the button.
   *
   * @param taskId - the Task whose session is unusable.
   * @returns whether the store took the mark.
   */
  async markSessionBroken(taskId: string, broken: boolean | string = true): Promise<{ marked: boolean }> {
    try {
      const flag = broken !== false && broken !== '0' && broken !== 'false' && broken !== ''
      this.deps.store.markWorkerSessionBroken(taskId, flag)
      return { marked: true }
    } catch {
      return { marked: false }
    }
  }

  async deleteTask(taskId: string): Promise<{ deleted: boolean }> {
    try {
      this.deps.store.removeTask(taskId)
      return { deleted: true }
    } catch {
      // Refused (still in flight) is a normal outcome, not a transport error.
      return { deleted: false }
    }
  }

  /**
   * Remove every finished Task whose Worker session cannot be opened.
   *
   * @returns how many were removed, and how many were skipped as in-flight.
   */
  async pruneUnopenable(): Promise<{ removed: number; skipped: string[] }> {
    const storedSessions = await this.deps.listStoredSessions?.().catch(() => undefined)
    if (storedSessions === undefined || storedSessions.size === 0) {
      return { removed: 0, skipped: [] }
    }
    const removed: string[] = []
    const skipped: string[] = []
    for (const task of this.deps.store.listTasks()) {
      if (isWorkerSessionOpenable(task, storedSessions, this.deps.sessionOpenable)) continue
      try {
        this.deps.store.removeTask(task.id)
        removed.push(task.id)
      } catch {
        skipped.push(task.id)
      }
    }
    return { removed: removed.length, skipped }
  }

  async viewReport(taskId: string): Promise<{ taskId: string; summary: string } | null> {
    const task = this.deps.store.getTask(taskId)
    const summary = task?.latestReport?.summary
    if (summary === undefined) return null
    return { taskId, summary }
  }

  async startReview(taskId: string): Promise<{ started: boolean; runId?: string; state?: string; reason?: string }> {
    if (this.deps.onStartReview === undefined) {
      return { started: false, reason: 'review is not available' }
    }
    const result = await this.deps.onStartReview(taskId)
    return {
      started: result.started,
      ...(result.runId !== undefined ? { runId: result.runId } : {}),
      ...(result.state !== undefined ? { state: result.state } : {}),
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
    }
  }

  async setQuietMode(enabled: boolean | string): Promise<{ quietMode: boolean; flushedTasks: number }> {
    const validTrue = enabled === true || enabled === '1' || enabled === 'true'
    const validFalse = enabled === false || enabled === '0' || enabled === 'false'
    if (!validTrue && !validFalse) {
      return { quietMode: this.deps.quietState?.()?.quietMode ?? false, flushedTasks: 0 }
    }
    if (this.deps.onSetQuietMode === undefined) {
      return { quietMode: false, flushedTasks: 0 }
    }
    try {
      return await this.deps.onSetQuietMode(validTrue)
    } catch (error) {
      debugLog('remote: setQuietMode failed', { message: String(error) })
      return { quietMode: this.deps.quietState?.()?.quietMode ?? false, flushedTasks: 0 }
    }
  }

  async flushDigest(routerSessionId?: string): Promise<{ flushedRouters: number; flushedTasks: number; failedRouters: number }> {
    if (this.deps.onFlushDigest === undefined) {
      return { flushedRouters: 0, flushedTasks: 0, failedRouters: 0 }
    }
    const clean = typeof routerSessionId === 'string' && routerSessionId.trim().length > 0
      ? routerSessionId.trim()
      : undefined
    try {
      return await this.deps.onFlushDigest(clean)
    } catch (error) {
      debugLog('remote: flushDigest failed', { message: String(error) })
      return { flushedRouters: 0, flushedTasks: 0, failedRouters: 1 }
    }
  }

  async evolutionSnapshot(): Promise<EvolutionSnapshot | null> {
    return this.deps.evolutionSnapshot?.() ?? null
  }

  async triggerEvolution(): Promise<EvolutionTriggerResult> {
    if (this.deps.onTriggerEvolution === undefined) {
      return { started: false, reason: 'evolution unavailable' }
    }
    return this.deps.onTriggerEvolution()
  }

  async applyPolicyAction(
    policyId: string,
    action: PolicyAction,
  ): Promise<{ ok: boolean; reason?: string }> {
    if (this.deps.onPolicyAction === undefined) return { ok: false, reason: 'evolution unavailable' }
    return this.deps.onPolicyAction(policyId, action)
  }

  async applyTuningAction(
    proposalId: string,
    action: TuningAction,
  ): Promise<{ ok: boolean; reason?: string }> {
    if (this.deps.onTuningAction === undefined) return { ok: false, reason: 'evolution unavailable' }
    return this.deps.onTuningAction(proposalId, action)
  }
}

// Marker attachment in declaration order (the order the Gateway's
// `remoteMethods()` reports, and the order a decorator would have written).
markRemoteMethod(RouterWorkerPanel.prototype, 'snapshot')
markRemoteMethod(RouterWorkerPanel.prototype, 'selectTarget')
markRemoteMethod(RouterWorkerPanel.prototype, 'stopTask')
markRemoteMethod(RouterWorkerPanel.prototype, 'openWorker')
markRemoteMethod(RouterWorkerPanel.prototype, 'viewSource')
markRemoteMethod(RouterWorkerPanel.prototype, 'viewReport')
markRemoteMethod(RouterWorkerPanel.prototype, 'viewApprovalPreview')
markRemoteMethod(RouterWorkerPanel.prototype, 'answerApproval')
markRemoteMethod(RouterWorkerPanel.prototype, 'markSessionBroken')
markRemoteMethod(RouterWorkerPanel.prototype, 'deleteTask')
markRemoteMethod(RouterWorkerPanel.prototype, 'pruneUnopenable')
markRemoteMethod(RouterWorkerPanel.prototype, 'startReview')
markRemoteMethod(RouterWorkerPanel.prototype, 'setQuietMode')
markRemoteMethod(RouterWorkerPanel.prototype, 'flushDigest')
markRemoteMethod(RouterWorkerPanel.prototype, 'evolutionSnapshot')
markRemoteMethod(RouterWorkerPanel.prototype, 'triggerEvolution')
markRemoteMethod(RouterWorkerPanel.prototype, 'applyPolicyAction')
markRemoteMethod(RouterWorkerPanel.prototype, 'applyTuningAction')

/**
 * Register the panel Remote service; returns the disposer that lifts it.
 *
 * `running`/`queued` are 0 in `makeSnapshot` because a pure projection cannot
 * see live slots — the panel's counts come from the Client side, and the
 * plugin entry owns the live WorkerManager that owns them.
 */
export function registerRemote(ctx: Context, deps: RemoteDeps): () => void {
  const service = new RouterWorkerPanel(ctx, deps)
  return () => {
    // Cordis unregisters the service with the owning fiber; the handle is kept
    // only to make the dependency explicit to readers.
    void service
  }
}
