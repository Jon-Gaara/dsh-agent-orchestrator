/** Does a Worker session's transcript still exist?
 *
 * The panel's "open Worker session" action needs to know whether there is a
 * transcript to open. `ctx.agents.get()` answers a DIFFERENT question — whether
 * an Agent is currently loaded — and an idle Worker's Agent is unloaded while
 * its log stays readable, so keying the panel off liveness disabled every row.
 * `sessionPersistence.list()` enumerates stored sessions, which is the honest
 * source.
 */
import type { Context } from '@deepseek-ai/cordis'
import { debugLog } from '../core/debug.ts'

/**
 * Read the set of session ids whose transcript is still stored.
 *
 * This is the honest "can the panel open it" fact. `ctx.agents.get()` answers a
 * different question — whether an Agent is CURRENTLY loaded — and an idle
 * Worker's Agent is unloaded while its log remains readable, so keying the
 * panel off liveness disabled every row.
 *
 * Cached briefly: the panel polls every couple of seconds and the session table
 * changes slowly. A short TTL keeps the cost to one `list()` per window without
 * making the UI noticeably stale.
 */
export const createStoredSessionIndex = (ctx: Context): (() => Promise<ReadonlySet<string>>) => {
  let cached: ReadonlySet<string> | undefined
  let cachedAt = 0
  const TTL_MS = 4000
  return async () => {
    const now = Date.now()
    if (cached !== undefined && now - cachedAt < TTL_MS) return cached
    const persistence = (ctx as unknown as {
      sessionPersistence?: { list?: () => Promise<readonly { header?: { id?: unknown } }[]> }
    }).sessionPersistence
    if (typeof persistence?.list !== 'function') return cached ?? new Set<string>()
    try {
      const snapshots = await persistence.list()
      cached = new Set(snapshots.map(s => String(s?.header?.id ?? '')).filter(id => id.length > 0))
      cachedAt = now
      debugLog('sessions: stored index refreshed', { count: cached.size })
      return cached
    } catch (error) {
      debugLog('sessions: index refresh failed', { message: String(error) })
      // Keep the previous answer rather than reporting every session as closed.
      return cached ?? new Set<string>()
    }
  }
}
