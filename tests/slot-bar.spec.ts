/**
 * The slot strip's three shapes, and the edge that made the third one necessary:
 * `EMPTY_SNAPSHOT.maxWorkers` is 0, so the first paint divides by zero unless the
 * shape is decided before any arithmetic happens.
 */
import { describe, it, expect } from 'vitest'
import { slotShape, SLOT_CELL_LIMIT } from '../src/client/slot-bar.ts'

describe('slot shape', () => {
  it('draws cells up to the limit', () => {
    expect(slotShape(2, 3)).toEqual({ kind: 'cells', total: 3, used: 2 })
    expect(slotShape(0, SLOT_CELL_LIMIT)).toEqual({ kind: 'cells', total: SLOT_CELL_LIMIT, used: 0 })
  })

  it('draws a bar past the limit', () => {
    expect(slotShape(6, 12)).toEqual({ kind: 'bar', fraction: 0.5 })
  })

  it('draws nothing when the Host has not reported yet', () => {
    // The zero case: not "0 slots", but "unknown". Drawing 0/0 would be a bar at
    // NaN% and a header that reads "0 / 0".
    expect(slotShape(0, 0)).toEqual({ kind: 'none' })
    expect(slotShape(3, -1)).toEqual({ kind: 'none' })
    expect(slotShape(0, Number.NaN)).toEqual({ kind: 'none' })
  })

  it('clamps rather than overflowing the strip', () => {
    // A Host reporting more running than allowed still describes capacity.
    expect(slotShape(9, 3)).toEqual({ kind: 'cells', total: 3, used: 3 })
    expect(slotShape(-2, 3)).toEqual({ kind: 'cells', total: 3, used: 0 })
    expect(slotShape(Number.NaN, 3)).toEqual({ kind: 'cells', total: 3, used: 0 })
  })

  it('never yields a non-finite fraction', () => {
    const shape = slotShape(0, 16)
    expect(shape.kind).toBe('bar')
    if (shape.kind === 'bar') expect(Number.isFinite(shape.fraction)).toBe(true)
  })
})
