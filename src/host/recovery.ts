/**
 * What the plugin does when it starts: reconcile the Task store with reality.
 *
 * Two passes, deliberately separate:
 *
 * 1. **Relink.** A restart between "create the Worker session" and "record its id
 *    on the Task" leaves a Task with no session link — the transcript exists but
 *    nothing points at it. The sessions can be matched back by name and cwd.
 *
 * 2. **Reconcile.** Anything still `running` whose Worker session cannot be
 *    confirmed alive is moved to `blocked`, so the panel shows it instead of an
 *    arrow that will never move. No resume, no replay: the spec's simple version.
 */
import { join } from 'node:path'
import type { TaskStore } from '../core/store.ts'
import { matchTaskFromSessionHeader, readSessionTitle } from './session-index.ts'
import { debugLog } from '../core/debug.ts'

/** A Worker session the Host can still answer for. */
interface SessionBridge {
  resolveAgent: (sessionId: string) => Promise<unknown>
  cancel?: (sessionId: string) => void
  sessionCwd?: (sessionId: string) => Promise<string | undefined>
}

/** What recovery reaches outside itself. */
export interface RecoveryDeps {
  /** The plugin context, for `sessionPersistence`. */
  ctx: unknown
  store: TaskStore
  bridge: SessionBridge
  /** Rebuild persisted review session mappings and reconcile interrupted reviews. */
  reviewManager?: {
    restoreSession: (
      sessionId: string,
      taskId: string,
      runId: string,
      roots?: { taskDir?: string; workspaceRoot?: string },
    ) => void
  }
  /** Report a failure that should reach the Host console. */
  onError: (error: unknown) => void
}

/** The session list slice this module reads. */
interface PersistenceList {
  list?: () => Promise<readonly {
    header?: { id?: unknown; cwd?: unknown; createdAt?: unknown; title?: unknown }
  }[]>
}

/**
 * Attach stored Worker sessions to the Tasks that lost their link.
 *
 * A Task may have been retried, so several sessions can match it; the NEWEST is
 * the live attempt.
 *
 * @param deps - what recovery needs.
 * @returns how many Tasks were repaired.
 */
const relinkWorkerSessions = async (deps: RecoveryDeps): Promise<number> => {
  const { ctx, store, onError } = deps
  const persistence = (ctx as unknown as { sessionPersistence?: PersistenceList }).sessionPersistence
  if (typeof persistence?.list !== 'function') return 0

  const byTask = new Map<string, { sessionId: string; createdAt: number }>()
  // Tasks with no session link, for the title fallback below.
  const unlinked = store.listTasks().filter(
    (t) => t.assignments.length > 0 && t.assignments[0]?.workerSessionId === undefined,
  )
  try {
    for (const snapshot of await persistence.list()) {
      const header = snapshot?.header
      const id = String(header?.id ?? '')
      const cwd = header?.cwd
      if (id.length === 0 || typeof cwd !== 'string') continue
      const match = matchTaskFromSessionHeader(header, unlinked, readSessionTitle(ctx, header))
      if (match === undefined) continue
      const createdAt = typeof header?.createdAt === 'number' ? header.createdAt : 0
      const known = byTask.get(match)
      if (known === undefined || createdAt > known.createdAt) {
        byTask.set(match, { sessionId: id, createdAt })
      }
    }
  } catch (error) {
    onError(error)
    return 0
  }

  let repaired = 0
  for (const task of store.listTasks()) {
    if (task.assignments[0]?.workerSessionId !== undefined) continue
    const found = byTask.get(task.id)
    if (found === undefined) continue
    try {
      if (store.relinkWorkerSession(task.id, found.sessionId)) repaired++
    } catch (error) {
      onError(error)
    }
  }
  if (repaired > 0) debugLog('recovery: relinked worker sessions', { repaired })
  return repaired
}

/**
 * Reconcile the store with the Host: relink, then block what cannot be confirmed.
 *
 * @param deps - what recovery needs.
 */
