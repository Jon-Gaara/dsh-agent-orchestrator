/**
 * One shared snapshot feed for the sidebar badges.
 *
 * Every session row wants to know its own Tasks, and a Session row is rendered
 * per row — so polling from each row would multiply requests by the number of
 * sessions. This module owns ONE poller and lets every badge subscribe to it.
 *
 * Deliberately tiny: a snapshot, a listener set and a timer. No framework, no
 * cache invalidation beyond "the newest answer wins".
 */
import type { PanelSnapshot } from '../types.ts'
import { snapshot as fetchSnapshot } from './api.ts'
import { observeSnapshot } from './notify.ts'
import type { RemoteContext } from './api.ts'

type Listener = () => void

let current: PanelSnapshot | null = null
const listeners = new Set<Listener>()
let timer: ReturnType<typeof setInterval> | undefined
let ctx: RemoteContext | undefined
const POLL_MS = 5_000

/** Publish a snapshot and notify every subscriber. */
const publish = (next: PanelSnapshot | null): void => {
  current = next
  // Desktop notifications hang off the shared feed rather than the panel, so a
  // finished Task is announced even when the panel is closed.
  if (next !== null) {
    try {
      observeSnapshot(next)
    } catch {
      // A notification must never break the data path.
    }
  }
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      // A failing subscriber must not break the others.
    }
  }
}

/** Pull once; failures keep the previous snapshot (never blank the badges). */
const pull = (): void => {
  if (ctx === undefined) return
  void fetchSnapshot(ctx)
    .then((next) => { if (next !== null) publish(next) })
    .catch(() => {})
}

/** Ensure exactly one poller is running while there are subscribers. */
const ensureTimer = (): void => {
  if (timer !== undefined || listeners.size === 0) return
  pull()
  timer = setInterval(pull, POLL_MS)
}

/** Stop polling when the last subscriber leaves. */
const maybeStop = (): void => {
  if (listeners.size > 0 || timer === undefined) return
  clearInterval(timer)
  timer = undefined
}

/**
 * Bind the feed to the Client context (called once by the Client entry).
 *
 * @param context - the Client root context the api layer reads.
 */
export const configureTaskFeed = (context: RemoteContext): void => {
  ctx = context
  if (listeners.size > 0) {
    pull()
    ensureTimer()
  }
}

/** Subscribe to snapshot changes; used with `useSyncExternalStore`. */
export const subscribeTaskFeed = (listener: Listener): (() => void) => {
  listeners.add(listener)
  ensureTimer()
  return () => {
    listeners.delete(listener)
    maybeStop()
  }
}

/** The current snapshot (null until the first successful pull). */
export const getTaskFeed = (): PanelSnapshot | null => current

/** Force a refresh (after an action that changes the tasks). */
export const refreshTaskFeed = (): void => { pull() }