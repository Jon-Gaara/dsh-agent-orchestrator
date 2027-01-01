/**
 * The Super Agent panel: the one surface that needs a human.
 *
 * Scope (spec §6.6, "take as little human attention as possible"): the header
 * counters, the task list with the needs-human tasks first, and the four row
 * actions. NOT in scope: a live log stream, a settings wizard, charts.
 *
 * The component is written with `React.createElement` instead of JSX on
 * purpose: the built `lib/client.js` must obtain React from the browser
 * module table (the loader's `require`), and a JSX runtime import would be a
 * second, differently-shaped dependency. `src/client/react.ts` holds the
 * instance the panel renders with.
 */
import type { ReactElement } from 'react'
import { react } from './react.ts'
import { en, zh, type PanelKey } from './locale.ts'
import type { ApprovalPreviewDetail, EvolutionSnapshot, PanelSnapshot, PanelTask, PendingApprovalSummary, PolicyAction, TaskReviewState, TuningAction } from '../types.ts'
import { notificationStatus, type NotificationStatus } from './notify.ts'
import { IconBell, IconCheck, IconCopy, IconDoc, IconExternal, IconLayers, IconMoon, IconReview, IconSend, IconStop, IconTarget, IconTrash, IconWarn, IconX } from './icons.ts'
import { renderSlotBar } from './slot-bar.ts'
import { EvolutionView, type EvolutionNotice } from './evolution-view.tsx'

/**
 * Install the React instance the panel renders with.
 *
 * Re-exported from THIS module so the Client half (`index.tsx`), the tests
 * and any other consumer have ONE entry point for it — the built
 * `lib/client.js` imports `setReact` from `./panel.tsx`, so it must be
 * exported here (a missing export is a hard build error, not a runtime one).
 */
export { setReact } from './react.ts'

/** One task row's shape as the panel consumes it (a superset of PanelTask). */
export type PanelTaskLike = PanelTask & {
  /** Set when the latest report asked a question. */
  attention?: { question: string } | undefined
  /** The person marked this Worker session as unusable (it opened blank). */
  workerSessionBroken?: boolean | undefined
}

/** The four actions a row offers. Every one of them is optional-safe. */
export interface PanelActions {
  /**
   * Open the Worker session that runs the task.
   *
   * The second argument is the Session id the row already knows: opening a
   * transcript is CLIENT navigation (`uiWorkspace.openSession`), so the panel
   * must be able to do it without a Host round-trip — the Host half has no
   * navigation to perform and its callback was never wired, which is why the
   * button did nothing at all.
   */
  openWorker: (taskId: string, workerSessionId?: string) => void | Promise<void>
  /** Make the task the target of the next human message. */
  /** `undefined` CLEARS the target: arming by mistake must be undoable. */
  selectTarget: (taskId: string | undefined) => void | Promise<void>
  /** Stop the task. */
  stopTask: (taskId: string) => void | Promise<void>
  /** Remove a finished task from the panel (history cleanup). */
  deleteTask: (taskId: string) => void | Promise<void>
  /** Remove every finished task whose Worker session cannot be opened. */
  pruneUnopenable: () => void | Promise<void>
  /** Hide the open button for a Worker session that renders as an empty page. */
  markSessionBroken: (taskId: string, broken?: boolean) => void | Promise<void>
  /** Decide a pending tool approval for one task (optionally scoped by approvalId). */
  answerApproval: (taskId: string, decision: 'allow' | 'deny', approvalId?: string) => void | Promise<void>
  /** Toggle/load full redacted parameter preview for one open approval. */
  viewApprovalPreview?: (taskId: string, approvalId: string) => void | Promise<void>
  /** Show the original request behind the task. */
  viewSource: (taskId: string) => void | Promise<void>
  /**
   * Show the FULL (untruncated) report summary (IMPORTANT #11). The
   * truncated-summary button calls THIS — never `viewSource`, which returns
   * the original request.
   */
  viewReport: (taskId: string) => void | Promise<void>
  /** Start an independent read-only final review for a `ready` task. */
  startReview?: (taskId: string) => void | Promise<void>
}

/**
 * Whether a task needs a human decision.
 *
 * A task needs a human when it is `waiting`, `blocked`, `failed`, or its
 * latest report carries an `attention` question (spec §13). The Host
 * projection already computes `needsHuman`; when that flag is present it wins,
 * so the panel and the Host can never disagree about a task that is already
 * known to need attention.
 *
 * @param task - the task row (a `PanelTask`, possibly a raw Task shape).
 * @returns true when the task needs a human.
 */
/** The panel's filter tabs. */
export type TaskFilter = 'all' | 'needs' | 'active' | 'done'

/**
 * Does a Task belong to this tab?
 *
 * The three tabs are MUTUALLY EXCLUSIVE and decided by one question: can this
 * Task make progress without a person?
 *
 * - `needs` — no: it is waiting on a decision, an approval, or it stopped working.
 *   A `stopped` Task is excluded explicitly even though `needsHuman` already says
 *   false for it: stopping is the person's act, so it is not "waiting on" them.
 * - `active` — yes, and time will advance it (`running` / `pending`).
 * - `done` — yes, and nothing will advance it (`ready`, `stopped`).
 *
 * Anything that matched two tabs would break the counts in the strip.
 *
 * @param task - the projected Task.
 * @param filter - the tab.
 * @returns whether the Task is listed under that tab.
 */
export function matchesFilter(task: PanelTaskLike, filter: TaskFilter): boolean {
  if (filter === 'all') return true
  // ORDER MATTERS: "needs" is computed first and "active" is defined as
  // in-flight AND NOT needing. Deciding "active" first let a `running` Task with
  // a pending approval appear in both tabs at once, which made the per-tab counts
  // sum to more than the total.
  const needs = deriveNeedsHuman(task) && task.state !== 'stopped'
  if (filter === 'needs') return needs
  const inFlight = !needs && (task.state === 'running' || task.state === 'pending')
  if (filter === 'active') return inFlight
  return !needs && !inFlight
}
export function deriveNeedsHuman(task: PanelTaskLike): boolean {
  if (task.state === 'stopped') return false
  // A pending tool approval is the same situation as a `waiting` report: the
  // Worker is alive but cannot continue without a person. It used to be missing
  // here, so such a Task sat under "active" while the panel showed its banner —
  // the tab said "in progress" about work that was stopped on a question.
  if (task.pendingApprovalTool !== undefined) return true
  if ((task.pendingApprovals?.length ?? 0) > 0) return true
  if (task.actionNeeded?.required === true || task.align?.actionNeeded?.required === true) return true
  if (typeof task.needsHuman === 'boolean') return task.needsHuman
  const attention = task.attention
  return (
    task.state === 'waiting' ||
    task.state === 'blocked' ||
    task.state === 'failed' ||
    (attention !== undefined && attention !== null)
  )
}

