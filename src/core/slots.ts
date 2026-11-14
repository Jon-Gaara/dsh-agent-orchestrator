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
 *   `maxWorkers`. A second human acquisition beyond that is refused.
 * - Queued tasks preserve creation order and are de-duplicated; wakes are
 *   collected separately and drain FIRST (wakes have priority over fresh
 *   launches).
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

  tryAcquire(kind: SlotKind): boolean {
    // A free normal slot is taken first, whatever the kind: a human request only
    // needs the extra slot when the pool is already full.
    if (this.running < this.maxWorkers) {
      this.running++
      return true
    }
    if (kind === 'human' && this.humanExtra < HUMAN_EXTRA_SLOTS) {
      this.humanExtra++
      return true
    }
    return false
  }

  release(): void {
    if (this.humanExtra > 0) this.humanExtra--
    else if (this.running > 0) this.running--
  }

  enqueue(taskId: string): void {
    if (!this.queue.includes(taskId)) this.queue.push(taskId)
  }

  enqueueWake(taskId: string): void {
    if (!this.wakes.includes(taskId)) this.wakes.push(taskId)
  }

  /** Queue length plus wake length — every task waiting to be started. */
  pendingCount(): number {
    return this.queue.length + this.wakes.length
  }

  runningCount(): number {
    return this.running
  }

  /** Wakes first, then the queue, in order. Clears both lists. */
  drain(): string[] {
    const out = [...this.wakes, ...this.queue]
    this.wakes = []
    this.queue = []
    return out
  }
}
