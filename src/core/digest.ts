/**
 * Focus / Quiet mode tier classification and per-Router persistent P1 digest
 * buffer (`digest-buffer-v1`).
 *
 * Strict classification invariants:
 * - P0 (immediate Router inject + immediate desktop notification):
 *   pending approvals, `waiting`/`blocked`/`failed`, or `ready` carrying
 *   `align.actionNeeded.required === true` or a non-empty `attention`.
 * - P1 (buffered during Quiet mode): remaining `ready` reports.
 * - Dedup contract: terminal `ReportRelay` dedup keys (`taskId:ready`) are
 *   ONLY committed AFTER aggregated digest delivery succeeds. Delivery failures
 *   preserve the persisted bucket and schedule backoff retries.
 */
import type { QuietConfig } from '../config.ts'
import type { PanelTask, Report, Task } from '../types.ts'
import { debugLog } from './debug.ts'
import { shortTitle, SHORT_TITLE_MAX } from './short-title.ts'
import type { InjectableKv } from './store-domain.ts'

export const DIGEST_BUFFER_KEY = 'digest-buffer-v1'
const DEFAULT_DIGEST_INTERVAL_MS = 1_800_000
const DIGEST_BACKOFF_MS = [5_000, 30_000, 120_000, 300_000] as const

export type InterruptionTier = 'P0' | 'P1' | 'none'

export interface DigestEntry {
  taskId: string
  title: string
  headline?: string
  summary: string
  rounds: number
  lastProducedAt: number
  firstQueuedAt: number
}

/** Strict P0/P1 classification for a Worker Report. */
export function classifyReportTier(report: Pick<Report, 'kind' | 'align' | 'attention'>): InterruptionTier {
  if (report.kind === 'progress') return 'none'
  if (report.kind === 'waiting' || report.kind === 'blocked' || report.kind === 'failed') return 'P0'
  if (report.kind === 'ready') {
    if (report.align?.actionNeeded?.required === true) return 'P0'
    if (typeof report.attention?.question === 'string' && report.attention.question.trim().length > 0) return 'P0'
    return 'P1'
  }
  return 'none'
}

/** Matching client-side P0 check for PanelTask snapshots (keeps Host & Client unified). */
export function isPanelTaskP0(
  task: Pick<PanelTask, 'state' | 'pendingApprovalTool' | 'pendingApprovals' | 'actionNeeded' | 'align' | 'attentionQuestion'>,
): boolean {
  if (task.state === 'stopped') return false
  if (task.pendingApprovalTool !== undefined || (task.pendingApprovals?.length ?? 0) > 0) return true
  if (task.state === 'waiting' || task.state === 'blocked' || task.state === 'failed') return true
  if (task.state === 'ready') {
    if (task.actionNeeded?.required === true || task.align?.actionNeeded?.required === true) return true
    if (typeof task.attentionQuestion === 'string' && task.attentionQuestion.trim().length > 0) return true
  }
  return false
}

function formatDigestNotice(entries: readonly DigestEntry[]): string {
  const lines = [
    `[Focus Digest] ${entries.length} task${entries.length === 1 ? '' : 's'} completed cleanly during Quiet mode:`,
  ]
  for (const entry of entries) {
    const label = entry.headline && entry.headline.length > 0
      ? entry.headline
      : (entry.summary.trim().slice(0, 140) || entry.title)
    const roundsTag = entry.rounds > 1 ? ` (×${entry.rounds})` : ''
    lines.push(`- ${entry.title} [\`${entry.taskId}\`]${roundsTag}: ${label}`)
  }
  lines.push('Use `router_read` on any taskId if you need full details.')
  return lines.join('\n')
}

export class DigestBuffer {
  private quietMode: boolean
  private readonly buckets = new Map<string, DigestEntry[]>()
  private readonly retryTimers = new Map<string, { cancel: () => void; attempts: number }>()
  private intervalStop: (() => void) | undefined
  private persistChain: Promise<void> = Promise.resolve()
  private disposed = false

  constructor(
    private readonly deps: {
      config?: QuietConfig
      kv?: InjectableKv
      isRouterActive: (sessionId: string) => boolean
      primaryRouterId: () => string
      inject: (sessionId: string, content: string) => Promise<void>
      markTerminalNotified: (taskId: string, kind: 'ready') => void
      scheduleTimer?: (fn: () => void, ms: number) => () => void
      scheduleInterval?: (fn: () => void, ms: number) => () => void
      onError?: (error: unknown) => void
    },
  ) {
    this.quietMode = deps.config?.defaultEnabled === true
  }

