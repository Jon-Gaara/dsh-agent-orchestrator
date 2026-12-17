/**
 * "Openable" must mean the GUI will SHOW something, not merely that the session
 * is listed. A listed session with no projection, or one the GUI itself calls
 * blank, is a button that leads to an empty page.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { sessionHealth, forgetSessionHealth, forgetArchivedSessions } from '../src/host/session-health.ts'
import { rememberSessionHeaders, forgetRememberedSessionHeaders } from '../src/host/session-index.ts'

const home = 'C:/tmp/dsh-health-test'

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, readFileSync: vi.fn() }
})
import { readFileSync } from 'node:fs'

const projection = (rows: Record<string, unknown>): string =>
  JSON.stringify({ version: 1, record: { identity: {}, rows } })

beforeEach(() => {
  vi.mocked(readFileSync).mockReset()
  process.env.DSH_HOME = home
  forgetSessionHealth('session-a')
  forgetSessionHealth('session-b')
  forgetSessionHealth('session-c')
})

describe('session health', () => {
  it('is openable when the projection has turns and is not blank', () => {
    vi.mocked(readFileSync).mockReturnValue(
      projection({
        sessionListMetadata: { val: { blank: false } },
        sessionStats: { val: { turns: 2 } },
      }) as never,
    )
    expect(sessionHealth('session-a')).toEqual({ openable: true })
  })

  it('refuses a session the GUI itself calls blank', () => {
    vi.mocked(readFileSync).mockReturnValue(
      projection({
        sessionListMetadata: { val: { blank: true } },
        sessionStats: { val: { turns: 0 } },
      }) as never,
    )
    expect(sessionHealth('session-b')).toEqual({ openable: false, reason: 'blank' })
  })

  it('refuses a session that never completed a turn', () => {
    vi.mocked(readFileSync).mockReturnValue(
      projection({
        sessionListMetadata: { val: { blank: false } },
        sessionStats: { val: { turns: 0 } },
      }) as never,
    )
    expect(sessionHealth('session-c')).toEqual({ openable: false, reason: 'no-turns' })
  })

  it('refuses a session with no projection at all', () => {
    vi.mocked(readFileSync).mockImplementation(() => { throw new Error('ENOENT') })
    expect(sessionHealth('session-d')).toEqual({ openable: false, reason: 'no-projection' })
  })

  it('caches a verdict so the panel does not stat every poll', () => {
    vi.mocked(readFileSync).mockReturnValue(
      projection({ sessionListMetadata: { val: { blank: false } }, sessionStats: { val: { turns: 1 } } }) as never,
    )
    sessionHealth('session-a')
    sessionHealth('session-a')
    expect(vi.mocked(readFileSync)).toHaveBeenCalledTimes(1)
  })
})

describe('archived sessions', () => {
  // An archived session keeps its log and its healthy projection, so every other
  // rule says "openable" — while opening it shows an empty page, because the GUI
  // does not load archived transcripts. `session-9e16ec13` was exactly that.
  it('refuses an archived session even when its data is complete', () => {
    vi.mocked(readFileSync).mockImplementation((path: unknown) => {
      if (String(path).includes('workspace.json')) {
        return JSON.stringify({
          global: { archivedSessionIds: ['session-archived'] },
        }) as never
      }
      return projection({
        sessionListMetadata: { val: { blank: false } },
        sessionStats: { val: { turns: 3 } },
      }) as never
    })
    forgetArchivedSessions()
    expect(sessionHealth('session-archived')).toEqual({ openable: false, reason: 'archived' })
  })

  it('still allows a session that is not in the archive list', () => {
    vi.mocked(readFileSync).mockImplementation((path: unknown) => {
      if (String(path).includes('workspace.json')) {
        return JSON.stringify({ global: { archivedSessionIds: ['other'] } }) as never
      }
      return projection({
        sessionListMetadata: { val: { blank: false } },
        sessionStats: { val: { turns: 2 } },
      }) as never
    })
    forgetArchivedSessions()
    expect(sessionHealth('session-fine')).toEqual({ openable: true })
  })
})

describe('public projection cache API', () => {
  beforeEach(() => {
    forgetSessionHealth('session-proj')
    forgetArchivedSessions()
    forgetRememberedSessionHeaders()
    // Only the archive read should hit disk; the projection read must not.
    vi.mocked(readFileSync).mockReturnValue(JSON.stringify({ global: { archivedSessionIds: [] } }) as never)
  })

  it('reads blank/turns through sessionProjections, not the disk file', () => {
    rememberSessionHeaders([{ header: { id: 'session-proj', formatVersion: 4, cwd: '/w' } }])
    const getProjectionsFromCache = vi.fn(() => ({
      values: { sessionListMetadata: { blank: false }, sessionStats: { turns: 2 } },
    }))
    const ctx = { sessionProjections: { getProjectionsFromCache } }

    expect(sessionHealth('session-proj', Date.now(), ctx)).toEqual({ openable: true })
    expect(getProjectionsFromCache).toHaveBeenCalledWith(
      { id: 'session-proj', formatVersion: 4, cwd: '/w' },
      ['sessionListMetadata', 'sessionStats'],
      { acceptLowerFormatVersion: true },
    )
    expect(vi.mocked(readFileSync)).not.toHaveBeenCalledWith(expect.stringContaining('session_projcache'))
  })

  it('reports blank/no-turns from projection values', () => {
    rememberSessionHeaders([{ header: { id: 'session-proj' } }])
    const ctx = {
      sessionProjections: {
        getProjectionsFromCache: () => ({
          values: { sessionListMetadata: { blank: true }, sessionStats: { turns: 5 } },
        }),
      },
    }
    expect(sessionHealth('session-proj', Date.now(), ctx)).toEqual({ openable: false, reason: 'blank' })
  })
})

describe('live sessions and cache invalidation', () => {
  it('treats a live Agent as openable without trusting the cold cache', () => {
    forgetSessionHealth('session-live')
    forgetArchivedSessions()
    vi.mocked(readFileSync).mockReset()
    vi.mocked(readFileSync).mockReturnValue(JSON.stringify({ global: { archivedSessionIds: [] } }) as never)
    const getProjectionsFromCache = vi.fn(() => ({
      values: { sessionListMetadata: { blank: true }, sessionStats: { turns: 0 } },
    }))
    const ctx = {
      agents: { get: () => ({ session: { id: 'session-live' } }) },
      sessionProjections: { getProjectionsFromCache },
    }
    expect(sessionHealth('session-live', Date.now(), ctx)).toEqual({ openable: true })
    expect(getProjectionsFromCache).not.toHaveBeenCalled()
  })

  it('does not cache a negative verdict for 30 seconds', () => {
    forgetSessionHealth('session-neg')
    forgetArchivedSessions()
    vi.mocked(readFileSync).mockReset()
    vi.mocked(readFileSync).mockReturnValue(
      projection({ sessionListMetadata: { val: { blank: true } }, sessionStats: { val: { turns: 0 } } }) as never,
    )
    expect(sessionHealth('session-neg')).toEqual({ openable: false, reason: 'blank' })
    expect(sessionHealth('session-neg')).toEqual({ openable: false, reason: 'blank' })
    const projReads = vi.mocked(readFileSync).mock.calls
      .filter(([path]) => String(path).includes('session_projcache'))
    // A cached negative would have made the second call skip the disk read.
    expect(projReads.length).toBe(2)
  })

  it('reads archived ids from workspaceRegistry instead of workspace.json', () => {
    forgetSessionHealth('session-arch2')
    forgetArchivedSessions()
    vi.mocked(readFileSync).mockReset()
    const ctx = {
      workspaceRegistry: { archivedSessionIds: ['session-arch2'] },
      sessionProjections: { getProjectionsFromCache: vi.fn() },
    }
    expect(sessionHealth('session-arch2', Date.now(), ctx)).toEqual({ openable: false, reason: 'archived' })
    expect(vi.mocked(readFileSync)).not.toHaveBeenCalled()
  })

  it('lets a live archive decision override a cached positive verdict', () => {
    forgetSessionHealth('session-arch-cache')
    forgetArchivedSessions()
    vi.mocked(readFileSync).mockReset()
    vi.mocked(readFileSync).mockReturnValue(
      projection({ sessionListMetadata: { val: { blank: false } }, sessionStats: { val: { turns: 3 } } }) as never,
    )
    expect(sessionHealth('session-arch-cache')).toEqual({ openable: true })
    const ctx = { workspaceRegistry: { archivedSessionIds: ['session-arch-cache'] } }
    expect(sessionHealth('session-arch-cache', Date.now(), ctx))
      .toEqual({ openable: false, reason: 'archived' })
  })
})
