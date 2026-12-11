/**
 * Slot occupancy as a shape, not a number.
 *
 * "2 / 3" makes a reader do arithmetic; a row of cells says the same thing at a
 * glance. Two shapes, because eight cells is the most anyone counts without
 * effort: past that, a continuous bar reads as "how full" instead of a row of
 * tally marks.
 *
 * Pure and DOM-free so the three branches are testable — the zero case in
 * particular, since `EMPTY_SNAPSHOT.maxWorkers` is 0 and the first paint would
 * otherwise divide by zero and render `NaN%`.
 */
import type { ReactElement } from 'react'

/** Cells above this count become a continuous bar instead. */
export const SLOT_CELL_LIMIT = 8

/** What the slot strip should draw. */
export type SlotShape =
  | { kind: 'none' }
  | { kind: 'cells'; total: number; used: number }
  | { kind: 'bar'; fraction: number }

/**
 * Decide the shape for a snapshot's slot counters.
 *
 * @param running - slots currently taken.
 * @param maxWorkers - slots allowed; `<= 0` means the Host has not reported yet.
 * @returns which shape to draw, clamped so a bad input cannot produce NaN.
 */
export const slotShape = (running: number, maxWorkers: number): SlotShape => {
  if (!Number.isFinite(maxWorkers) || maxWorkers <= 0) return { kind: 'none' }
  const total = Math.floor(maxWorkers)
  // A Host that reports more running than allowed is still drawn as "full rather
  // than overflowing": the strip describes capacity, it does not police it.
  const used = Math.max(0, Math.min(total, Math.floor(Number.isFinite(running) ? running : 0)))
  if (total <= SLOT_CELL_LIMIT) return { kind: 'cells', total, used }
  return { kind: 'bar', fraction: total === 0 ? 0 : used / total }
}

/**
 * Render the slot strip.
 *
 * @param h - the panel's `createElement`.
 * @param running - slots taken.
 * @param maxWorkers - slots allowed.
 * @returns the strip, or `null` when the Host has no counts yet.
 */
export const renderSlotBar = (
  h: (type: unknown, props?: unknown, ...children: unknown[]) => unknown,
  running: number,
  maxWorkers: number,
): ReactElement | null => {
  const shape = slotShape(running, maxWorkers)
  if (shape.kind === 'none') return null as unknown as ReactElement
  const label = `slots ${running}/${maxWorkers}`
  if (shape.kind === 'cells') {
    return h(
      'div',
      { className: 'dsrw-slot-bars', 'aria-hidden': 'true', title: label },
      ...Array.from({ length: shape.total }, (_, i) =>
        h('span', {
          key: `s${i}`,
          className: i < shape.used ? 'dsrw-slot-bar dsrw-slot-bar-on' : 'dsrw-slot-bar',
        })),
    ) as ReactElement
  }
  const pct = Math.min(100, Math.max(0, Math.round(shape.fraction * 100)))
  return h(
    'div',
    { className: 'dsrw-slot-track', 'aria-hidden': 'true', title: label },
    h('span', { className: 'dsrw-slot-fill', style: { width: `${pct}%` } }),
  ) as ReactElement
}