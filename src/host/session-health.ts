/**
 * Is a stored Worker session actually LOADABLE?
 *
 * `workerSessionOpenable` used to mean "the session exists in the stored list",
 * which is a weaker claim than it sounds: a session can be listed, have its id in
 * the workspace, and still come up blank when the GUI opens it (session
 * `eccc8f5b` was exactly that — 35 KB of perfectly decodable log, and an empty
 * page).
 *
 * The projection cache carries the answer cheaply. `<DSH_HOME>/storages/
 * session_projcache/sessions/<id>.json` holds
 *
 *   record.rows.sessionListMetadata.val.blank   — the GUI itself calls it blank
 *   record.rows.sessionStats.val.turns          — did any turn complete
 *
 * A session with no projection, `blank: true`, or zero turns is not worth
 * offering. Everything else is left alone: deciding that a session with real
 * content "looks empty" is not something this module can know.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { debugLog } from '../core/debug.ts'

/** What the checker learned about one session. */
export interface SessionHealth {
  /** False when the GUI cannot usefully open it. */
  openable: boolean
  /** Why not, for the panel/log. */
  reason?: 'no-projection' | 'blank' | 'no-turns' | 'archived'
}

/** Cached verdicts: the projection only changes when the session does. */
const cache = new Map<string, { at: number; health: SessionHealth }>()

/** How long a verdict is trusted. */
const TTL_MS = 30_000

/**
 * Read one session's health from its projection cache.
 *
 * @param sessionId - the stored session.
 * @param now - clock seam for tests.
 * @returns the verdict, cached for {@link TTL_MS}.
 */
export const sessionHealth = (sessionId: string, now = Date.now()): SessionHealth => {
  const hit = cache.get(sessionId)
  if (hit !== undefined && now - hit.at < TTL_MS) return hit.health

  const health = readHealth(sessionId)
  cache.set(sessionId, { at: now, health })
  return health
}

/** Forget a cached verdict (a session may be repaired by reopening it). */
export const forgetSessionHealth = (sessionId: string): void => {
  cache.delete(sessionId)
}

const readHealth = (sessionId: string): SessionHealth => {
  // Archiving is the FIRST thing to check: an archived session has a complete
  // log and a healthy projection, so every other rule says "openable" while the
  // GUI shows an empty page.
  if (archivedSessionIds().has(sessionId)) return { openable: false, reason: 'archived' }
  try {
    const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
    const file = join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      record?: {
        rows?: {
          sessionListMetadata?: { val?: { blank?: unknown } }
          sessionStats?: { val?: { turns?: unknown } }
        }
      }
    }
    const rows = parsed?.record?.rows
    if (rows === undefined) return { openable: false, reason: 'no-projection' }
    // `blank: true` is the GUI's own verdict — trust it over any heuristic.
    if (rows.sessionListMetadata?.val?.blank === true) return { openable: false, reason: 'blank' }
    const turns = rows.sessionStats?.val?.turns
    if (typeof turns === 'number' && turns < 1) return { openable: false, reason: 'no-turns' }
    return { openable: true }
  } catch (error) {
    // No projection at all: the session was never listed, so nothing can open it.
    debugLog('session health: unreadable projection', { sessionId, message: String(error) })
    return { openable: false, reason: 'no-projection' }
  }
}

/**
 * A predicate for `makeSnapshot`, which asks about one id at a time.
 *
 * @returns a function answering whether that session is worth opening.
 */
export const createSessionHealthChecker = (): ((sessionId: string) => boolean) => (sessionId) =>
  sessionHealth(sessionId).openable

/** Cached archive set; the file changes only when the user archives something. */
let archivedCache: { at: number; ids: ReadonlySet<string> } | undefined
const ARCHIVE_TTL_MS = 30_000

/**
 * Ids of sessions the user archived.
 *
 * Archiving is a GUI action, but the set lives in the Host store at
 * `<DSH_HOME>/storages/workspace.json` → `global.archivedSessionIds`. An
 * archived session still appears in `sessionPersistence.list()` (its log is
 * intact), so "is it listed" says yes — and opening it shows an empty page,
 * because the GUI does not load archived transcripts.
 *
 * @param now - clock seam for tests.
 * @returns the archived ids (empty when the file cannot be read).
 */
export const archivedSessionIds = (now = Date.now()): ReadonlySet<string> => {
  if (archivedCache !== undefined && now - archivedCache.at < ARCHIVE_TTL_MS) return archivedCache.ids
  let ids: ReadonlySet<string> = new Set()
  try {
    const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
    const parsed = JSON.parse(readFileSync(join(home, 'storages', 'workspace.json'), 'utf8')) as {
      global?: { archivedSessionIds?: unknown }
    }
    const list = parsed?.global?.archivedSessionIds
    if (Array.isArray(list)) ids = new Set(list.filter((x): x is string => typeof x === 'string'))
  } catch {
    // No workspace store: nothing is known to be archived.
  }
  archivedCache = { at: now, ids }
  return ids
}

/** Forget the cached archive set (tests, or after the user archives something). */
export const forgetArchivedSessions = (): void => {
  archivedCache = undefined
}
