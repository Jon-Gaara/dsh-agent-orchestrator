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
import type { PanelSnapshot, PanelTask } from '../types.ts'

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
}

/** The four actions a row offers. Every one of them is optional-safe. */
export interface PanelActions {
  /** Open the Worker session that runs the task. */
  openWorker: (taskId: string) => void | Promise<void>
  /** Make the task the target of the next human message. */
  selectTarget: (taskId: string) => void | Promise<void>
  /** Stop the task. */
  stopTask: (taskId: string) => void | Promise<void>
  /** Show the original request behind the task. */
  viewSource: (taskId: string) => void | Promise<void>
  /**
   * Show the FULL (untruncated) report summary (IMPORTANT #11). The
   * truncated-summary button calls THIS — never `viewSource`, which returns
   * the original request.
   */
  viewReport: (taskId: string) => void | Promise<void>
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
export function deriveNeedsHuman(task: PanelTaskLike): boolean {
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
const fallback: Record<PanelKey, string> = { ...en, ...zh } as unknown as Record<PanelKey, string>

/** The panel's props. */
export interface PanelProps {
  /** The Host's panel snapshot. */
  snapshot: PanelSnapshot
  /** The four row actions. */
  actions: PanelActions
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
}

/**
 * Render the Super Agent panel.
 * @param props - snapshot, actions and the optional translate function.
 * @returns the React element tree.
 */
export function Panel(props: PanelProps): ReactElement {
  const h = react().createElement
  const t = props.t ?? ((key: PanelKey) => fallback[key] ?? key)
  const { snapshot, actions } = props
  const sources = props.sources ?? {}
  const reports = props.reports ?? {}
  const tasks = orderTasks(snapshot.tasks as PanelTaskLike[])

  const button = (label: PanelKey, onClick: () => void) =>
    h('button', { type: 'button', className: 'dsrw-action', onClick }, t(label))

  const rows = tasks.map((task) => {
    const needsHuman = deriveNeedsHuman(task)
    const children: unknown[] = [
      h(
        'div',
        { key: 'head', className: 'dsrw-task-head' },
        h('span', { key: 'id', className: 'dsrw-task-id' }, task.id),
        h('span', { key: 'type', className: 'dsrw-task-type' }, task.type),
        h('span', { key: 'state', className: 'dsrw-task-state' }, task.state),
        h('span', { key: 'elapsed', className: 'dsrw-task-elapsed' }, formatElapsed(task.elapsedMs)),
      ),
      task.workerSessionId === undefined
        ? null
        : h(
            'div',
            { key: 'worker', className: 'dsrw-task-worker' },
            `${t('task.workerSession')}: ${task.workerSessionId}`,
          ),
      task.summary === undefined
        ? null
        : h(
            'div',
            { key: 'summary', className: 'dsrw-task-summary' },
            task.summary,
            task.truncated === true
              ? h(
                  'button',
                  {
                    key: 'more',
                    type: 'button',
                    className: 'dsrw-action',
                    // IMPORTANT #11: the truncated affordance shows the FULL
                    // REPORT SUMMARY (viewReport), never the original request.
                    onClick: () => { void actions.viewReport(task.id) },
                  },
                  `${t('task.viewSource')} (${t('task.truncated')})`,
                )
              : null,
          ),
      // The full report summary, once fetched (IMPORTANT #11).
      reports[task.id] === undefined
        ? null
        : h(
            'div',
            { key: 'report', className: 'dsrw-task-source' },
            `${t('task.fullReport')}: ${reports[task.id]}`,
          ),
      // The original request, once fetched: READ-ONLY text. It is never a
      // button that would trigger a mutating action.
      sources[task.id] === undefined
        ? null
        : h(
            'div',
            { key: 'source', className: 'dsrw-task-source' },
            `${t('task.viewSource')}: ${sources[task.id]}`,
          ),
      h(
        'div',
        { key: 'actions', className: 'dsrw-task-actions' },
        button('task.openWorker', () => { void actions.openWorker(task.id) }),
        button('task.selectTarget', () => { void actions.selectTarget(task.id) }),
        button('task.stop', () => { void actions.stopTask(task.id) }),
        button('task.viewSource', () => { void actions.viewSource(task.id) }),
      ),
    ]
    return h(
      'li',
      {
        key: task.id,
        className: needsHuman ? 'dsrw-task dsrw-task-needs-human' : 'dsrw-task',
        'data-task-id': task.id,
        'data-needs-human': needsHuman ? 'true' : 'false',
      },
      ...children,
    )
  })

  const header = h(
    'header',
    { className: 'dsrw-header' },
    h('h1', { key: 'title', className: 'dsrw-title' }, t('panel.title'),
      // BUILD MARKER: proves at a glance which Client bundle the browser is
      // running. Without it a stale bundle is indistinguishable from a broken
      // Remote: both render the empty panel.
      h('span', { key: 'build', className: 'dsrw-build', title: 'client bundle revision' }, 'b2')),
    h(
      'div',
      { key: 'stats', className: 'dsrw-stats' },
      // IMPORTANT #8: the Host now supplies LIVE counts (running/queued from
      // WorkerSlots/WorkerManager); when they are 0-and-maxWorkers-0 the
      // counts are genuinely unavailable and the panel says so instead of
      // pretending. `running` counts NORMAL slots only (documented meaning).
      h(
        'span',
        { key: 'running', className: 'dsrw-stat', title: t('panel.slotsUnavailable') },
        snapshot.maxWorkers > 0
          ? `${t('panel.running')}: ${snapshot.running} / ${snapshot.maxWorkers}`
          : `${t('panel.running')}: — / ${snapshot.maxWorkers}`,
      ),
      h(
        'span',
        { key: 'queued', className: 'dsrw-stat', title: t('panel.slotsUnavailable') },
        snapshot.maxWorkers > 0
          ? `${t('panel.queued')}: ${snapshot.queued}`
          : `${t('panel.queued')}: —`,
      ),
      h(
        'span',
        { key: 'needs', className: 'dsrw-stat dsrw-stat-needs-human' },
        `${t('panel.needsHuman')}: ${snapshot.needsHuman}`,
      ),
    ),
  )

  const list =
    rows.length === 0
      ? h(
          'p',
          { className: props.offline === true ? 'dsrw-empty dsrw-offline' : 'dsrw-empty' },
          props.offline === true ? t('panel.offline') : t('panel.empty'),
        )
      : h('ul', { className: 'dsrw-tasks' }, ...rows)

  return h('section', { className: 'dsrw-panel' }, header, list) as ReactElement
}
