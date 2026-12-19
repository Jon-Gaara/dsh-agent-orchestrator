/**
 * WorkerSlots — the concurrency limiter for dispatched Worker sessions.
 *
 * Standalone on purpose: it holds no TaskStore reference, no persistence and no
 * events. Callers (WorkerManager / router tools) own the lifecycle and call
 * `release()` when a Worker session ends.
 *
 * Rules:
 * - `launch` may occupy at most `maxWorkers` normal slots.
 * - `human` (a human message or a status request) occupies a normal slot while
 *   one is free, and otherwise may take exactly ONE extra slot beyond
 *   `maxWorkers`. A second human acquisition beyond that is refused. Wired at
 *   the Fast Path: a message that was ROUTED by a human (an explicit
 *   `@task-…` reference or a panel selection) acquires a `human` slot, so it
 *   is never starved behind a full pool of Worker sessions.
 * - Queued tasks preserve creation order and are de-duplicated; wakes are
 *   collected separately and drain FIRST (wakes have priority over fresh
 *   launches). An id that is BOTH queued and woken is drained once.
 * - `release()` returns the human-extra slot first, then a normal slot.
 */

export type SlotKind = 'launch' | 'human'

/** At most one human request may run past `maxWorkers`. */
const HUMAN_EXTRA_SLOTS = 1

export class WorkerSlots {
  private running = 0
  private humanExtra = 0
  private queue: string[] = []
  private wakes: string[] = []

  constructor(private readonly maxWorkers: number) {}

  /**
   * Take a slot, reporting WHICH one was taken.
   *
   * The kind matters to the caller: `release` must return the same pool it
   * borrowed from. The old release-implicitly returned the extra slot first,
   * so when a human delivery took a NORMAL slot (the pool had room) and a
   * Worker then finished, the normal slot was never returned and `maxWorkers`
   * stayed one lower for the rest of the run.
   *
   * @param kind - `launch` for a Task, `human` for a human-delivery borrow.
   * @returns the taken slot kind, or false when the pool refuses.
   */
  tryAcquire(kind: SlotKind): 'normal' | 'human' | false {
    // A free normal slot is taken first, whatever the kind: a human request only
    // needs the extra slot when the pool is already full.
    if (this.running < this.maxWorkers) {
      this.running++
      return 'normal'
    }
    if (kind === 'human' && this.humanExtra < HUMAN_EXTRA_SLOTS) {
      this.humanExtra++
      return 'human'
    }
    return false
  }

  /**
   * Return a slot to the pool it came from.
   *
   * @param kind - the value `tryAcquire` reported for this borrow.
   */
  release(kind: 'normal' | 'human' = 'normal'): void {
    if (kind === 'human') {
      if (this.humanExtra > 0) { this.humanExtra--; return }
      // Defensive: a caller that says `human` without holding one must not
      // corrupt the normal count.
      return
    }
    if (this.running > 0) this.running--
  }

  enqueue(taskId: string): void {
    if (!this.queue.includes(taskId)) this.queue.push(taskId)
  }

  enqueueWake(taskId: string): void {
    if (!this.wakes.includes(taskId)) this.wakes.push(taskId)
  }

  /** Remove a Task from both launch and wake queues (idempotent). */
  remove(taskId: string): void {
    this.queue = this.queue.filter(id => id !== taskId)
    this.wakes = this.wakes.filter(id => id !== taskId)
  }

  /** Queue length plus wake length — every task waiting to be started. */
  pendingCount(): number {
    // A task can be BOTH queued (a launch that found the pool full) and woken
    // (a Fast Path follow-up to that queued task). It is one task either way —
    // count each id once, wakes first (drain order).
    const queuedOnly = this.queue.filter(id => !this.wakes.includes(id))
    return this.wakes.length + queuedOnly.length
  }

  runningCount(): number {
    return this.running
  }

  /** Wakes first, then the queue (minus ids already woken), in order. */
  drain(): string[] {
    const queuedOnly = this.queue.filter(id => !this.wakes.includes(id))
    const out = [...this.wakes, ...queuedOnly]
    this.wakes = []
    this.queue = []
    return out
  }
}
