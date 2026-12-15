/**
 * The public zero-I/O projection reader: titles and health come from DSH's
 * `sessionProjections.getProjectionsFromCache` now, not from reading the
 * private projection-cache file.
 */
import { describe, it, expect, vi } from 'vitest'
import { readCachedProjections, readSessionTitle } from '../src/host/session-index.ts'

describe('readCachedProjections', () => {
  it('reads selected keys with the lower-format fallback enabled', () => {
    const getProjectionsFromCache = vi.fn(() => ({ values: { title: 'hello' } }))
    const ctx = { sessionProjections: { getProjectionsFromCache } }
    expect(readCachedProjections(ctx, { id: 's1' }, ['title'])).toEqual({ title: 'hello' })
    expect(getProjectionsFromCache).toHaveBeenCalledWith({ id: 's1' }, ['title'], { acceptLowerFormatVersion: true })
  })

  it('treats a missing or throwing service as unavailable rather than failing', () => {
    expect(readCachedProjections({}, { id: 's1' }, ['title'])).toBeUndefined()
    const ctx = {
      sessionProjections: {
        getProjectionsFromCache: () => { throw new Error('corrupt cache') },
      },
    }
    expect(readCachedProjections(ctx, { id: 's1' }, ['title'])).toBeUndefined()
  })
})

describe('readSessionTitle', () => {
  it('prefers the projection value and never touches the file', () => {
    const getProjectionsFromCache = vi.fn(() => ({ values: { title: 'task-abc 的任务' } }))
    const ctx = { sessionProjections: { getProjectionsFromCache } }
    expect(readSessionTitle(ctx, { id: 's1', cwd: '/w' })).toBe('task-abc 的任务')
    expect(getProjectionsFromCache).toHaveBeenCalledWith(
      { id: 's1', cwd: '/w' },
      ['title'],
      { acceptLowerFormatVersion: true },
    )
  })

  it('returns undefined for a missing header', () => {
    expect(readSessionTitle({}, undefined)).toBeUndefined()
  })
})
