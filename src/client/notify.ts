/**
 * Desktop notifications for finished Tasks.
 *
 * The Router session is the only channel that can wake the Router MODEL, and
 * anything injected there lands in the user's transcript. This is the other
 * direction: the person gets told, the conversation stays clean.
 *
 * Off by default and opt-in through the panel. Turning it on is also the moment
 * to ask the browser for permission — asking on load would be a prompt nobody
 * requested.
 *
 * Deliberately free of framework code so the state machine is testable: the
 * panel calls {@link observeSnapshot} with each poll result and renders
 * {@link notificationStatus} / {@link setNotificationsEnabled}.
 */
import type { PanelSnapshot, PanelTask } from '../types.ts'
import { isPanelTaskP0 } from '../core/task-tier.ts'

/** Settings key in `localStorage`; absent means "off". */
export const STORAGE_KEY = 'dsrw-notify-finished'

/** Task states worth telling someone about while the window is in the background. */
const FINISHED = new Set(['ready', 'blocked', 'failed'])
const ANNOUNCED = new Set(['ready', 'blocked', 'failed', 'waiting'])

/** What the panel needs to render the switch. */
export type NotificationStatus =
  | 'off'
  | 'on'
  | 'blocked'
  | 'unsupported'

/**
 * Where notifications stand.
 *
 * `blocked` means the user turned it on but the browser refused permission; the
 * panel shows that instead of a switch that looks on and does nothing.
 */
export const notificationStatus = (): NotificationStatus => {
  if (typeof window === 'undefined' || typeof window.Notification === 'function' === false) return 'unsupported'
  if (readEnabled() === false) return 'off'
  return window.Notification.permission === 'granted' ? 'on' : 'blocked'
}

/** Whether the user has switched it on. */
export const isNotificationsEnabled = (): boolean => readEnabled()

const readEnabled = (): boolean => {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

/**
 * Turn notifications on or off.
 *
 * Turning on asks for permission when it is still undecided; the answer is what
 * lands in the stored flag, so a refusal is not remembered as "on".
 *
 * @param on - the requested state.
 * @returns the resulting status.
 */
export const setNotificationsEnabled = async (on: boolean): Promise<NotificationStatus> => {
  if (on === false) {
    try {
      window.localStorage.setItem(STORAGE_KEY, '0')
    } catch {
      // A blocked storage write only costs persistence, not correctness.
    }
    return 'off'
  }
  if (typeof window === 'undefined' || typeof window.Notification !== 'function') return 'unsupported'
  let permission = window.Notification.permission
  if (permission === 'default') {
    try {
      permission = await window.Notification.requestPermission()
    } catch {
      return 'blocked'
    }
  }
  if (permission !== 'granted') return 'blocked'
  try {
    window.localStorage.setItem(STORAGE_KEY, '1')
  } catch {
    // Same as above.
  }
  return 'on'
}

interface ObservedTask {
  state: string
  approvalKeys: Set<string>
}

/** Last state + open approvals seen per Task, so transitions can be detected. */
let previous = new Map<string, ObservedTask>()

/** Skip the very first snapshot: every Task in it is "new" only because we just started. */
let primed = false

const taskApprovalKeys = (task: PanelTask): Set<string> => {
  const keys = new Set<string>()
  if (task.pendingApprovals !== undefined && task.pendingApprovals.length > 0) {
    for (const apr of task.pendingApprovals) {
      keys.add(apr.id.length > 0 ? apr.id : apr.toolName)
    }
  } else if (task.pendingApprovalTool !== undefined) {
    keys.add(task.pendingApprovalTool)
  }
  return keys
}

/**
 * Compare a snapshot against the previous one and announce newly finished / waiting
 * Tasks and newly opened tool approvals (respecting Focus/Quiet mode for P1 tasks).
 *
 * @param snapshot - the newest poll result.
 */
export const observeSnapshot = (snapshot: PanelSnapshot): void => {
  const next = new Map<string, ObservedTask>()
  for (const task of snapshot.tasks) {
    next.set(task.id, { state: task.state, approvalKeys: taskApprovalKeys(task) })
  }

  if (!primed) {
    previous = next
    primed = true
    return
  }

  if (notificationStatus() !== 'on') {
    previous = next
    return
  }

  const quiet = snapshot.quietMode === true
  for (const task of snapshot.tasks) {
    const before = previous.get(task.id)
    const currentApprovals = next.get(task.id)!.approvalKeys
    // New pending approvals are always P0 — notify immediately even in Quiet mode.
    const newApprovalKey = before === undefined
      ? [...currentApprovals][0]
      : [...currentApprovals].find((k) => !before.approvalKeys.has(k))
    if (newApprovalKey !== undefined) {
      const matchedApr = task.pendingApprovals?.find(
        (a) => (a.id.length > 0 ? a.id : a.toolName) === newApprovalKey,
      )
      announceApproval(task, matchedApr)
    }

    if (before === undefined || before.state === task.state) continue
    // Allow transitions INTO ready/blocked/failed even from `waiting`, while still
    // skipping repeated transitions out of an already-finished state.
    if (!ANNOUNCED.has(task.state) || FINISHED.has(before.state)) continue
    // Quiet mode suppresses P1 (`ready` without `actionNeeded.required` / `attentionQuestion`).
    if (quiet && !isPanelTaskP0(task)) continue
    announce(task)
  }
  previous = next
}

/** Forget what was seen (the panel unmounted). */
export const resetObserver = (): void => {
  previous = new Map()
  primed = false
}

const announceApproval = (task: PanelTask, approval?: { id: string; toolName: string; summary?: string }): void => {
  try {
    const resolved = approval ?? task.pendingApprovals?.[0]
    const tool = resolved?.toolName ?? task.pendingApprovalTool ?? 'tool'
    const summary = resolved?.summary?.trim() ?? ''
    const title = `需要审批 · ${task.id}`
    const body = summary.length > 0 ? `${tool}: ${summary}` : `Worker 请求执行 ${tool}`
    const tagId = resolved?.id && resolved.id.length > 0 ? resolved.id : tool
    new window.Notification(title, { body, tag: `${task.id}:approval:${tagId}` })
  } catch {
    // Notifications are a courtesy; never let one break the data path.
  }
}

/**
 * Show one notification.
 *
 * Failures are swallowed: a browser that refuses to display one must not break
 * the poll loop that called us.
 *
 * @param task - the Task that finished or needs input.
 */
const announce = (task: PanelTask): void => {
  try {
    const label: Record<string, string> = {
      ready: '任务完成',
      blocked: '任务受阻',
      failed: '任务失败',
      waiting: '等待决策',
    }
    const title = `${label[task.state] ?? '任务结束'} · ${task.id}`
    const headline = (task.headline ?? '').trim()
    const summary = headline.length > 0 ? headline : (task.summary ?? '').trim()
    const body = summary.length > 0 ? summary : `${task.state} · 用时 ${Math.round(task.elapsedMs / 1000)}s`
    new window.Notification(title, { body, tag: task.id })
  } catch {
    // Notifications are a courtesy; never let one break the data path.
  }
}