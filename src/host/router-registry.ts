/**
 * Which Router sessions are live, and which Task each of them is targeting.
 *
 * The plugin used to keep two single values on `Runtime`:
 * `routerSessionId` (the FIRST router-preset session ever seen) and
 * `selectedTaskId` (one global follow-up target). Both assumed exactly one
 * Router, which is not how DSH is used: a person can have two workspaces open,
 * each with its own Router conversation. The second one registered, replied and
 * routed nothing, because every lookup answered with the first.
 *
 * This class replaces both:
 *
 * - membership is a SET, and a Router may come and go (`unregister` on dispose
 *   or on a preset switch) without losing the Tasks it already owns — a Task
 *   keeps its `routerSessionId` in the store, which is the durable truth;
 * - the follow-up target is stored PER Router, so selecting a Task in one
 *   conversation cannot arm the Fast Path of another.
 *
 * `lastActiveId` exists for one job: old Tasks carry no `routerSessionId`, and
 * something has to decide where their reports go. Newest-acted Router is the
 * best available guess, and it is confined to `resolveTargetRouter`.
 */
import type { Task } from '../types.ts'

export class RouterRegistry {
  /** Live router-preset sessions, in registration order. */
  private readonly active = new Set<string>()
  /** The most recently registered/acted Router, for Tasks that predate the field. */
  private lastActive: string | undefined
  /** routerSessionId → the Task that Router has armed for the Fast Path. */
  private readonly selected = new Map<string, string>()

  /**
   * Register a live Router.
   *
   * @param sessionId - the router-preset session.
   * @returns true when this is a NEW registration, so the caller can flush the
   *   backlog addressed to it exactly once.
   */
  register(sessionId: string): boolean {
    if (sessionId.length === 0) return false
    this.lastActive = sessionId
    const fresh = !this.active.has(sessionId)
    this.active.add(sessionId)
    // Migrate any pre-registration target from the unbound `''` slot to the
    // first Router so later Routers don't inherit it and clearing works cleanly.
    if (this.selected.has('') && !this.selected.has(sessionId)) {
      this.selected.set(sessionId, this.selected.get('')!)
      this.selected.delete('')
    }
    return fresh
  }

  /**
   * Stop treating a session as a live Router.
   *
   * Called when the Agent is disposed or its preset switches away. The Tasks it
   * owns are untouched: their reports queue until it returns.
   *
   * @param sessionId - the session to unregister.
   */
  unregister(sessionId: string): void {
    this.active.delete(sessionId)
    this.selected.delete(sessionId)
    if (this.lastActive !== sessionId) return
    // `lastActive` must not point at a dead session — but falling straight to
    // undefined was wrong while ANOTHER Router is still live: its Tasks then
    // resolved to '' and their reports had nowhere to go. Fall back to the last
    // remaining registered Router.
    const remaining = [...this.active]
    this.lastActive = remaining.length > 0 ? remaining[remaining.length - 1] : undefined
  }

  /** Whether this session is a registered Router (used for tool authorisation). */
  isRouter(sessionId: string): boolean {
    return this.active.has(sessionId)
  }

  /** Any Router at all? Diagnostics and the slow-path bail-out use this. */
  hasActiveRouter(): boolean {
    return this.active.size > 0
  }

  /** Snapshot of all currently active Router session ids. */
  listActiveRouters(): string[] {
    return [...this.active]
  }

  /** The most recently registered Router (compatibility for old call sites). */
  primaryRouterId(): string {
    return this.lastActive ?? ''
  }

  /**
   * Remember that a Router did something, so it wins the `lastActive` tie-break
   * for Tasks with no `routerSessionId` of their own.
   *
   * @param sessionId - the Router that acted.
   */
  touch(sessionId: string): void {
    if (this.active.has(sessionId)) this.lastActive = sessionId
  }

  /**
   * Where a Task's reports should go.
   *
   * @param task - the Task, if one is in scope.
   * @returns the Task's own Router; else the last active one; else ''.
   */
  resolveTargetRouter(task?: Pick<Task, 'routerSessionId'>): string {
    const own = task?.routerSessionId
    if (typeof own === 'string' && own.length > 0) return own
    return this.lastActive ?? ''
  }

  /**
   * Arm (or clear) one Router's Fast Path target.
   *
   * @param taskId - the Task, or undefined to clear.
   * @param routerSessionId - which Router; defaults to the last active one.
   */
  setSelectedTarget(taskId: string | undefined, routerSessionId?: string): void {
    // '' is a legitimate key: the panel can arm a target BEFORE any Router has
    // registered (the selection is Host state, not Router state), and it must
    // survive until a Router exists to consume it.
    const router = routerSessionId ?? this.lastActive ?? ''
    if (taskId === undefined) {
      this.selected.delete(router)
      if (routerSessionId === undefined || router === this.lastActive) {
        this.selected.delete('')
      }
    } else {
      this.selected.set(router, taskId)
    }
  }

  /** The Task one Router has armed, if any. */
  getSelectedTarget(routerSessionId: string): string | undefined {
    // A target armed before any Router registered lives under ''.
    return this.selected.get(routerSessionId) ?? this.selected.get('')
  }

  /**
   * Drop a Task from every Router that had it armed.
   *
   * Called when a Task is stopped or removed: a selection pointing at a dead
   * Task would make the panel highlight a row that no longer exists.
   *
   * @param taskId - the Task to forget.
   */
  /**
   * Clear any Router whose armed target is this Task.
   *
   * Clearing used to mean "clear the most recently registered Router", which is
   * the wrong one whenever the panel acts on a Task that belongs to another. The
   * Task is the thing the person clicked, so it is the thing to match on.
   *
   * @param taskId - the Task to disarm everywhere.
   * @returns true when at least one Router had it armed.
   */
  clearSelectedTask(taskId: string): boolean {
    let cleared = false
    for (const [router, selected] of this.selected) {
      if (selected !== taskId) continue
      this.selected.delete(router)
      cleared = true
    }
    return cleared
  }

  /** Whether any Router has this Task armed. */
  isSelected(taskId: string): boolean {
    for (const selected of this.selected.values()) {
      if (selected === taskId) return true
    }
    return false
  }

  clearSelectedTaskIfMatches(taskId: string): void {
    for (const [router, selected] of this.selected) {
      if (selected === taskId) this.selected.delete(router)
    }
  }

  /** Every armed target, as `routerSessionId → taskId` (for the panel). */
  snapshotSelectedTargets(): Record<string, string> {
    return Object.fromEntries(this.selected)
  }
}