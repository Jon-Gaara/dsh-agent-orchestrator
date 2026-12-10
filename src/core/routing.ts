import type { TaskStore } from './store.ts'
import type { Input, Task } from '../types.ts'

/**
 * The `@task-…` reference in `text`, if it is a real mention.
 *
 * The boundary matters: without it `someone@task-abc` (an address) and a pasted
 * log line naming the task were both read as a routing instruction.
 *
 * @param text - the message.
 * @returns the Task id, or null when the text mentions none.
 */
export const parseReference = (text: string): string | null => {
  const m = text.match(/(?:^|[\s(\[{'"])@(task-[a-z0-9]+)/)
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
  /**
   * The canonical ORIGINAL REQUEST text (requirement expansion §6.3: the
   * Task's 「原始请求」 is the user's words, never the Router's summary).
   * `title` is accepted as its alias (both are refused when absent).
   */
  request?: string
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
export function routeDecision(item: RouteItem, store: TaskStore, routerSessionId?: string): RouteResult {
  // The Router MODEL authors these items, so a hallucinated or non-object entry
  // is realistic. Refuse it instead of throwing: the caller iterates a 1..20
  // batch and one bad item must never abort the others.
  if (item === null || typeof item !== 'object') {
    return { sourceRef: '', kind: 'ignore', reason: 'invalid item', refused: true }
  }
  // Normalized to strings on purpose: a model-authored item routinely omits a
  // field, and an `undefined` member invalidates the ENTIRE tool result under
  // DSH's lossless-JSON rule (the model then sees only "invalid output" and
  // never the refusal). An empty ref still fails the check below, so this
  // reports the refusal instead of hiding it.
  const base = {
    sourceRef: typeof item.sourceRef === 'string' ? item.sourceRef : '',
    kind: typeof item.kind === 'string' ? item.kind : 'ignore',
  }
  // The `sourceRef` is the idempotency key (IMPORTANT #10): two items that
  // omit it would collapse into ONE Task while both look accepted, so an
  // item without a non-empty ref is refused outright.
  if (typeof item.sourceRef !== 'string' || item.sourceRef.trim().length === 0) {
    return { ...base, reason: 'sourceRef is required for routing', refused: true }
  }
  // routingNote is routing background only, never implementation instructions;
  // keep it short so it cannot smuggle an expanded request.
  if (item.routingNote && item.routingNote.trim().split(/\s+/).length > 30) {
    return { ...base, reason: 'routingNote exceeds 30 words', refused: true }
  }
  switch (item.kind) {
    case 'accept': {
      // IMPORTANT #9: the Task's 「原始请求」 is the USER's words — a Router
      // that omits them gets a refusal, never a fallback to its own `reason`.
      const request = (typeof item.request === 'string' ? item.request : '')
        || (typeof item.title === 'string' ? item.title : '')
      if (!request.trim()) {
        return { ...base, reason: 'accept requires the original request (request/title)', refused: true }
      }
      const task = store.createTask(
        { text: request.trim(), ref: item.sourceRef },
        item.type ?? 'general',
        item.routingNote,
        routerSessionId,
      )
      return { ...base, decision: 'accepted', taskId: task.id, reason: item.reason ?? '' }
    }
    case 'attach': {
      const task = item.targetTaskId ? store.getTask(item.targetTaskId) : undefined
      if (!task) return { ...base, reason: 'attach target not found', refused: true }
      if (task.stoppedByHuman) return { ...base, reason: 'task stopped by human', refused: true }
      // `stopped` is the only terminal state and nothing leaves it. `ready` /
      // `failed` are finished but revivable: spec §8 「已结束且非人工停止的 Task
      // 恢复为 running」, which is also what `decideFastPath` assumes when it
      // returns `fan-out` for them. `running -> running` is not whitelisted, so
      // only transition when the state actually has to change.
      if (store.isTerminal(task.id)) {
        return { ...base, reason: 'attach target is terminal', refused: true }
      }
      if (task.state !== 'running') store.transition(task.id, 'running', 'router')
      // The INPUT is the user's message. Recording `reason` here meant the
      // Worker was handed the Router's justification ("clearly the same topic")
      // instead of what the person actually asked.
      const content = item.request ?? item.title ?? ''
      if (content.trim().length === 0) {
        return { ...base, reason: 'attach requires the original request text', refused: true }
      }
      store.addInput(task.id, 'fan-out', content)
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
    default:
      // An unrecognized kind must still produce a RouteResult (never `undefined`)
      // so the caller can read `.refused` / `.decision` without aborting.
      return { ...base, reason: 'unknown kind', refused: true }
  }
}

/**
 * Fast Path delivery: record the message as an Input on the target Task AND the
 * `fan-out` Disposition for its source message. `decideFastPath` stays a pure
 * classifier, so this is the single implementation site for the spec's
 * 「记 `disposition: fan-out`」 requirement (spec §8) — Task 8 calls it right
 * after a `kind: 'fan-out'` decision. It does NOT revive a Task; revival on
 * attach is `routeDecision`'s job.
 */
export function recordFanOut(
  sourceRef: string,
  taskId: string,
  content: string,
  store: TaskStore,
): Input {
  const input = store.addInput(taskId, 'fan-out', content)
  store.upsertDisposition(sourceRef, 'fan-out', taskId)
  return input
}

// One-shot dedup: a given (taskId, inputId) handback may be requeued only once
// per module instance. No cross-instance persistence by design (Task 8 re-routes
// the requeued message through Slow Path and must never reattach to this task).
// Bounded (MINOR): entries are keyed by taskId:inputId and the module only ever
// sees live tasks, so trimming the oldest entry keeps the set from growing
// without bound across a long-lived Host.
const handedBack = new Set<string>()
const HANDED_BACK_MAX = 10_000
const noteHandedBack = (key: string): void => {
  if (handedBack.size >= HANDED_BACK_MAX) {
    const oldest = handedBack.values().next().value
    if (oldest !== undefined) handedBack.delete(oldest)
  }
  handedBack.add(key)
}

export type HandbackResult = { requeue: true; originTaskId: string } | { requeue: false }

/**
 * `TaskStore.upsertDisposition` is keyed by `sourceRef`, so writing the origin
 * marker under the bare input id would clobber the `handback` row. The origin
 * marker therefore lives under a derived key that both readers and Task 8 share.
 */
export const handbackOriginKey = (inputId: string): string => `${inputId}:handback-origin`

/** Read the origin Task recorded for a handed-back input, if any. */
export function handbackOrigin(inputId: string, store: TaskStore): string | undefined {
  return store.listDispositions().find(d => d.sourceRef === handbackOriginKey(inputId))?.taskId
}

/**
 * Hand a Worker's Input back to the Slow Path. At most once per input.
 *
 * The requeued message travels under its own `sourceRef`, so the durable record
 * of where it came from lives on the INPUT id: a `handback` Disposition plus a
 * `handback-origin` marker naming the origin Task. Task 8 must treat the
 * returned `originTaskId` as a hard attach refusal, so the message can never be
 * routed straight back to the Task that rejected it (spec §8).
 */
export function handback(
  taskId: string,
  inputId: string,
  reason: string,
  store: TaskStore,
): HandbackResult {
  const key = `${taskId}:${inputId}`
  if (handedBack.has(key)) return { requeue: false }
  noteHandedBack(key)
  const input = store.getTask(taskId)?.inputs.find(i => i.id === inputId)
  if (!input) return { requeue: false }
  store.upsertDisposition(inputId, 'handback', taskId, reason)
  store.upsertDisposition(handbackOriginKey(inputId), 'handback-origin', taskId, reason)
  return { requeue: true, originTaskId: taskId }
}
