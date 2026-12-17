/**
 * The shared feed's state machine: loading vs offline, failure propagation,
 * one-request-at-a-time, and the panel's poll cadence.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  getTaskFeed,
  getTaskFeedState,
  refreshTaskFeed,
  setTaskFeedLoader,
  subscribeTaskFeed,
} from '../src/client/task-feed.ts'
import type { PanelSnapshot } from '../src/types.ts'

const snap = (): PanelSnapshot => ({ running: 0, maxWorkers: 3, queued: 0, needsHuman: 0, tasks: [] })
const flush = async (): Promise<void> => { await Promise.resolve(); await Promise.resolve() }

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  setTaskFeedLoader(undefined, undefined)
  vi.useRealTimers()
})

describe('task feed', () => {
  it('starts loading, not offline, and reports offline only after a failed pull', async () => {
    setTaskFeedLoader(async () => null, 0)
    expect(getTaskFeedState()).toEqual({ snapshot: null, offline: false, settled: false })
    const unsub = subscribeTaskFeed(() => {})
    cleanups.push(unsub)
    await vi.waitFor(() => { expect(getTaskFeedState().settled).toBe(true) })
    expect(getTaskFeedState().offline).toBe(true)
  })

  it('publishes a success and transitions back to offline when a later pull fails', async () => {
    let mode: 'ok' | 'null' = 'ok'
    setTaskFeedLoader(async () => (mode === 'ok' ? snap() : null), 0)
    const seen: boolean[] = []
    const unsub = subscribeTaskFeed(() => { seen.push(getTaskFeedState().offline) })
    cleanups.push(unsub)
    await vi.waitFor(() => { expect(getTaskFeed()).not.toBeNull() })
    expect(getTaskFeedState()).toEqual({ snapshot: getTaskFeed(), offline: false, settled: true })

    mode = 'null'
    refreshTaskFeed()
    await vi.waitFor(() => { expect(getTaskFeedState().offline).toBe(true) })
    // Subscribers were notified so the panel can show the offline state.
    expect(seen).toContain(true)
    // The last good snapshot is kept for badges (the panel checks `offline`).
    expect(getTaskFeed()).not.toBeNull()
  })

  it('keeps one request in flight and runs a queued refresh afterwards', async () => {
    let release: ((value: PanelSnapshot | null) => void) | undefined
    let calls = 0
    const loader = vi.fn(() => {
      calls++
      if (calls === 1) return new Promise<PanelSnapshot | null>((resolve) => { release = resolve })
      return Promise.resolve(snap())
    })
    setTaskFeedLoader(loader, 0)
    const unsub = subscribeTaskFeed(() => {})
    cleanups.push(unsub)
    await flush()
    expect(loader).toHaveBeenCalledTimes(1)
    refreshTaskFeed()
    refreshTaskFeed()
    expect(loader).toHaveBeenCalledTimes(1)
    release?.(snap())
    await vi.waitFor(() => { expect(loader).toHaveBeenCalledTimes(2) })
  })

  it('pollMs 0 disables the timer while still pulling once on subscribe', async () => {
    vi.useFakeTimers()
    const loader = vi.fn(async () => snap())
    setTaskFeedLoader(loader, 0)
    const unsub = subscribeTaskFeed(() => {})
    cleanups.push(unsub)
    await vi.advanceTimersByTimeAsync(0)
    expect(loader).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5000)
    expect(loader).toHaveBeenCalledTimes(1)
  })

  it('honours the configured cadence (2 s default in the container)', async () => {
    vi.useFakeTimers()
    const loader = vi.fn(async () => snap())
    setTaskFeedLoader(loader, 2000)
    const unsub = subscribeTaskFeed(() => {})
    cleanups.push(unsub)
    await vi.advanceTimersByTimeAsync(0)
    expect(loader).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('pulls immediately when a loader arrives after a subscriber', async () => {
    // Subscribing before configureTaskFeed/setTaskFeedLoader must not create an
    // empty timer that blocks the first pull.
    setTaskFeedLoader(undefined, 0)
    const loader = vi.fn(async () => snap())
    const unsub = subscribeTaskFeed(() => {})
    cleanups.push(unsub)
    await flush()
    expect(loader).not.toHaveBeenCalled()
    setTaskFeedLoader(loader, 0)
    await flush()
    expect(loader).toHaveBeenCalledTimes(1)
  })
})
