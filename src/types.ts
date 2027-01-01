// Single source of domain types for the router/worker plugin.
// Field names/signatures are consumed verbatim by Tasks 3-11.
// Deliberately does NOT import from config.ts (Task 1 exports PluginConfig and
// its RuntimeConfig alias); define any config-shaped types locally instead.

export type TaskState = 'pending' | 'running' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'stopped'
export type ReportKind = 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed'
export type InputKind = 'trigger' | 'fan-out' | 'resume' | 'note'

export interface SourceRef { text: string; ref: string }
export interface Attention { question: string; [k: string]: unknown }
export interface ReportActionNeeded {
  /** Whether human confirmation or action is required. */
  required: boolean
  /** Required non-empty text when `required === true` (<= 200 chars). */
  text?: string
}

export interface ReportAlign {
  /** One-sentence goal (<= 120 chars). */
  goal?: string
  /** Current conclusion / status (<= 200 chars). */
  status?: string
  /** Key approach points (at most 3 items, each <= 120 chars). */
  approach?: string[]
  /** Verification result and evidence (<= 200 chars). */
  verification?: string
  /** Whether human action / decision is needed. */
  actionNeeded?: ReportActionNeeded
}

export interface Report {
  kind: ReportKind
  summary: string
  /** One-line headline conclusion (<= 120 chars). */
  headline?: string
  /** Structured five-item concise conclusion (optional, backward compatible). */
  align?: ReportAlign
  /** Field names truncated by the tool layer due to length/count limits. */
  trimmedFields?: string[]
  attention?: Attention
  producedAt: number
}

export interface PendingApprovalSummary {
  /** Plugin-generated unique opaque approval ID. */
  id: string
  toolName: string
  /** Redacted single-line summary (<= 160 chars). */
  summary?: string
  /** Resolved approval reason text. */
  reason?: string
  /** Whether an expandable full parameter preview is available. */
  hasPreview: boolean
}

export interface ApprovalPreviewDetail {
  id: string
  toolName: string
  summary?: string
  preview?: string
  reason?: string
}
export interface Input { id: string; taskId: string; kind: InputKind; content: string; deliveredAt: number; readAt?: number }
export interface Assignment {
  id: string; taskId: string; workerSessionId?: string
  state: 'pending' | 'running' | 'ended'
  startedAt?: number; endedAt?: number
  /** Recorded actual model selection of the main Worker (used for heterogeneous review checks). */
  workerModel?: ReviewModelInfo
}

export type ReviewFindingSeverity = 'critical' | 'major' | 'minor' | 'nit'

export interface ReviewFinding {
  severity: ReviewFindingSeverity
  /** File path (<= 260 chars). */
  file?: string
  line?: number
  /** Concise description (<= 200 chars). */
  summary: string
  /** Supporting evidence (<= 400 chars). */
  evidence?: string
}

export interface ReviewModelInfo {
  provider: string
  model: string
}

export interface ReviewReport {
  runId: string
  verdict: 'passed' | 'issues'
  /** Review summary (<= 600 chars). */
  summary: string
  /** Findings list (at most 20 items). */
  findings: ReviewFinding[]
  /** Fields truncated due to length/count limits. */
  trimmedFields?: string[]
  /** Filled by Host from actual reviewer session model record (never trusted from model args). */
  model?: ReviewModelInfo
  /** Computed by Host by comparing reviewer model vs main Worker provider/model. */
  heterogeneous: boolean
  producedAt: number
}

export type TaskReviewState =
  | 'pending'
  | 'running'
  | 'passed'
  | 'issues'
  | 'failed'
  | 'cancelled'
  | 'stale'

