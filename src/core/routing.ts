import type { TaskStore } from './store.ts'
import type { Task } from '../types.ts'

/** Parse an explicit `@task-<hex>` reference out of a message. */
export const parseReference = (text: string): string | null => {
  const m = text.match(/@(task-[a-z0-9]+)/)
  return m ? m[1] : null
}

export interface FastPathDecision {
  kind: 'fan-out' | 'slow' | 'stopped'
  taskId?: string
}

/**
 * Decide whether a message takes the Fast Path (straight to a Worker inbox) or
 * the Slow Path (Router model). An explicit @reference or a panel-selected task
 * resolves a target; anything unresolved goes to the Slow Path. A stopped target
 * is never delivered to.
 */
export function decideFastPath(
  text: string,
  selectedTaskId: string | undefined,
  store: TaskStore,
): FastPathDecision {
  const taskId = parseReference(text) ?? selectedTaskId
  if (!taskId) return { kind: 'slow' }
  const task: Task | undefined = store.getTask(taskId)
  // The reference/selection is still surfaced to the caller even when the Task
  // is not (yet) in this store instance, so a panel selection is never lost.
  if (!task) return { kind: 'slow', taskId }
  // Human stops are terminal; router stops are terminal too. Neither may be
  // delivered to (addInput would throw TaskTerminalError on a terminal Task).
  if (task.stoppedByHuman || task.state === 'stopped') {
    return { kind: 'stopped', taskId }
  }
  return { kind: 'fan-out', taskId }
}

export interface RouteItem {
  sourceRef: string
  kind: 'accept' | 'attach' | 'stop' | 'ignore'
  title?: string
  type?: string
  targetTaskId?: string
  routingNote?: string
  reason?: string
}

export interface RouteResult {
  sourceRef: string
  kind: RouteItem['kind']
  decision?: string
  taskId?: string
  reason: string
  refused?: boolean
}

/**
 * Apply one Router (Slow Path) decision. Invalid items return `refused: true`
 * instead of throwing, so a caller iterating a 1..20 batch is never aborted by
 * a single bad item. This function NEVER invokes the Router model itself — that
 * decision is `item`; Fast Path messages skip this entirely.
 */
export function routeDecision(item: RouteItem, store: TaskStore): RouteResult {
  const base = { sourceRef: item.sourceRef, kind: item.kind }
  // routingNote is routing background only, never implementation instructions;
  // keep it short so it cannot smuggle an expanded request.
  if (item.routingNote && item.routingNote.trim().split(/\s+/).length > 30) {
    return { ...base, reason: 'routingNote exceeds 30 words', refused: true }
  }
  switch (item.kind) {
    case 'accept': {
      const task = store.createTask(
        { text: item.title ?? item.reason ?? '', ref: item.sourceRef },
        item.type ?? 'general',
        item.routingNote,
      )
      return { ...base, decision: 'accepted', taskId: task.id, reason: item.reason ?? '' }
    }
    case 'attach': {
      const task = item.targetTaskId ? store.getTask(item.targetTaskId) : undefined
      if (!task) return { ...base, reason: 'attach target not found', refused: true }
      if (task.stoppedByHuman) return { ...base, reason: 'task stopped by human', refused: true }
      // `running -> running` is not whitelisted; `ready`/`failed`/`stopped` cannot
      // move to `running` and addInput refuses terminal Tasks. Guard so a valid
      // attach never throws and a bad target returns `refused` instead.
      if (task.state === 'ready' || task.state === 'failed' || task.state === 'stopped') {
        return { ...base, reason: 'attach target not attachable', refused: true }
      }
      if (task.state !== 'running') store.transition(task.id, 'running', 'router')
      store.addInput(task.id, 'fan-out', item.reason ?? '')
      return { ...base, decision: 'attached', taskId: task.id, reason: item.reason ?? '' }
    }
    case 'stop': {
      const task = item.targetTaskId ? store.getTask(item.targetTaskId) : undefined
      if (!task) return { ...base, reason: 'stop target not found', refused: true }
      // `stopped` is reachable from every non-terminal state; skip the
      // transition when already terminal so re-stopping is idempotent, never
      // throws, and a `blocked` report is never itself a stop reason.
      if (!store.isTerminal(task.id)) store.transition(task.id, 'stopped', 'router')
      return { ...base, decision: 'stopped', taskId: task.id, reason: item.reason ?? '' }
    }
    case 'ignore':
      store.upsertDisposition(item.sourceRef, 'ignore', undefined, item.reason)
      return { ...base, decision: 'ignored', reason: item.reason ?? '' }
  }
}

// One-shot dedup: a given (taskId, inputId) handback may be requeued only once
// per module instance. No cross-instance persistence by design (Task 8 re-routes
// the requeued message through Slow Path and must never reattach to this task).
const handedBack = new Set<string>()
export function handback(
  taskId: string,
  inputId: string,
  reason: string,
  store: TaskStore,
): { requeue: boolean } {
  const key = `${taskId}:${inputId}`
  if (handedBack.has(key)) return { requeue: false }
  handedBack.add(key)
  const input = store.getTask(taskId)?.inputs.find(i => i.id === inputId)
  if (!input) return { requeue: false }
  store.upsertDisposition(inputId, 'handback', taskId, reason)
  return { requeue: true }
}
