/**
 * The one place this plugin touches host APIs it does not `inject`.
 *
 * Everything else in the plugin reaches the Host through a service declared in
 * `inject`, so Cordis can guarantee it exists. These few cannot be declared:
 * `setTimeout` and `on` live on the fiber itself, not on a service, and typing them
 * requires a cast. Before this file, that cast appeared at each call site — three
 * `ctx as unknown as { … }` in `index.ts`, each re-declaring the same shape and each
 * silently wrong if the host changed.
 *
 * Concentrating them means a DSH API change is ONE edit, with one set of tests,
 * instead of a search for every cast.
 */

import { debugLog } from '../core/debug.ts'

/** A cancel handle returned by `ctx.setTimeout`. */
export type Cancel = () => void

let warnedMissingOn = false

/** The fiber slice this plugin relies on. */
interface FiberSlots {
  setTimeout?: (callback: () => void, delay: number) => Cancel
  on?: (event: string, listener: (...args: unknown[]) => unknown, options?: { global?: boolean; prepend?: boolean }) => Cancel
}

/**
 * The plugin's timer.
 *
 * Returns `undefined` when the host has no timer service — callers degrade
 * gracefully (delivery retries off, approval timeout skipped) instead of throwing
 * over an optimisation.
 *
 * @param ctx - the plugin context.
 * @returns a `setTimeout` bound to the fiber, or `undefined`.
 */
export const fiberTimer = (ctx: unknown): ((fn: () => void, ms: number) => Cancel) | undefined => {
  const slots = ctx as FiberSlots | undefined
  const timer = slots?.setTimeout
  if (typeof timer !== 'function') return undefined
  return (fn: () => void, ms: number): Cancel => timer.call(ctx, fn, ms)
}

/**
 * Listen on a GLOBAL event.
 *
 * Scoped listeners are the default and most events here must be global: a
 * session-scoped listener would only fire for the session that registered it.
 *
 * @param ctx - the plugin context.
 * @param event - the event name.
 * @param listener - the handler.
 * @returns a disposer, or a no-op when the host cannot register one.
 */
export const fiberOn = (
  ctx: unknown,
  event: string,
  listener: (...args: unknown[]) => unknown,
  options: { prepend?: boolean } = {},
): Cancel => {
  const slots = ctx as FiberSlots | undefined
  const on = slots?.on
  if (typeof on !== 'function') {
    if (!warnedMissingOn) {
      warnedMissingOn = true
      debugLog('fiberOn: host context has no `on` hook; event listeners skipped', { event })
      console.warn(`[dsh-agent-orchestrator] host context has no 'on' hook; cannot listen to '${event}'`)
    }
    return () => {}
  }
  // `prepend` puts the listener AHEAD of the shipped one: the approval bridge must
  // see the request before the Host answers it.
  const dispose = on.call(ctx, event, listener, { global: true, ...options })
  return typeof dispose === 'function' ? dispose : () => {}
}