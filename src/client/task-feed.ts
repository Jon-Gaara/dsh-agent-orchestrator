/**
 * One shared snapshot feed for the sidebar badges and the panel.
 *
 * Every session row wants to know its own Tasks, and a Session row is rendered
 * per row — so polling from each row would multiply requests by the number of
 * sessions. This module owns ONE poller and lets every subscriber follow it.
 *
 * Deliberately tiny: a snapshot, offline/loading state, a listener set and a
 * timer. No framework, no cache invalidation beyond "the newest answer wins".
 */
import type { PanelSnapshot } from '../types.ts'
import { snapshot as fetchSnapshot } from './api.ts'
import { observeSnapshot } from './notify.ts'
import type { RemoteContext } from './api.ts'

type Listener = () => void
type Loader = () => Promise<PanelSnapshot | null>

/** What the feed knows right now. */
export interface TaskFeedState {
  /** The last successful snapshot; null before the first success. */
  snapshot: PanelSnapshot | null
  /** The last pull failed (or returned null). */
  offline: boolean
  /** At least one pull has settled. Distinguishes loading from failure. */
  settled: boolean
}

let current: PanelSnapshot | null = null
let offline = false
let settled = false
const listeners = new Set<Listener>()
let timer: ReturnType<typeof setInterval> | undefined
let ctx: RemoteContext | undefined
/** Where the snapshots come from; set by `setTaskFeedLoader` or `configureTaskFeed`. */
let loader: Loader | undefined
/** The panel's cadence; changed through `setTaskFeedLoader(loader, pollMs)`. */
const POLL_MS = 2_000
const PULL_TIMEOUT_MS = 15_000
let pollMs = POLL_MS
let inFlight = false
let refreshQueued = false
let generation = 0

/** Notify every subscriber; one failing subscriber must not break the others. */
const notify = (): void => {
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      // A failing subscriber must not break the others.
    }
  }
}

/** Publish a successful snapshot and notify every subscriber. */
const publish = (next: PanelSnapshot): void => {
  current = next
  offline = false
  settled = true
  // Desktop notifications hang off the shared feed rather than the panel, so a
  // finished Task is announced even when the panel is closed.
  try {
    observeSnapshot(next)
  } catch {
    // A notification must never break the data path.
  }
  notify()
}

/** Publish an offline state: keep the last snapshot for badges, but say so. */
const publishFailure = (): void => {
  offline = true
  settled = true
  // The last good snapshot stays in `current` so sidebar badges do not blink out
  // on a transient failure; the panel reads `offline` and shows the offline state.
  notify()
}

/** Pull once; one request at a time, newest answer wins. */
const pull = (): void => {
  if (loader === undefined) return
  if (inFlight) {
    refreshQueued = true
    return
  }
  inFlight = true
  const gen = generation
  const active = loader
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  const timed = Promise.race([
    Promise.resolve().then(() => active()),
    new Promise<null>((resolve) => {
      timeoutId = setTimeout(() => resolve(null), PULL_TIMEOUT_MS)
    }),
  ])
  void timed
    .then((next) => {
      if (gen !== generation) return
      if (next === null) publishFailure()
      else publish(next)
    })
    .catch(() => {
      if (gen !== generation) return
      publishFailure()
    })
    .finally(() => {
      if (timeoutId !== undefined) clearTimeout(timeoutId)
      if (gen === generation) {
        inFlight = false
        if (refreshQueued) {
          refreshQueued = false
          pull()
        }
      }
    })
}

/** Change the poll cadence; 0 disables the timer (tests inject 0). */
const applyPollMs = (next: number): void => {
  const normalized = Number.isFinite(next) ? Math.max(0, next) : POLL_MS
  if (normalized === pollMs) return
  pollMs = normalized
  if (timer !== undefined) {
    clearInterval(timer)
    timer = undefined
  }
  if (pollMs > 0 && listeners.size > 0 && loader !== undefined) timer = setInterval(pull, pollMs)
}

/**
 * Replace the data source.
 *
 * The panel container is handed its loader as a prop (that is how a test injects
 * a snapshot without a Host), and the feed is the only thing allowed to poll. This
 * hands the prop to the feed instead of letting the container start a second
 * timer — which is exactly the duplication this module exists to remove.
 *
 * The last caller wins, which is correct here: there is one panel in the client.
 *
 * @param next - the loader, or `undefined` to go back to the HTTP path.
 * @param nextPollMs - optional cadence override; `undefined` keeps the current one.
 */
export const setTaskFeedLoader = (next: Loader | undefined, nextPollMs?: number): void => {
  generation++
  if (nextPollMs !== undefined) applyPollMs(nextPollMs)
  if (next !== undefined) {
    loader = next
  } else if (ctx !== undefined) {
    // Bind the narrowed value: a closure would widen it back to `undefined`.
    const bound = ctx
    loader = () => fetchSnapshot(bound)
  } else {
    loader = undefined
  }
  if (loader === undefined && timer !== undefined) {
    clearInterval(timer)
    timer = undefined
  }
  // A different source invalidates what the old one said. Without this the first
  // render after a swap showed the PREVIOUS source's snapshot — which in a test
  // means one test seeing another test's tasks. `settled` stays false so the
  // first render is loading, not a false "offline".
  current = null
  offline = false
  settled = false
  inFlight = false
  refreshQueued = false
  // Do not notify here: subscribers that already had a snapshot (sidebar
  // badges) should keep showing it until the new source answers, instead of
  // blinking empty during the first round trip. The container reads the state
  // directly and subscribes immediately after this call.
  if (loader !== undefined && listeners.size > 0) {
    if (timer === undefined) ensureTimer()
    else pull()
  }
}

/** Ensure exactly one poller is running while there are subscribers. */
const ensureTimer = (): void => {
  // A subscriber may arrive before configureTaskFeed/setTaskFeedLoader; do not
  // create an empty timer that then blocks the first pull once a loader exists.
  if (listeners.size === 0 || loader === undefined) return
  if (timer !== undefined) return
  // Always pull once on subscription, even when polling is disabled (pollMs 0).
  pull()
  if (pollMs > 0) timer = setInterval(pull, pollMs)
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
  loader = () => fetchSnapshot(context)
  if (listeners.size > 0) {
    // If a timer was already created before the loader existed, ensureTimer()
    // would return; pull immediately instead.
    if (timer !== undefined) pull()
    else ensureTimer()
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

/** The current successful snapshot (null until the first one arrives). */
export const getTaskFeed = (): PanelSnapshot | null => current

/** Loading/offline state alongside the snapshot (the panel needs the distinction). */
export const getTaskFeedState = (): TaskFeedState => ({ snapshot: current, offline, settled })

/** Force a refresh (after an action that changes the tasks). */
export const refreshTaskFeed = (): void => { pull() }