export interface TaskReview {
  runId: string
  state: TaskReviewState
  reviewSessionId?: string
  report?: ReviewReport
  error?: string
}
export interface Task {
  id: string; threadId: string; type: string
  /**
   * Set when the Worker session that this Task points at cannot be shown.
   *
   * The projection check answers "is the session listed and healthy"; that
   * cannot catch a session whose data is complete but which the GUI renders as
   * an empty page. The person who opened it is the only reliable witness, so
   * they can mark it — and the panel then stops offering a button that leads
   * nowhere.
   */
  workerSessionBroken?: boolean
  source: SourceRef; routingNote?: string
  /**
   * The Router session that accepted this Task.
   *
   * Kept so the sidebar can show how many Tasks belong to one session: the
   * per-session badges need the reverse direction (session → tasks), which the
   * worker-session assignment alone cannot answer.
   */
  routerSessionId?: string
  state: TaskState
  assignments: Assignment[]; inputs: Input[]; latestReport?: Report
  createdAt: number; updatedAt: number; ended?: { at: number; by: string; reason: string; outcome: string }
  stoppedByHuman: boolean
  /** Independent read-only final review state and report (v1.4). */
  review?: TaskReview
  /** RSI policy IDs injected at dispatch/routing for outcome attribution (v1.7). */
  appliedPolicyIds?: string[]
  /** Applied policy attribution modes recorded at dispatch time (v1.7). */
  appliedPolicies?: Array<{ id: string; mode: 'canary' | 'active' }>
  /** Number of follow-up revivals within rework window after `ready` (v1.7). */
  reworkCount?: number
  /** Number of in-session manual stops (`interruptFromWorker`) (v1.7). */
  interruptCount?: number
  /** Number of tool approval denials during this task (v1.7). */
  approvalRejectionCount?: number
  /** Number of `worker_handback` events returned from this task (v1.7). */
  handbackCount?: number
}
export interface Disposition { sourceRef: string; kind: string; taskId?: string; reason?: string; at: number }
export interface PanelTask {
  id: string; type: string; state: TaskState; elapsedMs: number
  workerSessionId?: string; summary?: string; truncated?: boolean
  /** One-line headline conclusion from `latestReport.headline`. */
  headline?: string
  /** Structured 5-item concise conclusion from `latestReport.align`. */
  align?: ReportAlign
  /** Structured action-needed indicator from `latestReport.align.actionNeeded`. */
  actionNeeded?: ReportActionNeeded
  /** Field names truncated by the tool layer in `latestReport`. */
  trimmedFields?: string[]
  /**
   * A short human-readable name, from the first line of the original request.
   *
   * A courtesy, not an identifier: the id is the truth. Computed by the Host so
   * the sidebar session name and this card cannot disagree (see
   * `core/short-title.ts`).
   */
  title?: string
  /**
   * The structured question a Worker asked, when the latest report carries one.
   *
   * Separate from `summary` because the panel shows it as a banner: a person has
   * to READ it to answer, whereas the summary is optional context.
   */
  attentionQuestion?: string
  /** The Router session this Task belongs to (see `Task.routerSessionId`). */
  routerSessionId?: string
  /**
   * The tool name this Task's Worker is waiting for a human to approve.
   *
   * Present only while an approval request is open. A waiting approval does NOT
   * change the Task state (the Worker is still `running`), so without this field
   * the panel reported "needs you: 0" while a Worker sat blocked on a tool the
   * user had not approved yet.
   */
  pendingApprovalTool?: string
  /** Every open approval request for this Task's Worker (concurrent-safe). */
  pendingApprovals?: PendingApprovalSummary[]
  needsHuman: boolean; stoppedByHuman: boolean
  /** Independent read-only final review state and report (v1.4). */
  review?: TaskReview
  /**
   * The original request's REF only.
   *
   * The text is deliberately NOT shipped: the panel never renders it from the
   * snapshot (it fetches it on demand through `viewSource`), and including it
   * made every poll carry the full original request of every task.
   */
  source?: { ref: string }
  /**
   * Whether the Worker session's transcript still EXISTS and can be opened.
   *
   * The truth is the stored session log, not a live Agent: an idle Worker's
   * Agent is unloaded while its transcript remains readable, so keying this off
   * `agents.get()` disabled every row. `false` means the log is gone (released
   * or never stored) and opening it would show an empty conversation.
   * `undefined` means the Host did not answer — treat it as unknown, never as
   * closed.
   */
  workerSessionOpenable?: boolean
}
export interface PanelTriggerStatus {
  /** Number of configured scheduled script triggers (`triggers.scripts.length`). */
  scripts: number
  /** False when script triggers are configured but `ctx.subprocess` is missing (fail-closed). */
  subprocessAvailable: boolean
  /** True when the anonymous webhook endpoint is enabled and armed with a secret. */
  webhookActive: boolean
  /** True when webhook is enabled without a secret (fail-closed 503). */
  webhookMissingSecret?: boolean
  /** Pending offline trigger events persisted in `trigger-queue-v1`. */
  queuedOffline: number
  /** Most recent trigger routing/delivery error summary, if any. */
  lastError?: string
}

export interface PanelJournalStatus {
  enabled: boolean
  /** Configured journal directory name/path, when set. */
  dir?: string
  /** Number of entries appended to the journal during this session. */
  recordedCount: number
  /** Most recent journal write/config error message, if any. */
  lastError?: string
}

export interface PanelSnapshot {
  running: number; maxWorkers: number; queued: number; needsHuman: number
  tasks: PanelTask[]
  /**
   * The Task selected as the Fast Path target, from the Host.
   *
   * Authoritative, because the HOST is what clears it: sending a message
   * consumes the selection, and the panel used to keep highlighting a target
   * that no longer existed. `undefined` means nothing is selected.
   */
  selectedTaskId?: string
  /**
   * Every Router's Fast Path target, as `routerSessionId → taskId`.
   *
   * With several Routers live there is no single "the selected Task": each
   * conversation has its own, and the panel highlights all of them.
   */
  selectedTargets?: Record<string, string>
  /** Focus / Quiet mode active on Host (v1.5). */
  quietMode?: boolean
  /** Buffered P1 task counts keyed by routerSessionId (v1.5). */
  digestPendingByRouter?: Record<string, number>
  /** Optional Triggers observability status (v1.5). */
  triggers?: PanelTriggerStatus
  /** Optional Markdown Journal observability status (v1.4/v1.5). */
  journal?: PanelJournalStatus
  /** Lightweight RSI evolution summary for panel header badge (v1.7). */
  evolutionSummary?: PanelEvolutionSummary
}