export const recoverOnStartup = async (deps: RecoveryDeps): Promise<void> => {
  const { store, bridge, onError } = deps
  await relinkWorkerSessions(deps)

  for (const task of store.listTasks()) {
    if (task.state !== 'running') continue
    const sessionId = task.assignments[0]?.workerSessionId
    let alive = false
    if (sessionId) {
      try {
        await bridge.resolveAgent(sessionId)
        alive = true
      } catch {
        alive = false
      }
    }
    if (alive) continue
    // Two different situations, and reporting them the same way is how a Task that
    // never launched looked identical to one whose session went away.
    const reason = sessionId === undefined
      ? 'launch never completed: this task owns no worker session'
      : 'its worker session no longer exists'
    try {
      store.transition(task.id, 'blocked', 'host', reason)
    } catch {
      // A Task stopped mid-reconcile (叫停优先) is already terminal; leaving it
      // alone is correct and must not abort the recovery loop.
    }
  }

  // Rebuild `reviewSessions` from persisted `task.review` (including read-only
  // roots so resumed sessions retain dual-root instructions) and reconcile all
  // interrupted `pending`/`running` reviews to `cancelled` so no unslotted
  // background review survives a restart/reload outside `WorkerSlots`.
  const persistence = (deps.ctx as unknown as {
    sessionPersistence?: {
      list?: () => Promise<readonly { header?: { id?: unknown; cwd?: unknown } }[]>
      stat?: (id: string) => Promise<{ header?: { cwd?: unknown } } | undefined>
    }
  }).sessionPersistence
  const resolveRootsForReview = async (
    taskId: string,
    reviewSessionId: string | undefined,
    routerSessionId: string | undefined,
  ): Promise<{ taskDir?: string; workspaceRoot?: string } | undefined> => {
    let workspaceRoot: string | undefined
    if (reviewSessionId !== undefined && typeof persistence?.stat === 'function') {
      try {
        const stat = await persistence.stat(reviewSessionId)
        if (typeof stat?.header?.cwd === 'string' && stat.header.cwd.length > 0) {
          workspaceRoot = stat.header.cwd
        }
      } catch { /* ignore */ }
    }
    if (workspaceRoot === undefined && routerSessionId && typeof bridge.sessionCwd === 'function') {
      try {
        workspaceRoot = await bridge.sessionCwd(routerSessionId)
      } catch (error) {
        onError(error)
      }
    }
    if (workspaceRoot === undefined) {
      const wd = (deps.ctx as {
        get?: (n: string) => unknown
        workingDirectory?: { defaultDirectory?: unknown }
      } | undefined)
      const dirService = (typeof wd?.get === 'function' ? wd.get('workingDirectory') : wd?.workingDirectory) as
        | { defaultDirectory?: unknown }
        | undefined
      if (typeof dirService?.defaultDirectory === 'string' && dirService.defaultDirectory.trim().length > 0) {
        workspaceRoot = dirService.defaultDirectory
      }
    }
    if (workspaceRoot === undefined) return undefined
    return { workspaceRoot, taskDir: join(workspaceRoot, 'tasks', taskId) }
  }

  for (const task of store.listTasks()) {
    const review = task.review
    if (review === undefined) continue
    if (review.reviewSessionId !== undefined && review.reviewSessionId.length > 0) {
      const roots = await resolveRootsForReview(task.id, review.reviewSessionId, task.routerSessionId)
      deps.reviewManager?.restoreSession(review.reviewSessionId, task.id, review.runId, roots)
    }
    if (review.state === 'pending') {
      try {
        store.setReview(task.id, {
          ...review,
          state: 'cancelled',
          error: 'queued review cancelled on restart',
        })
      } catch (error) {
        onError(error)
      }
      continue
    }
    if (review.state !== 'running') continue
    if (review.reviewSessionId !== undefined && review.reviewSessionId.length > 0) {
      try {
        await bridge.resolveAgent(review.reviewSessionId)
        bridge.cancel?.(review.reviewSessionId)
      } catch {
        // Session is already gone; still mark cancelled below.
      }
    }
    const reason = review.reviewSessionId === undefined
      ? 'review launch never completed: no review session recorded'
      : 'review cancelled on restart'
    try {
      store.setReview(task.id, {
        ...review,
        state: 'cancelled',
        error: reason,
      })
    } catch (error) {
      onError(error)
    }
  }
}