/**
 * Format a duration in the compact form the panel shows.
 * @param ms - elapsed milliseconds.
 * @returns e.g. `45s`, `1m`, `2h`, `3d`.
 */
/**
 * Whether two pieces of text say the same thing, whitespace aside.
 *
 * Used to stop the `waiting` banner and the summary repeating one sentence.
 *
 * @param a - first text.
 * @param b - second text; undefined never matches.
 * @returns true when both are non-empty and equal after trimming.
 */
export const sameText = (a: string | undefined, b: string | undefined): boolean => {
  const left = (a ?? '').trim()
  const right = (b ?? '').trim()
  return left.length > 0 && left === right
}
export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

/**
 * Order the task rows: needs-human first, then by elapsed time descending
 * (the longest-running task is the one most worth seeing), then by id so the
 * order is stable.
 *
 * @param tasks - the snapshot's tasks.
 * @returns a new, ordered array.
 */
export function orderTasks(tasks: readonly PanelTaskLike[]): PanelTaskLike[] {
  return [...tasks].sort((a, b) => {
    const aNeeds = deriveNeedsHuman(a) ? 0 : 1
    const bNeeds = deriveNeedsHuman(b) ? 0 : 1
    if (aNeeds !== bNeeds) return aNeeds - bNeeds
    if (b.elapsedMs !== a.elapsedMs) return b.elapsedMs - a.elapsedMs
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
}

/** The dictionary used when the caller supplies no translate function. */
const fallback: Record<PanelKey, string> = { ...zh, ...en } as unknown as Record<PanelKey, string>

const REVIEW_STATE_KEY: Record<TaskReviewState, PanelKey> = {
  pending: 'task.reviewStatePending',
  running: 'task.reviewStateRunning',
  passed: 'task.reviewStatePassed',
  issues: 'task.reviewStateIssues',
  failed: 'task.reviewStateFailed',
  cancelled: 'task.reviewStateCancelled',
  stale: 'task.reviewStateStale',
}

/** The panel's props. */
export interface PanelProps {
  /** The Host's panel snapshot. */
  snapshot: PanelSnapshot
  /** The four row actions. */
  actions: PanelActions
  /**
   * Desktop-notification state, owned by the container (this component has no
   * hooks). `unsupported` hides the switch entirely.
   */
  notify?: NotificationStatus
  /**
   * Called when the person clicks the task id, so the container can put it on the
   * clipboard and show that it worked. Optional: the panel is a pure component and
   * must stay renderable without a container.
   */
  onCopyId?: (taskId: string) => void
  /**
   * Task ids whose approval the person has already answered.
   *
   * The panel polls every couple of seconds, so a decided banner survives one or
   * two snapshots after the click. Disabling the buttons for those ids is the only
   * thing that stops a second press on a decision already made — the Host cannot
   * report it faster than it polls.
   */
  /** The task id just copied, so its button can say so. */
  copiedTaskId?: string
  decidingIds?: ReadonlySet<string>
  /** Which tab is active. View state: the container owns it, the Host never sees it. */
  /** Task ids whose source drawer is open. */
  openSources?: ReadonlySet<string>
  /** Task ids whose full-report drawer is open. */
  openReports?: ReadonlySet<string>
  /** Approval preview keys (`${taskId}:${approvalId}`) currently expanded. */
  openApprovalPreviews?: ReadonlySet<string>
  /** Fetched full approval previews keyed by `${taskId}:${approvalId}`. */
  approvalPreviews?: Record<string, ApprovalPreviewDetail>
  filter?: TaskFilter
  /** Called when a tab is clicked. */
  onFilterChange?: (filter: TaskFilter) => void
  /** Called the moment a decision is clicked, before the Host answers. */
  onDeciding?: (taskId: string) => void
  /** Called when the user flips the switch; the container persists the answer. */
  onToggleNotify?: (on: boolean) => void
  /** Called when the user toggles Focus / Quiet mode on Host. */
  onToggleQuiet?: (on: boolean) => void
  /** Called when the user clicks "Push digest" to flush buffered P1 completions immediately. */
  onFlushDigest?: () => void
  /** True while a manual digest push is in flight (prevents duplicate clicks). */
  flushingDigest?: boolean
  /** Whether the RSI Evolution sub-view is currently shown instead of the task list. */
  evolutionOpen?: boolean
  /** Full RSI Evolution snapshot fetched by container when `evolutionOpen` is true. */
  evolutionData?: EvolutionSnapshot | null
  /** True while a manual reflection trigger is in flight. */
  triggeringEvolution?: boolean
  /** Transient user-facing notice inside the Evolution view (trigger result or failure). */
  evolutionNotice?: EvolutionNotice
  /** Policy IDs with an action request currently in flight. */
  busyPolicyIds?: ReadonlySet<string>
  /** Tuning proposal IDs with an action request currently in flight. */
  busyProposalIds?: ReadonlySet<string>
  /** Toggle between Tasks view and Evolution view. */
  onToggleEvolution?: () => void
  /** Trigger manual reflection & L2 tuning refresh. */
  onTriggerEvolution?: () => void
  /** Decide an L1 policy action. */
  onPolicyAction?: (policyId: string, action: PolicyAction) => void
  /** Decide an L2 tuning proposal action. */
  onTuningAction?: (proposalId: string, action: TuningAction) => void
  /** The translate function; falls back to the bundled Chinese dictionary. */
  t?: (key: PanelKey) => string
  /**
   * The original requests fetched so far, keyed by task id. A row that has
   * one renders it as READ-ONLY text — the original request is never reached
   * through a mutating action.
   */
  sources?: Record<string, string>
  /**
   * The FULL report summaries fetched so far, keyed by task id (IMPORTANT
   * #11) — what the truncated-summary affordance shows.
   */
  reports?: Record<string, string>
  /**
   * True when the last Host pull FAILED (the Remote surface is unreachable).
   *
   * Without this the panel shows "no tasks yet" for both "the plugin has not
   * run anything" and "the Client cannot reach the Host" — the second is a
   * broken install and must not look like an empty, healthy panel.
   */
  offline?: boolean
  /**
   * The task currently chosen as the follow-up target, if any.
   *
   * The Host only remembers it (the next message routed by the Fast Path goes to
   * that Worker); without this prop the click had NO visible effect at all, so
   * the panel looked broken.
   */
  selectedTaskId?: string
}

/**
 * Render the Super Agent panel.
 * @param props - snapshot, actions and the optional translate function.
 * @returns the React element tree.
 */
export function Panel(props: PanelProps): ReactElement {
  const h = react().createElement
  const notifyStatus = props.notify ?? notificationStatus()
  const t = props.t ?? ((key: PanelKey) => fallback[key] ?? key)
  const { snapshot, actions } = props
  const sources = props.sources ?? {}
  const reports = props.reports ?? {}
  const approvalPreviews = props.approvalPreviews ?? {}
  const ordered = orderTasks(snapshot.tasks as PanelTaskLike[])
  // Filtering happens AFTER ordering, so a tab never reshuffles the list — it
  // only hides rows.
  const activeFilter: TaskFilter = props.filter ?? 'all'
  const tasks = ordered.filter((t) => matchesFilter(t, activeFilter))
  // Counts come from the WHOLE snapshot, not the visible subset: a tab that only
  // counted its own rows could never tell you there are others.
  const counts = {
    all: ordered.length,
    needs: ordered.filter((t) => matchesFilter(t, 'needs')).length,
    active: ordered.filter((t) => matchesFilter(t, 'active')).length,
    done: ordered.filter((t) => matchesFilter(t, 'done')).length,
  }

  // EVERY Router's target, not "the" target: with several conversations open,
  // each has its own selection and all of them should read as armed. The
  // single-value prop stays for callers that only know about one Router.
  const selectedIds = new Set<string>(Object.values(snapshot.selectedTargets ?? {}))
  if (props.selectedTaskId !== undefined) selectedIds.add(props.selectedTaskId)


  // An action that cannot apply must SAY so instead of looking clickable: a
  // stopped Task is terminal, so both "stop it" and "target it" are no-ops.
  // `icon` is optional so a call site that has nothing meaningful to draw stays
  // plain text; the label is always the accessible name.
  const button = (
    label: PanelKey,
    onClick: () => void,
    disabled = false,
    title?: string,
    icon?: unknown,
  ) =>
    h(
      'button',
      {
        type: 'button',
        className: 'dsrw-action',
        disabled,
        ...(title === undefined ? {} : { title }),
        onClick: () => {
          if (disabled) return
          onClick()
        },
      },
      ...(icon === undefined ? [] : [icon]),
      h('span', { key: 'l' }, t(label)),
    )

  // Counted over EVERY task, not the visible tab: the cleanup button used to
  // vanish when you switched to a tab that happened to hide the dead rows.
  const unopenableCount = ordered.filter((task) =>
    task.state !== 'running' && task.state !== 'pending' && task.state !== 'waiting'
    && task.workerSessionId !== undefined
    && task.workerSessionOpenable === false).length

  const rows = tasks.map((task) => {
    const needsHuman = deriveNeedsHuman(task)
    const state = String(task.state)
    // A stopped Task is terminal: the Fast Path refuses it, so offering the
    // target button would silently do nothing (the message then falls through
    // to the Router, which creates a NEW task — which reads as a bug).
    const selectable = state !== 'stopped'
    // Stop is only meaningful while the Task can still run.
    const stoppable = state !== 'stopped'
    const openable = task.workerSessionId !== undefined
      && task.workerSessionOpenable !== false
      && task.workerSessionBroken !== true
    const approvals: PendingApprovalSummary[] =
      task.pendingApprovals !== undefined && task.pendingApprovals.length > 0
        ? task.pendingApprovals
        : (task.pendingApprovalTool !== undefined
            ? [{ id: '', toolName: task.pendingApprovalTool, hasPreview: false }]
            : [])
    // Mirrors TaskStore.removeTask: the store refuses an in-flight Task or active final review.
    const reviewInFlight = task.review?.state === 'pending' || task.review?.state === 'running'
    const deletable = state !== 'running' && state !== 'pending' && state !== 'waiting' && !reviewInFlight
    const children: unknown[] = [
      // Left rail: the state, at a glance, without reading the badge.
      h('span', { key: 'rail', className: `dsrw-task-rail dsrw-rail-${state}`, 'aria-hidden': 'true' }),
      h(
        'div',
        { key: 'head', className: 'dsrw-task-head' },
        // A status dot carries the state colour; `running` breathes, because a
        // still dot and a stopped Worker look identical otherwise. The state TEXT
        // stays in the badge for accessibility and for the tests that read words.
        h('span', {
          key: 'dot',
          className: state === 'running' ? `dsrw-dot dsrw-dot-${state} dsrw-dot-pulse` : `dsrw-dot dsrw-dot-${state}`,
          'aria-hidden': 'true',
        }),
        // The title is the first line of what the person asked for; the id is the
        // fallback because a Task with no text still needs a name.
        h('span', { key: 'name', className: 'dsrw-task-name' }, task.title ?? task.id),
        h(
          'span',
          { key: 'tail', className: 'dsrw-task-tail' },
          h('span', { key: 'state', className: `dsrw-badge dsrw-badge-state dsrw-badge-${state}` }, state),
          h('span', { key: 'elapsed', className: 'dsrw-task-elapsed' }, formatElapsed(task.elapsedMs)),
        ),
      ),
      // Secondary identity: the id (machine), the type, and whether this row is
      // armed as a Router's follow-up target. The Worker session id used to live
      // here and took a whole line for something nobody reads — it is a tooltip on
      // the open button now.
      h(
        'div',
        { key: 'meta', className: 'dsrw-task-meta' },
        h('span', { key: 'id', className: 'dsrw-task-id' }, task.id),
        h('button', {
          key: 'copy',
          type: 'button',
          className: 'dsrw-copy',
          title: t('task.copyId'),
          'aria-label': t('task.copyId'),
          onClick: () => { props.onCopyId?.(task.id) },
        }, props.copiedTaskId === task.id ? t('task.copied') : IconCopy(h)),
        h('span', { key: 'type', className: 'dsrw-badge dsrw-badge-type' }, task.type),
        selectedIds.has(task.id)
          ? h('span', { key: 'sel', className: 'dsrw-badge dsrw-badge-target' }, t('task.selected'))
          : null,
      ),
      // A Worker blocked on a tool approval is `running`, so the state badge cannot
      // show it — and the shipped approval UI lives in the conversation composer,
      // which an unopenable Worker session never reaches. Each concurrent open
      // approval gets its own banner with an opaque approvalId.
      ...approvals.map((apr, idx) => {
        const hasId = apr.id.length > 0
        const aprKey = hasId ? `${task.id}:${apr.id}` : task.id
        const deciding = props.decidingIds?.has(task.id) === true
          || (hasId && props.decidingIds?.has(aprKey) === true)
        const previewOpen = hasId && props.openApprovalPreviews?.has(aprKey) === true
        const previewDetail = hasId ? approvalPreviews[aprKey] : undefined
        return h(
          'div',
          { key: hasId ? `approval-${apr.id}` : `approval-${idx}`, className: 'dsrw-approval-banner' },
          h(
            'div',
            { key: 'row', className: 'dsrw-approval-row' },
            h(
              'div',
              { key: 'text', className: 'dsrw-approval-text' },
              h('span', { key: 'icon', className: 'dsrw-approval-icon' }, IconWarn(h)),
              h('span', { key: 'label' }, `${t('task.awaitingApproval')}: `),
              h('code', { key: 'tool', className: 'dsrw-approval-tool' }, apr.toolName),
            ),
            h(
              'span',
              { key: 'actions', className: 'dsrw-approval-actions' },
              hasId && apr.hasPreview && actions.viewApprovalPreview !== undefined
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsrw-action dsrw-btn-preview',
                      onClick: () => { void actions.viewApprovalPreview?.(task.id, apr.id) },
                    },
                    previewOpen ? t('task.hideApprovalPreview') : t('task.viewApprovalPreview'),
                  )
                : null,
              // LOCAL DEBOUNCE: the panel polls, so the banner outlives the
              // click by up to a snapshot. Disabling on click is what stops a
              // second press on a decision that was already made.
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsrw-btn dsrw-btn-approve',
                  disabled: deciding === true,
                  title: t('task.approve'),
                  onClick: () => {
                    if (deciding === true) return
                    props.onDeciding?.(aprKey)
                    if (hasId) void actions.answerApproval(task.id, 'allow', apr.id)
                    else void actions.answerApproval(task.id, 'allow')
                  },
                },
                IconCheck(h),
                h('span', { key: 'label' }, t('task.approve')),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsrw-btn dsrw-btn-reject',
                  disabled: deciding === true,
                  title: t('task.reject'),
                  onClick: () => {
                    if (deciding === true) return
                    props.onDeciding?.(aprKey)
                    if (hasId) void actions.answerApproval(task.id, 'deny', apr.id)
                    else void actions.answerApproval(task.id, 'deny')
                  },
                },
                IconX(h),
                h('span', { key: 'label' }, t('task.reject')),
              ),
            ),
          ),
          apr.summary !== undefined && apr.summary.length > 0
            ? h('div', { key: 'summary', className: 'dsrw-approval-summary' }, apr.summary)
            : null,
          apr.reason !== undefined && apr.reason.length > 0
            ? h('div', { key: 'reason', className: 'dsrw-approval-reason' }, `${t('task.approvalReason')}: ${apr.reason}`)
            : null,
          previewOpen
            ? h(
                'div',
                { key: 'preview', className: 'dsrw-approval-preview' },
                previewDetail?.preview !== undefined && previewDetail.preview.length > 0
                  ? h('pre', { key: 'code', className: 'dsrw-approval-preview-code' }, previewDetail.preview)
                  : null,
                h('div', { key: 'disclaimer', className: 'dsrw-approval-disclaimer' }, t('task.approvalPreviewDisclaimer')),
              )
            : null,
        )
      }),
      // The structured question, in full: this is what a person has to answer.
      task.attentionQuestion === undefined
        ? null
        : h(
            'div',
            { key: 'attention', className: 'dsrw-attention-banner' },
            h('span', { key: 'icon', className: 'dsrw-attention-icon' }, IconWarn(h)),
            h(
              'div',
              { key: 'body', className: 'dsrw-attention-body' },
              h('span', { key: 'label', className: 'dsrw-attention-label' }, t('task.attentionLabel')),
              h('p', { key: 'q', className: 'dsrw-attention-question' }, task.attentionQuestion),
            ),
          ),
      (() => {
        const actionNeeded = task.actionNeeded ?? task.align?.actionNeeded
        return actionNeeded?.required === true && typeof actionNeeded.text === 'string' && !sameText(actionNeeded.text, task.attentionQuestion)
          ? h(
              'div',
              { key: 'action-needed', className: 'dsrw-attention-banner dsrw-action-needed-banner' },
              h('span', { key: 'icon', className: 'dsrw-attention-icon' }, IconWarn(h)),
              h(
                'div',
                { key: 'body', className: 'dsrw-attention-body' },
                h('span', { key: 'label', className: 'dsrw-attention-label' }, t('task.actionNeededLabel')),
                h('p', { key: 'q', className: 'dsrw-attention-question' }, actionNeeded.text),
              ),
            )
          : null
      })(),
      task.headline !== undefined && task.headline.length > 0
        ? h('div', { key: 'headline', className: 'dsrw-task-headline' }, task.headline)
        : null,
      (() => {
        const align = task.align
        if (align === undefined) return null
        const items: unknown[] = []
        if (typeof align.goal === 'string' && align.goal.length > 0) {
          items.push(h(
            'div',
            { key: 'goal', className: 'dsrw-align-row' },
            h('span', { key: 'k', className: 'dsrw-align-key' }, `${t('task.alignGoal')}: `),
            h('span', { key: 'v', className: 'dsrw-align-val' }, align.goal),
          ))
        }
        if (typeof align.status === 'string' && align.status.length > 0) {
          items.push(h(
            'div',
            { key: 'status', className: 'dsrw-align-row' },
            h('span', { key: 'k', className: 'dsrw-align-key' }, `${t('task.alignStatus')}: `),
            h('span', { key: 'v', className: 'dsrw-align-val' }, align.status),
          ))
        }
        if (Array.isArray(align.approach) && align.approach.length > 0) {
          items.push(h(
            'div',
            { key: 'approach', className: 'dsrw-align-row' },
            h('span', { key: 'k', className: 'dsrw-align-key' }, `${t('task.alignApproach')}: `),
            h(
              'ul',
              { key: 'ul', className: 'dsrw-align-list' },
              ...align.approach.map((step, i) => h('li', { key: i }, step)),
            ),
          ))
        }
        if (typeof align.verification === 'string' && align.verification.length > 0) {
          items.push(h(
            'div',
            { key: 'verification', className: 'dsrw-align-row' },
            h('span', { key: 'k', className: 'dsrw-align-key' }, `${t('task.alignVerification')}: `),
            h('span', { key: 'v', className: 'dsrw-align-val' }, align.verification),
          ))
        }
        if (items.length === 0) return null
        return h('div', { key: 'align', className: 'dsrw-align' }, ...items)
      })(),
      // The armed capsule lives on the meta line (see `badge-target`). This used
      // to render a SECOND "already selected" note further down the same card.
      // The Worker session id is NOT shown here: it lives in the open button's
      // tooltip, which is the control that acts on it. Rendering it twice spent a
      // whole line of the card on an identifier nobody reads in passing.
      // Q9: a Worker reporting `waiting` frequently writes the same sentence into
      // `summary` and `attention.question`. Rendering both puts identical text on
      // two adjacent lines, so the summary yields to the banner in that case.
      task.summary === undefined || sameText(task.summary, task.attentionQuestion) || sameText(task.summary, task.headline) || sameText(task.summary, task.align?.status)
        ? null
        : h(
            'div',
            {
              key: 'summary',
              // With the attention banner above it, the summary is context, not the
              // message: one line, ellipsised.
              className: task.attentionQuestion === undefined
                ? 'dsrw-task-summary'
                : 'dsrw-task-summary dsrw-task-summary-line',
            },
            h('span', { key: 'text', className: 'dsrw-summary-text' }, task.summary),
            task.truncated === true
              ? h(
                  'button',
                  {
                    key: 'more',
                    type: 'button',
                    className: 'dsrw-action dsrw-action-inline',
                    // IMPORTANT #11: the truncated affordance shows the FULL
                    // REPORT SUMMARY (viewReport), never the original request.
                    onClick: () => { void actions.viewReport(task.id) },
                  },
                  `${t('task.fullReport')} (${t('task.truncated')})`,
                )
              : null,
          ),
      task.trimmedFields !== undefined && task.trimmedFields.length > 0
        ? h('div', { key: 'trimmed', className: 'dsrw-trimmed-note' }, t('task.trimmedNotice'))
        : null,
      task.review !== undefined
        ? (() => {
            const rev = task.review
            const rpt = rev.report
            const modelText = rpt?.model ? `${rpt.model.provider}/${rpt.model.model}` : undefined
            return h(
              'div',
              { key: 'review', className: `dsrw-review dsrw-review-${rev.state}` },
              h(
                'div',
                { key: 'head', className: 'dsrw-review-head' },
                h('span', { key: 'label', className: 'dsrw-review-label' }, t('task.reviewLabel')),
                h('span', { key: 'state', className: `dsrw-badge dsrw-badge-review-${rev.state}` }, t(REVIEW_STATE_KEY[rev.state])),
                modelText !== undefined
                  ? h('span', { key: 'model', className: 'dsrw-review-model' }, modelText)
                  : null,
                rpt !== undefined
                  ? h(
                      'span',
                      {
                        key: 'hetero',
                        className: rpt.heterogeneous ? 'dsrw-badge dsrw-review-hetero' : 'dsrw-badge dsrw-review-warn',
                      },
                      rpt.heterogeneous ? t('task.reviewHeterogeneous') : t('task.reviewHomogeneousWarn'),
                    )
                  : null,
              ),
              rev.error !== undefined && rev.error.length > 0
                ? h('div', { key: 'err', className: 'dsrw-review-error' }, rev.error)
                : null,
              rpt !== undefined
                ? h(
                    'div',
                    { key: 'body', className: 'dsrw-review-body' },
                    h('div', { key: 'summary', className: 'dsrw-review-summary' }, rpt.summary),
                    rpt.findings.length > 0
                      ? h(
                          'ul',
                          { key: 'findings', className: 'dsrw-review-findings' },
                          ...rpt.findings.map((f, idx) =>
                            h(
                              'li',
                              { key: idx, className: `dsrw-review-finding dsrw-review-sev-${f.severity}` },
                              h('span', { key: 'sev', className: 'dsrw-review-sev' }, `[${f.severity}]`),
                              f.file !== undefined && f.file.length > 0
                                ? h(
                                    'code',
                                    { key: 'loc', className: 'dsrw-review-loc' },
                                    f.line !== undefined ? `${f.file}:${f.line}` : f.file,
                                  )
                                : null,
                              h('span', { key: 'msg', className: 'dsrw-review-msg' }, f.summary),
                              f.evidence !== undefined && f.evidence.length > 0
                                ? h('div', { key: 'ev', className: 'dsrw-review-ev' }, f.evidence)
                                : null,
                            )),
                        )
                      : null,
                  )
                : null,
            )
          })()
        : null,
      // The full report summary, once fetched (IMPORTANT #11).
      reports[task.id] === undefined || props.openReports?.has(task.id) !== true
        ? null
        : h(
            'div',
            { key: 'report', className: 'dsrw-task-source' },
            h(
              'div',
              { key: 'head', className: 'dsrw-source-head' },
              h('span', { key: 'k', className: 'dsrw-key' }, t('task.fullReport')),
              h(
                'button',
                {
                  key: 'close',
                  type: 'button',
                  className: 'dsrw-drawer-close',
                  title: t('task.collapse'),
                  onClick: () => { void actions.viewReport(task.id) },
                },
                t('task.collapse'),
              ),
            ),
            h('span', { key: 'v', className: 'dsrw-source-text' }, reports[task.id]),
          ),
      // The original request, once fetched: READ-ONLY text. It is never a
      // button that would trigger a mutating action.
      sources[task.id] === undefined || props.openSources?.has(task.id) !== true
        ? null
        : h(
            'div',
            { key: 'source', className: 'dsrw-task-source' },
            h(
              'div',
              { key: 'head', className: 'dsrw-source-head' },
              h('span', { key: 'k', className: 'dsrw-key' }, t('task.viewSource')),
              h(
                'button',
                {
                  key: 'close',
                  type: 'button',
                  className: 'dsrw-drawer-close',
                  title: t('task.collapse'),
                  onClick: () => { void actions.viewSource(task.id) },
                },
                t('task.collapse'),
              ),
            ),
            h('span', { key: 'v', className: 'dsrw-source-text' }, sources[task.id]),
          ),
      h(
        'div',
        { key: 'actions', className: 'dsrw-task-actions' },
        // LEFT: things that look at the Task. RIGHT: things that end it.
        //
        // INVALID ACTIONS ARE ABSENT, not disabled. A disabled button is a
        // promise the user cannot keep: the row offered four greyed controls and
        // one live one, which reads as noise rather than as a choice. What is
        // offered is therefore exactly what is possible right now.
        h(
          'div',
          { key: 'left', className: 'dsrw-actions-left' },
          // An archived (or released) Worker session has no live Agent: opening it
          // lands on an empty conversation, so the action is not offered at all.
          // `workerSessionLive === undefined` means the Host did not answer, and an
          // unanswered question must not hide a row's control.
          openable
            ? button(
                'task.openWorker',
                () => { void actions.openWorker(task.id, task.workerSessionId) },
                false,
                // The session id belongs HERE, on the live control: it was moved off
                // the card, so this is the only place it is readable. The
                // "unavailable" text on an enabled button was simply wrong.
                task.workerSessionId === undefined
                  ? t('task.openWorkerUnlinked')
                  : `${t('task.workerSession')}: ${task.workerSessionId}`,
                IconExternal(h),
              )
            : null,
          // A stopped Task is terminal: the Fast Path refuses it, so offering the
          // control would silently do nothing and then fall through to the Router,
          // which creates a NEW task. Absent, not disabled.
          selectable
            ? h(
                'button',
                {
                  key: 'select',
                  type: 'button',
                  className: selectedIds.has(task.id) ? 'dsrw-action dsrw-action-on' : 'dsrw-action',
                  title: selectedIds.has(task.id) ? t('task.cancelTarget') : t('task.selectTargetHint'),
                  onClick: () => {
                    // Always the id: the Host toggles by Task, so it clears the
                    // Router that actually owns this row instead of whichever
                    // Router registered last.
                    void actions.selectTarget(task.id)
                  },
                },
                // Icon first, label second — the same shape `button(…)` produces,
                // so this hand-written control lines up with the others.
                IconTarget(h),
                h('span', { key: 'l' },
                  selectedIds.has(task.id) ? t('task.cancelTarget') : t('task.selectTarget')),
              )
            : null,
          // Always available: reading is never refused.
          button('task.viewSource', () => { void actions.viewSource(task.id) }, false, undefined, IconDoc(h)),
          task.workerSessionId !== undefined && task.workerSessionBroken === true
            ? button(
                'task.markSessionOk',
                () => { void actions.markSessionBroken?.(task.id, false) },
                false,
                t('task.markSessionOkHint'),
              )
            : (openable
                ? button(
                    'task.markSessionBroken',
                    () => { void actions.markSessionBroken?.(task.id, true) },
                    false,
                    t('task.markSessionBrokenHint'),
                  )
                : null),
          state === 'ready' && actions.startReview !== undefined
            && task.review?.state !== 'pending' && task.review?.state !== 'running'
            ? button('task.startReview', () => { void actions.startReview?.(task.id) }, false, undefined, IconReview(h))
            : null,
        ),
        h(
          'div',
          { key: 'right', className: 'dsrw-actions-right' },
          // Stop only exists while there is work to stop.
          stoppable
            ? button('task.stop', () => { void actions.stopTask(task.id) }, false, undefined, IconStop(h))
            : null,
          // Remove only exists once the Task owns no live work; a refused action
          // offered as a button is a promise, not a hint.
          deletable
            ? button('task.delete', () => { void actions.deleteTask(task.id) }, false, undefined, IconTrash(h))
            : null,
        ),
      ),
    ]
    return h(
      'li',
      {
        key: task.id,
        className: [
          'dsrw-task',
          needsHuman ? 'dsrw-task-needs-human' : '',
          selectedIds.has(task.id) ? 'dsrw-task-selected' : '',
        ].filter(Boolean).join(' '),
        'data-task-id': task.id,
        'data-needs-human': needsHuman ? 'true' : 'false',
      },
      ...children,
    )
  })

  // One metric cell. The label keeps its trailing ": " and the value is a
  // separate node so the number can be emphasized without changing the text a
  // reader (or a test) sees.
  const metric = (key: string, label: string, value: string, extra?: string, title?: string, child?: unknown) =>
    h(
      'div',
      { key, className: extra === undefined ? 'dsrw-metric' : `dsrw-metric ${extra}`, ...(title === undefined ? {} : { title }) },
      h('span', { key: 'l', className: 'dsrw-metric-label' }, `${label}: `),
      h('span', { key: 'v', className: 'dsrw-metric-value' }, value),
      ...(child === undefined ? [] : [child]),
    )