  async restore(): Promise<void> {
    const { kv, config } = this.deps
    if (kv !== undefined) {
      try {
        const raw = await kv.get(DIGEST_BUFFER_KEY)
        if (typeof raw === 'string') {
          const parsed = JSON.parse(raw) as {
            quietMode?: unknown
            buckets?: Record<string, unknown>
          }
          if (config?.persistState !== false && typeof parsed?.quietMode === 'boolean') {
            this.quietMode = parsed.quietMode
          }
          if (parsed?.buckets && typeof parsed.buckets === 'object') {
            this.buckets.clear()
            for (const [routerId, items] of Object.entries(parsed.buckets)) {
              if (!Array.isArray(items)) continue
              const valid = items.filter((item): item is DigestEntry =>
                item !== null
                && typeof item === 'object'
                && typeof (item as DigestEntry).taskId === 'string'
                && typeof (item as DigestEntry).summary === 'string'
                && typeof (item as DigestEntry).rounds === 'number'
                && typeof (item as DigestEntry).lastProducedAt === 'number',
              )
              if (valid.length > 0) this.buckets.set(routerId, valid)
            }
          }
        }
      } catch (error) {
        debugLog('digest: restore failed; starting fresh', { message: String(error) })
      }
    }
    this.syncInterval()
  }

  private persist(): Promise<void> {
    const kv = this.deps.kv
    if (kv === undefined) return Promise.resolve()
    const payload = JSON.stringify({
      ...(this.deps.config?.persistState !== false ? { quietMode: this.quietMode } : {}),
      buckets: Object.fromEntries(this.buckets),
    })
    this.persistChain = this.persistChain.then(async () => {
      try {
        await kv.set(DIGEST_BUFFER_KEY, payload)
      } catch (error) {
        debugLog('digest: persist failed', { message: String(error) })
        this.deps.onError?.(error)
      }
    })
    return this.persistChain
  }

  private syncInterval(): void {
    this.intervalStop?.()
    this.intervalStop = undefined
    if (this.disposed || !this.quietMode) return
    const intervalMs = this.deps.config?.digestIntervalMs ?? DEFAULT_DIGEST_INTERVAL_MS
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return
    const makeInterval = this.deps.scheduleInterval
      ?? ((fn: () => void, ms: number) => {
        const handle = setInterval(fn, ms)
        return () => clearInterval(handle)
      })
    this.intervalStop = makeInterval(() => {
      void this.flushAll()
    }, intervalMs)
  }

  isQuietMode(): boolean {
    return this.quietMode
  }

