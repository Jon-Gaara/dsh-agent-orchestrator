/*
 * Retained as documentation of an attempt that did NOT work, and of why.
 *
 * The idea was: after navigating, count  and report a
 * conversation with none. It cannot work. When opening a session fails, DSH
 * leaves the PREVIOUS conversation on screen, so the selector finds its turns
 * and the check concludes "rendered fine". The module is kept because the
 * reasoning is worth keeping, but nothing calls it:  no longer
 * watches, and the panel no longer offers a manual mark either.
 */
/**
 * The render check, which is the only automatic signal for a session whose data
 * is complete but which the GUI paints empty.
 *
 * The bias is deliberate and one-directional: an unknown document, a scanner
 * error, or a slow paint must NEVER be reported as a failure, because wrongly
 * hiding a working session is the exact damage the one-way "mark broken" button
 * caused.
 */
import { describe, it, expect, vi } from 'vitest'
import {
  countRenderedTurns,
  looksUnrendered,
  watchOpenedConversation,
  TURN_SELECTOR,
} from '../src/client/open-watch.ts'

const fakeDocument = (count: number) => ({
  querySelectorAll: vi.fn(() => Array.from({ length: count }, (_, i) => ({ index: i })) as never),
})

describe('rendered-turn counting', () => {
  it('counts the turns DSH rendered', () => {
    expect(countRenderedTurns(fakeDocument(3) as never)).toBe(3)
    const doc = fakeDocument(3)
    countRenderedTurns(doc as never)
    expect(doc.querySelectorAll).toHaveBeenCalledWith(TURN_SELECTOR)
  })

  it('reports unknown (negative) when there is no document', () => {
    expect(countRenderedTurns(undefined)).toBe(-1)
  })

  it('reports unknown when the selector throws', () => {
    const doc = { querySelectorAll: () => { throw new Error('torn down') } }
    expect(countRenderedTurns(doc as never)).toBe(-1)
  })
})

describe('deciding a session failed to render', () => {
  it('is true only when the data has turns and the DOM has none', () => {
    expect(looksUnrendered(0, true)).toBe(true)
  })

  it('is false when the DOM rendered something', () => {
    expect(looksUnrendered(2, true)).toBe(false)
  })

  it('is false when the projection has no turns (a legitimately empty session)', () => {
    expect(looksUnrendered(0, false)).toBe(false)
  })

  it('is false when the count is unknown', () => {
    expect(looksUnrendered(-1, true)).toBe(false)
  })
})

describe('watching one navigation', () => {
  it('reports an empty conversation after the settle delay', () => {
    const onUnrendered = vi.fn()
    let scheduled: (() => void) | undefined
    watchOpenedConversation({
      count: () => 0,
      projectionHasTurns: true,
      onUnrendered,
      schedule: (fn) => { scheduled = fn },
    })
    expect(onUnrendered).not.toHaveBeenCalled()
    scheduled!()
    expect(onUnrendered).toHaveBeenCalledTimes(1)
  })

  it('stays silent when the conversation rendered', () => {
    const onUnrendered = vi.fn()
    watchOpenedConversation({
      count: () => 4,
      projectionHasTurns: true,
      onUnrendered,
      schedule: (fn) => { fn() },
    })
    expect(onUnrendered).not.toHaveBeenCalled()
  })

  it('does nothing at all when the projection has no turns', () => {
    const onUnrendered = vi.fn()
    const schedule = vi.fn()
    watchOpenedConversation({ count: () => 0, projectionHasTurns: false, onUnrendered, schedule })
    expect(schedule).not.toHaveBeenCalled()
  })

  it('never acts on an unknown count', () => {
    const onUnrendered = vi.fn()
    watchOpenedConversation({
      count: () => -1,
      projectionHasTurns: true,
      onUnrendered,
      schedule: (fn) => { fn() },
    })
    expect(onUnrendered).not.toHaveBeenCalled()
  })

  it('swallows a throwing reporter', () => {
    expect(() => watchOpenedConversation({
      count: () => 0,
      projectionHasTurns: true,
      onUnrendered: () => { throw new Error('nope') },
      schedule: (fn) => { fn() },
    })).not.toThrow()
  })
})