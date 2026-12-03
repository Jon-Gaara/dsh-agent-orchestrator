import { describe, it, expect, vi } from 'vitest'
import { ReportRelay } from '../src/host/report-relay.ts'
import { TaskStore } from '../src/core/store.ts'
import type { Report, ReportKind } from '../src/types.ts'

/**
 * Relay delivery must survive a transient failure.
 *
 * Two real situations produce one: the Router session is not identified yet
 * (it is learned at `agent/created`, after a Worker can already be reporting),
 * and the injection itself fails. The report is ALREADY durable in the store —
 * losing the notification silently means the Router never learns the Task
 * finished, while the Task looks complete in the panel. And a thrown delivery
 * error would fail the Worker's `worker_report` tool for a write that actually
 * succeeded, inviting a retry that duplicates it.
 *
 * So: the write is authoritative, the delivery is retried with backoff, and the
 * caller is never failed by a delivery problem.
 */
const makeHarness = (opts: { routerId?: string; delays?: number[]; maxAttempts?: number } = {}) => {
  const store = new TaskStore()
  // Typed loosely on purpose: the relay calls it with (sessionId, message)
  // and the assertions read the call arguments.
  const inject = vi.fn(async (..._args: unknown[]) => {})
  const complete = vi.fn()
  let routerId = opts.routerId ?? 'router-1'
  /** Scheduled retries, in order; the tests fire them by hand. */
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean; fired: boolean }> = []
  const schedule = (fn: () => void, ms: number): (() => void) => {
    const entry = { fn, ms, cancelled: false, fired: false }
    timers.push(entry)
    return () => { entry.cancelled = true }
  }
  const onError = vi.fn()
  const onGiveUp = vi.fn()

  const relay = new ReportRelay(
    store,
    { inject } as never,
    () => routerId,
    { complete } as never,
    {
      enabled: true,
      delaysMs: opts.delays ?? [1_000, 5_000, 30_000, 300_000],
      maxAttempts: opts.maxAttempts ?? 10,
      schedule,
      onError,
      onGiveUp,
    },
  )

  const report = (kind: ReportKind, producedAt = 1): Report => ({ kind, summary: `${kind} report`, producedAt })

  /** Fire the oldest live timer (a retry becoming due). */
  const fireNextTimer = async (): Promise<void> => {
    const live = timers.filter((t) => !t.cancelled && !t.fired)
    expect(live.length, 'a retry should be scheduled').toBeGreaterThan(0)
    // A fired one-shot timer is no longer live.
    live[0].fired = true
    live[0].fn()
    // Let the async delivery settle.
    await Promise.resolve()
    await Promise.resolve()
  }

  return {
    store, inject, complete, schedule, timers, onError, onGiveUp, relay, report,
    setRouterId: (id: string) => { routerId = id },
    liveTimers: () => timers.filter((t) => !t.cancelled && !t.fired),
    fireNextTimer,
  }
}

describe('ReportRelay: delivery backoff', () => {
  it('does not fail the caller when delivery throws, and schedules a retry', async () => {
    const h = makeHarness()
    const task = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    h.inject.mockRejectedValueOnce(new Error('bridge down'))

    // The Worker's report must not fail because the transport hiccuped: the
    // report IS recorded, so the tool call succeeded.
    await expect(h.relay.submit(task.id, h.report('ready'))).resolves.toBeUndefined()

    expect(h.store.getTask(task.id)!.latestReport?.kind).toBe('ready')
    expect(h.onError).toHaveBeenCalled()
    expect(h.liveTimers()).toHaveLength(1)
    expect(h.liveTimers()[0].ms).toBe(1_000)
  })

  it('delivers on the retry and stops retrying', async () => {
    const h = makeHarness()
    const task = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    h.inject.mockRejectedValueOnce(new Error('bridge down'))
    await h.relay.submit(task.id, h.report('ready'))

    await h.fireNextTimer()

    // One failed attempt + one successful retry.
    expect(h.inject).toHaveBeenCalledTimes(2)
    expect(h.liveTimers()).toHaveLength(0)
  })

  it('walks the configured backoff before giving up', async () => {
    const h = makeHarness({ delays: [100, 200], maxAttempts: 3 })
    const task = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    h.inject.mockRejectedValue(new Error('always down'))

    await h.relay.submit(task.id, h.report('failed'))
    const delays: number[] = []
    for (let i = 0; i < 3; i++) {
      const live = h.liveTimers()
      if (live.length === 0) break
      delays.push(live[0].ms)
      await h.fireNextTimer()
    }

    // The configured ladder, in order, then it stops asking for more.
    expect(delays.slice(0, 2)).toEqual([100, 200])
    expect(h.onGiveUp).toHaveBeenCalledTimes(1)
    expect(h.liveTimers()).toHaveLength(0)
  })

  it('defers while the Router session is unknown, then delivers on flush', async () => {
    const h = makeHarness({ routerId: '' })
    const task = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')

    await h.relay.submit(task.id, h.report('ready'))

    // Nothing to inject into yet, and the report is still recorded.
    expect(h.inject).not.toHaveBeenCalled()
    expect(h.store.getTask(task.id)!.latestReport?.kind).toBe('ready')

    // The Router is identified: the deferred terminal notification goes out.
    h.setRouterId('router-9')
    h.relay.flushPending()
    await Promise.resolve()
    await Promise.resolve()

    expect(h.inject).toHaveBeenCalledTimes(1)
    expect(h.inject.mock.calls[0][0]).toBe('router-9')
  })

  it('never delivers two terminal notifications for the same task and kind, even across retries', async () => {
    const h = makeHarness()
    const task = h.store.createTask({ text: 'a', ref: 'r1' }, 'general')
    h.inject.mockRejectedValueOnce(new Error('bridge down'))
    await h.relay.submit(task.id, h.report('ready'))

    // A second identical terminal report while the retry is pending.
    await h.relay.submit(task.id, h.report('ready'))
    await h.fireNextTimer()
    await h.relay.submit(task.id, h.report('ready', 9))

    // Exactly one successful delivery — the milestone is announced ONCE.
    const delivered = h.inject.mock.calls.length - 1 // minus the failed attempt
    expect(delivered).toBe(1)
  })

  it('keeps the previous behaviour when retry is disabled', async () => {
    const store = new TaskStore()
    const inject = vi.fn(async () => { throw new Error('bridge down') })
    const relay = new ReportRelay(
      store,
      { inject } as never,
      () => 'router-1',
      { complete: vi.fn() } as never,
      { enabled: false, delaysMs: [1], maxAttempts: 1 },
    )
    const task = store.createTask({ text: 'a', ref: 'r1' }, 'general')

    // Disabled means "do exactly what it did before": the delivery error is the
    // caller's to handle, and nothing is scheduled.
    await expect(relay.submit(task.id, { kind: 'ready', summary: 'x', producedAt: 1 })).rejects.toThrow('bridge down')
  })
})