  pendingCountsByRouter(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const [routerId, entries] of this.buckets) {
      if (entries.length > 0) out[routerId] = entries.length
    }
    return out
  }

  get totalPending(): number {
    let total = 0
    for (const entries of this.buckets.values()) total += entries.length
    return total
  }

  /** Toggle Focus / Quiet mode; leaving Quiet mode flushes all buffered digests immediately. */
  async setQuietMode(enabled: boolean): Promise<{ quietMode: boolean; flushedTasks: number }> {
    const wasQuiet = this.quietMode
    this.quietMode = enabled
    this.syncInterval()
    await this.persist()
    if (wasQuiet && !enabled) {
      const res = await this.flushAll()
      return { quietMode: this.quietMode, flushedTasks: res.flushedTasks }
    }
    return { quietMode: this.quietMode, flushedTasks: 0 }
  }

  /** Buffer or merge a P1 `ready` completion into its owning Router's bucket. */
  async recordP1(task: Task, report: Report, targetRouterSessionId?: string, now = Date.now()): Promise<void> {
    const rawKey = targetRouterSessionId && targetRouterSessionId.length > 0
      ? targetRouterSessionId
      : (task.routerSessionId && task.routerSessionId.length > 0 ? task.routerSessionId : '')
    const bucket = this.buckets.get(rawKey) ?? []
    const existing = bucket.find((e) => e.taskId === task.id)
    if (existing !== undefined) {
      if (existing.lastProducedAt === report.producedAt) {
        return
      }
      existing.title = shortTitle(task.source.text, SHORT_TITLE_MAX, task.id)
      existing.headline = report.headline ?? report.align?.status ?? existing.headline
      existing.summary = report.summary
      existing.rounds += 1
      existing.lastProducedAt = report.producedAt
    } else {
      bucket.push({
        taskId: task.id,
        title: shortTitle(task.source.text, SHORT_TITLE_MAX, task.id),
        ...(report.headline || report.align?.status ? { headline: report.headline ?? report.align?.status } : {}),
        summary: report.summary,
        rounds: 1,
        lastProducedAt: report.producedAt,
        firstQueuedAt: now,
      })
      this.buckets.set(rawKey, bucket)
    }
    await this.persist()
  }

  /** Remove any buffered P1 entry for a task that was stopped or revived. */
  async removeTask(taskId: string): Promise<void> {
    let changed = false
    for (const [routerId, bucket] of [...this.buckets]) {
      const filtered = bucket.filter((e) => e.taskId !== taskId)
      if (filtered.length !== bucket.length) {
        changed = true
        if (filtered.length === 0) this.buckets.delete(routerId)
        else this.buckets.set(routerId, filtered)
      }
    }
    if (changed) await this.persist()
  }

  private scheduleRetry(routerKey: string): void {
    if (this.disposed) return
    const existing = this.retryTimers.get(routerKey)
    if (existing !== undefined) return
    const schedule = this.deps.scheduleTimer
    if (typeof schedule !== 'function') return
    const attempts = 0
    const arm = (attempt: number): void => {
      const delay = DIGEST_BACKOFF_MS[Math.min(attempt, DIGEST_BACKOFF_MS.length - 1)]!
      const cancel = schedule(() => {
        this.retryTimers.delete(routerKey)
        void this.flushBucketKey(routerKey, attempt + 1)
      }, delay)
      this.retryTimers.set(routerKey, { cancel, attempts: attempt })
    }
    arm(attempts)
  }

  private async flushBucketKey(bucketKey: string, attempt = 0): Promise<number> {
    const entries = this.buckets.get(bucketKey)
    if (entries === undefined || entries.length === 0) return 0

    const targetRouter = bucketKey.length > 0 ? bucketKey : this.deps.primaryRouterId()
    if (!targetRouter || !this.deps.isRouterActive(targetRouter)) {
      return 0
    }

    const snapshot = [...entries]
    const notice = formatDigestNotice(snapshot)
    try {
      await this.deps.inject(targetRouter, notice)
    } catch (error) {
      debugLog('digest: flush inject failed (preserving bucket)', {
        bucketKey,
        targetRouter,
        count: snapshot.length,
        attempt,
        message: String(error),
      })
      this.deps.onError?.(error)
      this.scheduleRetry(bucketKey)
      return -1
    }

    // Commit terminal dedup ONLY AFTER aggregated delivery succeeds, then drop
    // only the snapshot entries we actually delivered (preserving newer entries if arrived mid-flight).
    for (const entry of snapshot) {
      this.deps.markTerminalNotified(entry.taskId, 'ready')
    }
    const current = this.buckets.get(bucketKey)
    if (current !== undefined) {
      const deliveredTimes = new Map(snapshot.map((e) => [e.taskId, e.lastProducedAt]))
      const remaining = current.filter((e) => deliveredTimes.get(e.taskId) !== e.lastProducedAt)
      if (remaining.length === 0) this.buckets.delete(bucketKey)
      else this.buckets.set(bucketKey, remaining)
    }
    const timer = this.retryTimers.get(bucketKey)
    if (timer !== undefined) {
      timer.cancel()
      this.retryTimers.delete(bucketKey)
    }
    await this.persist()
    return snapshot.length
  }

  /** Flush buffered digest entries belonging to one Router (plus unbound `''` entries). */
  async flushForRouter(routerSessionId: string): Promise<number> {
    if (!routerSessionId || !this.deps.isRouterActive(routerSessionId)) return 0
    let count = 0
    const specific = await this.flushBucketKey(routerSessionId)
    if (specific > 0) count += specific
    const unbound = await this.flushBucketKey('')
    if (unbound > 0) count += unbound
    return count
  }

  /** Flush all router buckets whose target Routers are currently active. */
  async flushAll(routerSessionId?: string): Promise<{ flushedRouters: number; flushedTasks: number; failedRouters: number }> {
    if (routerSessionId !== undefined && routerSessionId.length > 0) {
      const n = await this.flushForRouter(routerSessionId)
      return { flushedRouters: n > 0 ? 1 : 0, flushedTasks: Math.max(0, n), failedRouters: n < 0 ? 1 : 0 }
    }
    let flushedRouters = 0
    let flushedTasks = 0
    let failedRouters = 0
    for (const key of [...this.buckets.keys()]) {
      const res = await this.flushBucketKey(key)
      if (res > 0) {
        flushedRouters++
        flushedTasks += res
      } else if (res < 0) {
        failedRouters++
      }
    }
    return { flushedRouters, flushedTasks, failedRouters }
  }

  dispose(): void {
    this.disposed = true
    this.intervalStop?.()
    this.intervalStop = undefined
    for (const entry of this.retryTimers.values()) {
      try { entry.cancel() } catch { /* ignore */ }
    }
    this.retryTimers.clear()
  }
}