export type PolicyTarget = 'worker' | 'reviewer' | 'router'
export type PolicyScopeKind = 'global' | 'workspace' | 'taskType' | 'workspace+taskType'
export type PolicyStatus = 'proposed' | 'canary' | 'active' | 'retired' | 'rolled_back' | 'rejected'
export type RouterNarrowReason = 'handback' | 'misroute'
export type PolicyAction = 'canary' | 'activate' | 'reject' | 'rollback' | 'retire'
export type TuningAction = 'apply' | 'dismiss' | 'revert'

export interface EvolutionTriggerResult {
  started: boolean
  queued?: boolean
  runId?: string
  reason?: string
  tuningProposalsAdded?: number
}

export interface PolicyScope {
  kind: PolicyScopeKind
  workspaceKey?: string
  taskType?: string
}

export interface PolicyAttributionStats {
  hits: number
  outcomes: number
  firstPassCount: number
  reviewIssuesCount: number
  reworkCount: number
  lastHitAt?: number
}

export interface RsiPolicy {
  id: string
  version: number
  target: PolicyTarget
  scope: PolicyScope
  /** Required when target === 'router': Router evolution is narrow-scope only. */
  routerNarrowReason?: RouterNarrowReason
  /** Actionable rule text (<= 160 chars). */
  rule: string
  /** Concise rationale (<= 200 chars). */
  rationale: string
  /** Evidence task IDs (>= 2 valid outcomes). */
  evidenceTaskIds: string[]
  status: PolicyStatus
  createdAt: number
  updatedAt: number
  activatedAt?: number
  baselinePassRate?: number
  canaryStats: PolicyAttributionStats
  activeStats: PolicyAttributionStats
  supersedesId?: string
  statusReason?: string
}

export interface HandbackEvidence {
  taskId: string
  taskType: string
  workspaceKey: string
  reason: string
  at: number
}

export interface TaskOutcome {
  taskId: string
  recordedAt: number
  /** Timestamp of the most recent `ready` delivery (used for rework window checks). */
  lastReadyAt?: number
  updatedAt: number
  workspaceKey: string
  taskType: string
  modelTier?: string
  workerModel?: ReviewModelInfo
  finalState: 'ready' | 'failed' | 'stopped' | 'blocked'
  reviewVerdict: 'passed' | 'issues' | 'failed' | 'none'
  reviewCriticalCount: number
  reviewMajorCount: number
  interruptCount: number
  approvalRejectionCount: number
  reworkCount: number
  handbackCount: number
  watchdogSilenceCount: number
  durationMs: number
  firstPassSuccess: boolean
  appliedPolicies: Array<{ id: string; mode: 'canary' | 'active' }>
  failureSummary?: string
  reviewFindingsBrief?: string[]
  handbackReasons?: string[]
}

export type TuningProposalKind =
  | 'upgrade-model-tier'
  | 'downgrade-model-tier'
  | 'enable-auto-review'
  | 'disable-auto-review'

export interface TuningProposal {
  id: string
  kind: TuningProposalKind
  taskType: string
  currentValue: string
  suggestedValue: string
  reason: string
  sampleCount: number
  currentPassRate: number
  reviewIssuesRate: number
  status: 'proposed' | 'applied' | 'dismissed' | 'reverted'
  createdAt: number
  updatedAt: number
}

export interface TuningOverrides {
  /** Runtime modelTier overrides per taskType (never edits cordis.patch.yml). */
  modelTierByType: Record<string, string>
  /** Runtime auto-review overrides per taskType (true = force on, false = force off). */
  autoReviewByType: Record<string, boolean>
}

export interface TypeTierStats {
  taskType: string
  modelTier: string
  samples: number
  firstPassCount: number
  firstPassRate: number
  reviewCount: number
  reviewIssuesCount: number
  reviewIssuesRate: number
  interruptCount: number
  reworkCount: number
  avgDurationMs: number
}

export interface PanelEvolutionSummary {
  enabled: boolean
  collectMetrics: boolean
  pendingPolicyProposals: number
  pendingTuningProposals: number
  activePolicies: number
  canaryPolicies: number
  running: boolean
}

export interface EvolutionRunStatus {
  running: boolean
  queued?: boolean
  runId?: string
  startedAt?: number
  lastRunAt?: number
  lastSummary?: string
  lastError?: string
}

export interface EvolutionSnapshot {
  enabled: boolean
  collectMetrics: boolean
  approvalMode: 'human-approve' | 'auto-canary'
  run: EvolutionRunStatus
  outcomeCount: number
  recentHandbacks: number
  typeTierStats: TypeTierStats[]
  policies: RsiPolicy[]
  tuningProposals: TuningProposal[]
  tuningOverrides: TuningOverrides
}