const header = h(
    'header',
    { className: 'dsrw-header' },
    h(
      'div',
      { key: 'top', className: 'dsrw-header-top' },
      h(
        'div',
        { key: 'brand', className: 'dsrw-brand' },
        h('span', { key: 'mark', className: 'dsrw-mark' }, IconLayers(h)),
        h(
          'div',
          { key: 'labels', className: 'dsrw-labels' },
          h('h1', { key: 'title', className: 'dsrw-title' }, t('panel.title')),
          h(
            'div',
            { key: 'sub', className: 'dsrw-subtitle' },
            t('panel.subtitle'),
            // BUILD MARKER, deliberately VISIBLE: a stale bundle and a broken
            // transport both render an empty panel, and this is the only thing
            // that tells them apart without opening devtools. At the end of the
            // subtitle it is always on screen and never competes with the title.
            h('span', { key: 'sep', className: 'dsrw-subtitle-sep' }, '·'),
            h('span', { key: 'build', className: 'dsrw-build', title: 'client bundle revision' }, 'b16'),
          ),
        ),
      ),
      h(
        'div',
        { key: 'actions', className: 'dsrw-header-actions' },
        (() => {
          const quietMode = snapshot.quietMode === true
          const digestPendingTotal = Object.values(snapshot.digestPendingByRouter ?? {})
            .reduce((sum, n) => sum + (typeof n === 'number' && n > 0 ? n : 0), 0)
          const evoPending = (snapshot.evolutionSummary?.pendingPolicyProposals ?? 0)
            + (snapshot.evolutionSummary?.pendingTuningProposals ?? 0)
          return [
            props.onToggleEvolution !== undefined
              ? h(
                  'button',
                  {
                    key: 'evolution',
                    type: 'button',
                    className: props.evolutionOpen === true ? 'dsrw-icon-btn dsrw-icon-btn-on' : 'dsrw-icon-btn',
                    'aria-pressed': props.evolutionOpen === true ? 'true' : 'false',
                    'aria-label': t('evo.tab'),
                    onClick: () => { props.onToggleEvolution?.() },
                  },
                  h(
                    'span',
                    { key: 'label', className: 'dsrw-icon-btn-label' },
                    props.evolutionOpen === true
                      ? t('evo.backToTasks')
                      : (evoPending > 0 ? `${t('evo.tab')} (${evoPending})` : t('evo.tab')),
                  ),
                )
              : null,
            props.onToggleQuiet !== undefined
              ? h(
                  'button',
                  {
                    key: 'quiet',
                    type: 'button',
                    className: quietMode ? 'dsrw-icon-btn dsrw-icon-btn-on' : 'dsrw-icon-btn',
                    role: 'switch',
                    'aria-checked': quietMode ? 'true' : 'false',
                    'aria-label': t('panel.quiet'),
                    title: quietMode ? t('panel.quietOn') : t('panel.quietOff'),
                    onClick: () => { props.onToggleQuiet?.(!quietMode) },
                  },
                  IconMoon(h),
                  h('span', { key: 'label', className: 'dsrw-icon-btn-label' }, t('panel.quiet')),
                  h('span', { key: 'dot', className: 'dsrw-icon-btn-dot' }),
                )
              : null,
            digestPendingTotal > 0 && props.onFlushDigest !== undefined
              ? h(
                  'button',
                  {
                    key: 'flush-digest',
                    type: 'button',
                    className: 'dsrw-icon-btn',
                    disabled: props.flushingDigest === true,
                    title: t('panel.digestFlushHint'),
                    'aria-label': t('panel.digestFlush'),
                    onClick: () => {
                      if (props.flushingDigest === true) return
                      props.onFlushDigest?.()
                    },
                  },
                  IconSend(h),
                  h('span', { key: 'label', className: 'dsrw-icon-btn-label' }, `${t('panel.digestFlush')} (${digestPendingTotal})`),
                )
              : null,
          ]
        })(),
        notifyStatus === 'unsupported'
          ? null
          : h(
              'button',
              {
                key: 'notify',
                type: 'button',
                className: notifyStatus === 'on' ? 'dsrw-icon-btn dsrw-icon-btn-on' : 'dsrw-icon-btn',
                role: 'switch',
                'aria-checked': notifyStatus === 'on' ? 'true' : 'false',
                'aria-label': t('panel.notify'),
                disabled: notifyStatus === 'blocked',
                title: notifyStatus === 'blocked'
                  ? t('panel.notifyBlocked')
                  : (notifyStatus === 'on' ? t('panel.notifyOn') : t('panel.notifyOff')),
                onClick: () => { props.onToggleNotify?.(notifyStatus !== 'on') },
              },
              IconBell(h),
              h('span', { key: 'dot', className: 'dsrw-icon-btn-dot' }),
            ),
        unopenableCount > 0
          ? h(
              'button',
              {
                key: 'prune',
                type: 'button',
                className: 'dsrw-icon-btn',
                title: t('panel.pruneHint'),
                'aria-label': t('panel.prune'),
                onClick: () => { void actions.pruneUnopenable() },
              },
              IconTrash(h),
              // The label is REQUIRED: the plan keeps `panel.prune` plus the
              // count, and a test asserts the cleanup action is offered at all.
              h('span', { key: 'label', className: 'dsrw-icon-btn-label' }, `${t('panel.prune')} (${unopenableCount})`),
            )
          : null,
      ),
    ),
    h(
      'div',
      { key: 'stats', className: 'dsrw-stats' },
      // IMPORTANT #8: the Host supplies LIVE counts (running/queued from
      // WorkerSlots/WorkerManager); when maxWorkers is 0 the counts are
      // genuinely unavailable and the panel says so instead of pretending.
      // "running" is the SLOT count (Workers currently working), which reads as
      // "number of tasks" to anyone looking at the list below it. The tooltip
      // says what it actually is; the task total is shown separately.
      metric(
        'running',
        t('panel.running'),
        snapshot.maxWorkers > 0 ? `${snapshot.running} / ${snapshot.maxWorkers}` : `— / ${snapshot.maxWorkers}`,
        undefined,
        `${t('panel.slotsLabel')} — ${t('panel.running')} ${snapshot.running} / ${snapshot.maxWorkers}`,
        // Occupancy as a shape under the number. `null` when the Host has not
        // reported capacity, which is why the strip never divides 0 by 0.
        renderSlotBar(h, snapshot.running, snapshot.maxWorkers),
      ),
      metric('queued', t('panel.queued'), String(snapshot.queued)),
      metric(
        'needs',
        t('panel.needsHuman'),
        String(snapshot.needsHuman),
        snapshot.needsHuman > 0 ? 'dsrw-metric-needs-human' : 'dsrw-metric-quiet',
      ),
    ),
    snapshot.triggers !== undefined || snapshot.journal !== undefined
      ? h(
          'div',
          { key: 'obs', className: 'dsrw-obs-strip' },
          snapshot.triggers !== undefined
            ? (() => {
                const tr = snapshot.triggers
                const parts: string[] = []
                if (tr.scripts > 0) {
                  parts.push(`${t('panel.triggersScripts')} ${tr.scripts}`)
                  if (!tr.subprocessAvailable) parts.push(t('panel.triggersNoSubprocess'))
                }
                if (tr.webhookActive) parts.push(t('panel.triggersWebhookOn'))
                else if (tr.webhookMissingSecret) parts.push(t('panel.triggersWebhookNoSecret'))
                if (tr.queuedOffline > 0) parts.push(`${t('panel.triggersQueued')} ${tr.queuedOffline}`)
                const warn = !tr.subprocessAvailable || tr.webhookMissingSecret === true
                const cls = tr.lastError !== undefined
                  ? 'dsrw-obs-pill dsrw-obs-error'
                  : (warn ? 'dsrw-obs-pill dsrw-obs-warn' : 'dsrw-obs-pill')
                return h(
                  'span',
                  {
                    key: 'triggers',
                    className: cls,
                    ...(tr.lastError !== undefined ? { title: `${t('panel.statusError')}: ${tr.lastError}` } : {}),
                  },
                  h('span', { key: 'k', className: 'dsrw-obs-key' }, `${t('panel.triggers')}: `),
                  h('span', { key: 'v', className: 'dsrw-obs-val' }, parts.join(' · ') || 'ON'),
                  tr.lastError !== undefined
                    ? h('span', { key: 'err', className: 'dsrw-obs-err-tag' }, ` (${t('panel.statusError')})`)
                    : null,
                )
              })()
            : null,
          snapshot.journal !== undefined
            ? (() => {
                const jr = snapshot.journal
                const labelParts: string[] = []
                if (jr.dir) labelParts.push(jr.dir)
                labelParts.push(`${jr.recordedCount} ${t('panel.journalRecorded')}`)
                const cls = jr.lastError !== undefined
                  ? 'dsrw-obs-pill dsrw-obs-error'
                  : (!jr.enabled ? 'dsrw-obs-pill dsrw-obs-warn' : 'dsrw-obs-pill')
                return h(
                  'span',
                  {
                    key: 'journal',
                    className: cls,
                    ...(jr.lastError !== undefined ? { title: `${t('panel.statusError')}: ${jr.lastError}` } : {}),
                  },
                  h('span', { key: 'k', className: 'dsrw-obs-key' }, `${t('panel.journal')}: `),
                  h('span', { key: 'v', className: 'dsrw-obs-val' }, labelParts.join(' · ')),
                  jr.lastError !== undefined
                    ? h('span', { key: 'err', className: 'dsrw-obs-err-tag' }, ` (${t('panel.statusError')})`)
                    : null,
                )
              })()
            : null,
        )
      : null,
  )

  // The filter strip carries the totals: one row that both counts and selects.
  const tabs: Array<{ id: TaskFilter; label: string }> = [
    { id: 'all', label: t('panel.filterAll') },
    { id: 'needs', label: t('panel.filterNeeds') },
    { id: 'active', label: t('panel.filterActive') },
    { id: 'done', label: t('panel.filterDone') },
  ]
  const summary = rows.length === 0 && activeFilter === 'all'
    ? null
    : h(
        'div',
        { key: 'summary', className: 'dsrw-filter-bar' },
        h(
          'div',
          { key: 'tabs', className: 'dsrw-filter-tabs', role: 'tablist' },
          ...tabs.map((tab) =>
            h(
              'button',
              {
                key: tab.id,
                type: 'button',
                role: 'tab',
                'aria-selected': activeFilter === tab.id ? 'true' : 'false',
                className: activeFilter === tab.id ? 'dsrw-filter-tab dsrw-filter-tab-on' : 'dsrw-filter-tab',
                onClick: () => { props.onFilterChange?.(tab.id) },
              },
              h('span', { key: 'l' }, tab.label),
              h('span', { key: 'c', className: 'dsrw-filter-count' }, String(counts[tab.id])),
            )),
        ),
        h(
          'span',
          { key: 'total', className: 'dsrw-filter-total' },
          `${t('panel.taskTotal')}: ${ordered.length}`,
        ),
      )

  const list =
    rows.length === 0
      ? h(
          'p',
          { className: props.offline === true ? 'dsrw-empty dsrw-offline' : 'dsrw-empty' },
          props.offline === true
            ? t('panel.offline')
            // "No tasks" and "none match this tab" are different statements: the
            // first is about the system, the second about the filter.
            : (activeFilter === 'all' ? t('panel.empty') : t('panel.filterEmpty')),
        )
      : h('ul', { className: 'dsrw-tasks' }, ...rows)

  if (props.evolutionOpen === true) {
    return h(
      'section',
      { className: 'dsrw-panel' },
      header,
      h(EvolutionView, {
        data: props.evolutionData ?? null,
        t,
        triggering: props.triggeringEvolution,
        ...(props.evolutionNotice !== undefined ? { notice: props.evolutionNotice } : {}),
        ...(props.busyPolicyIds !== undefined ? { busyPolicyIds: props.busyPolicyIds } : {}),
        ...(props.busyProposalIds !== undefined ? { busyProposalIds: props.busyProposalIds } : {}),
        onTrigger: props.onTriggerEvolution,
        onPolicyAction: props.onPolicyAction,
        onTuningAction: props.onTuningAction,
      }),
    ) as ReactElement
  }

  return h('section', { className: 'dsrw-panel' }, header, summary, list) as ReactElement
}
