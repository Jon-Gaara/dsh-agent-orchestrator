/**
 * The sidebar badge: how many Tasks belong to one Session row.
 *
 * Rendered in `sidebar.session.row.trailing`, whose owner props carry the row's
 * `sessionId` — the slot's contract says occupants "address their own data by
 * Session id" and must not bind or retain the Session, which is exactly what
 * this does: it counts matching tasks from the shared feed and renders a
 * number.
 *
 * Clicking it opens the Super Agent panel, so the badge is a doorway to the
 * detail rather than a non-interactive counter nobody can act on.
 */
import type { ReactElement } from 'react'
import { react } from './react.ts'
import { getTaskFeed, subscribeTaskFeed } from './task-feed.ts'
import type { PanelSnapshot, PanelTask } from '../types.ts'

/** Owner props the shipped sidebar passes to a trailing entry. */
export interface SessionRowTrailingProps {
  /** The Session this row shows. */
  sessionId?: string
  /** Cancel/abort signal is not part of the contract; ignore extra props. */
  [key: string]: unknown
}

/** States worth surfacing on the badge (the row already shows the Session). */
const ACTIVE_STATES = new Set(['pending', 'running', 'waiting'])

/**
 * Count one session's tasks, split into "needs attention" and "active".
 *
 * @param snapshot - the shared snapshot, or null before the first pull.
 * @param sessionId - the row's Session.
 * @returns the counts the badge renders.
 */
export const countSessionTasks = (
  snapshot: PanelSnapshot | null,
  sessionId: string | undefined,
): { total: number; needsHuman: number; active: number } => {
  if (snapshot === null || sessionId === undefined || sessionId.length === 0) {
    return { total: 0, needsHuman: 0, active: 0 }
  }
  const mine = snapshot.tasks.filter((task: PanelTask) => task.routerSessionId === sessionId)
  return {
    total: mine.length,
    needsHuman: mine.filter((task) => task.needsHuman).length,
    active: mine.filter((task) => ACTIVE_STATES.has(String(task.state))).length,
  }
}


/**
 * Subscribe-with-state fallback for a React without `useSyncExternalStore`.
 *
 * @param R - the React handle.
 * @returns the current snapshot, refreshed on every feed change.
 */
const useFeedFallback = (R: { useState: <S>(initial: S) => [S, (next: S) => void]; useEffect: (f: () => void | (() => void), deps?: readonly unknown[]) => void }) => {
  const [snapshot, setSnapshot] = R.useState(getTaskFeed())
  R.useEffect(() => subscribeTaskFeed(() => setSnapshot(getTaskFeed())), [])
  return snapshot
}
/**
 * The badge component.
 *
 * @param props - the owner props from the sidebar row.
 * @returns the badge, or null when this Session has no tasks (the row must stay
 *   as quiet as the shipped one).
 */
export function TaskBadge(props: SessionRowTrailingProps): ReactElement | null {
  const R = react()
  const h = R.createElement
  // `useSyncExternalStore` is the correct hook for an external feed; when the
  // installed React does not expose it, fall back to a plain subscription so
  // the badge still updates.
  const snapshot = R.useSyncExternalStore !== undefined
    ? R.useSyncExternalStore(subscribeTaskFeed, getTaskFeed, getTaskFeed)
    : useFeedFallback(R)
  const { total, needsHuman, active } = countSessionTasks(snapshot, props.sessionId)
  if (total === 0) return null

  // Attention wins the colour: a task waiting for a human is more urgent than
  // one that merely runs.
  const className = needsHuman > 0
    ? 'dsrw-badge-trailing dsrw-badge-trailing-needs'
    : active > 0
      ? 'dsrw-badge-trailing dsrw-badge-trailing-active'
      : 'dsrw-badge-trailing'

  const title = [
    `${total} task${total === 1 ? '' : 's'} in this session`,
    active > 0 ? `${active} active` : '',
    needsHuman > 0 ? `${needsHuman} needs you` : '',
  ].filter(Boolean).join(' · ')

  return h(
    'button',
    {
      type: 'button',
      className,
      title,
      // The row's own click selects the session; this opens the panel instead.
      onClick: (event: { stopPropagation?: () => void; preventDefault?: () => void }) => {
        event?.stopPropagation?.()
        event?.preventDefault?.()
        const layout = (props as { layout?: { selectPanel?: (id: string) => void } }).layout
        layout?.selectPanel?.('super-agent')
      },
      'aria-label': title,
    },
    String(total),
  ) as ReactElement
}