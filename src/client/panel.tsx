// Client panel: pure render, testable without a running DSH.
//
// The Panel is a pure function of its props (a PanelSnapshot snapshot plus the
// four action callbacks). React is injected with `setReact` so the module can
// be loaded both by the Client module factory (`require('react')` inside the
// `window.__ModuleLoader__.load` factory) and by Node-side vitest/jsdom tests.
import type { PanelSnapshot, PanelTask } from '../types.ts'

/* eslint-disable @typescript-eslint/no-explicit-any */
type ReactModule = any

let React: ReactModule | undefined

/** Provide the React module used to build elements (called by tests and by the Client factory). */
export function setReact(react: ReactModule): void {
  React = react
}

function h(tag: any, props: Record<string, unknown> | null, ...children: unknown[]): any {
  return React!.createElement(tag, props, ...children)
}

/**
 * A task needs a human when it is `waiting`, `blocked`, `failed`, or its
 * latest report carries an `attention` question (spec §13). A precomputed
 * `needsHuman` on the projected PanelTask wins when present so the Host
 * projection stays the single source of truth.
 */
export function deriveNeedsHuman(task: Partial<PanelTask> & {
  state?: string
  latestReport?: { attention?: unknown }
  attention?: unknown
}): boolean {
  if (typeof task.needsHuman === 'boolean') return task.needsHuman
  return (
    task.state === 'waiting' ||
    task.state === 'blocked' ||
    task.state === 'failed' ||
    task.latestReport?.attention !== undefined ||
    task.attention !== undefined
  )
}

/** Human elapsed time: 5s / 1m / 1h. Negative or undefined degrades to 0s. */
export function formatElapsed(ms: number | undefined): string {
  const total = Math.max(0, Math.floor((ms ?? 0) / 1000))
  if (total < 60) return `${total}s`
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h`
}

/** Action callbacks the Client half wires to the Host @Remote surface. */
export interface PanelActions {
  openWorker: (taskId: string) => Promise<unknown> | unknown
  selectTarget: (taskId: string) => Promise<unknown> | unknown
  stopTask: (taskId: string) => Promise<unknown> | unknown
  viewSource: (taskId: string) => Promise<unknown> | unknown
}

const rowStyle: Record<string, string> = {
  borderBottom: '1px solid var(--dsw-alias-border-l3)',
  padding: '8px 0',
}

const actionsStyle: Record<string, string> = {
  display: 'flex',
  gap: '8px',
  flexWrap: 'wrap',
  marginTop: '4px',
}

const btnStyle: Record<string, string> = {
  background: 'var(--dsw-alias-interactive-bg-hover)',
  color: 'var(--dsw-alias-label-primary)',
  border: 'none',
  borderRadius: 'var(--dsw-radius-sm)',
  cursor: 'pointer',
  padding: '2px 8px',
  font: 'inherit',
}

const stateStyle: Record<string, string> = {
  color: 'var(--dsw-alias-label-secondary)',
}

/** One task row; needs-human rows render a marker badge. */
function TaskRow(props: { task: PanelTask; actions: PanelActions; t: (k: string, fallback: string) => string }): any {
  const { task, actions, t } = props
  const summary = task.summary
  const workerLabel = task.workerSessionId !== undefined
    ? `${t('task.workerSession', 'Worker 会话')}: ${task.workerSessionId}`
    : t('task.noWorker', '无 Worker 会话')
  return h('div', { className: 'dsh-rw-task-row', style: rowStyle },
    h('div', { className: 'dsh-rw-task-head' },
      h('strong', null, task.id),
      ' ',
      h('span', { style: stateStyle }, `(${task.type} · ${task.state}${task.needsHuman ? ' · ⚠' : ''})`),
      ' ',
      h('span', { style: stateStyle }, formatElapsed(task.elapsedMs)),
      ' — ',
      h('span', { style: stateStyle }, workerLabel),
    ),
    summary !== undefined
      ? h('div', { className: 'dsh-rw-task-summary' },
          summary,
          task.truncated === true ? ' …' : null,
          task.truncated === true
            ? h('button', { style: { ...btnStyle, marginLeft: '6px' }, onClick: () => void actions.viewSource(task.id) },
                t('task.truncated', '已截断，查看原始请求'))
            : null,
        )
      : null,
    h('div', { style: actionsStyle },
      h('button', { style: btnStyle, onClick: () => void actions.openWorker(task.id) },
        t('task.openWorker', '打开 Worker 会话')),
      h('button', { style: btnStyle, onClick: () => void actions.selectTarget(task.id) },
        t('task.selectTarget', '设为追问目标')),
      h('button', { style: btnStyle, onClick: () => void actions.stopTask(task.id) },
        t('task.stop', '停止')),
      h('button', { style: btnStyle, onClick: () => void actions.viewSource(task.id) },
        t('task.viewSource', '查看原始请求')),
    ),
  )
}

/**
 * The Super Agent task panel: only what needs a human (spec §6.6).
 * `snapshot.running`/`snapshot.queued` may be unavailable (the pure Host
 * projection cannot see live slots) — the panel renders "—" rather than a
 * fake count.
 */
export function Panel({ snapshot, actions, t: tRaw }: {
  snapshot: PanelSnapshot
  actions: PanelActions
  t?: (k: string, fallback?: string) => string
}): any {
  const t = (k: string, fallback: string) => (tRaw !== undefined ? tRaw(k, fallback) : fallback)
  const needsHumanCount = snapshot.tasks.filter((task) => task.needsHuman).length
  const sorted = [...snapshot.tasks].sort((a, b) => Number(b.needsHuman) - Number(a.needsHuman))
  const runningShown = Number.isFinite(snapshot.running) && snapshot.running > 0 ? String(snapshot.running) : '—'
  const queuedShown = Number.isFinite(snapshot.queued) && snapshot.queued > 0 ? String(snapshot.queued) : '—'
  return h('div', { className: 'dsh-rw-panel' },
    h('h2', null, t('panel.title', 'Super Agent')),
    h('div', { className: 'dsh-rw-header' },
      `${t('panel.running', '运行中')} ${runningShown} / ${snapshot.maxWorkers} · `,
      `${t('panel.queued', '排队')} ${queuedShown} · `,
      `${t('panel.needsHuman', '待人工决定')} ${needsHumanCount}`,
    ),
    sorted.length === 0
      ? h('div', { className: 'dsh-rw-empty' }, t('panel.empty', '暂无任务'))
      : h('div', { className: 'dsh-rw-tasks' },
          sorted.map((task: PanelTask) => h(TaskRow, { key: task.id, task, actions, t })),
        ),
  )
}
