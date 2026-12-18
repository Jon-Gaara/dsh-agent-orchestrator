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
import { getRememberedSessionHeader, readCachedProjections, resolveSessionProjFile } from './session-index.ts'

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
 * @param ctx - Host context with `sessionProjections`; when given, the public
 *   zero-I/O projection API is preferred over reading the disk cache directly.
 * @returns the verdict, cached for {@link TTL_MS}.
 */
export const sessionHealth = (sessionId: string, now = Date.now(), ctx?: unknown): SessionHealth => {
  // Archived is the FIRST thing to check, before the positive cache: the live
  // workspaceRegistry list is zero-I/O, so a just-archived Session must not
  // keep showing its open button from a 30s-old positive verdict.
  if ((contextArchivedIds(ctx) ?? archivedSessionIds()).has(sessionId)) {
    return { openable: false, reason: 'archived' }
  }
  const hit = cache.get(sessionId)
  if (hit !== undefined && now - hit.at < TTL_MS) return hit.health

  const health = readHealth(sessionId, ctx)
  // Only a POSITIVE verdict is cached. A negative verdict for a brand-new or
  // live Worker can flip as soon as its first turn is recorded; caching
  // `openable: false` for 30s hid the open button for that whole window.
  if (health.openable) cache.set(sessionId, { at: now, health })
  else cache.delete(sessionId)
  return health
}

/** Forget a cached verdict (a session may be repaired by reopening it). */
export const forgetSessionHealth = (sessionId: string): void => {
  cache.delete(sessionId)
}

/** Turn the two projection values into a verdict. */
const verdict = (values: { blank?: unknown; turns?: unknown }): SessionHealth => {
  if (values.blank === true) return { openable: false, reason: 'blank' }
  const turns = values.turns
  if (typeof turns === 'number' && turns < 1) return { openable: false, reason: 'no-turns' }
  return { openable: true }
}

/**
 * Read the health values through DSH's public projection API.
 *
 * Only possible after the openable-index refresh remembered the header; without
 * one we fall back to the old file read (tests, or a direct caller).
 */
const readProjectionHealth = (
  ctx: unknown,
  sessionId: string,
): { blank?: unknown; turns?: unknown } | undefined => {
  const header = getRememberedSessionHeader(sessionId)
  if (header === undefined) return undefined
  const values = readCachedProjections(ctx, header, ['sessionListMetadata', 'sessionStats'])
  if (values === undefined) return undefined
  const meta = values.sessionListMetadata as { blank?: unknown } | undefined
  const stats = values.sessionStats as { turns?: unknown } | undefined
  return { blank: meta?.blank, turns: stats?.turns }
}

const readFileHealth = (sessionId: string): SessionHealth => {
  try {
    const file = resolveSessionProjFile(sessionId)
    if (file === undefined) return { openable: false, reason: 'no-projection' }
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
    return verdict({
      blank: rows.sessionListMetadata?.val?.blank,
      turns: rows.sessionStats?.val?.turns,
    })
  } catch (error) {
    // No projection at all: the session was never listed, so nothing can open it.
    debugLog('session health: unreadable projection', { sessionId, message: String(error) })
    return { openable: false, reason: 'no-projection' }
  }
}

const readHealth = (sessionId: string, ctx?: unknown): SessionHealth => {
  // A live Agent is definitionally openable: its cold projection may still say
  // blank/no-turns for a brand-new Worker, and trusting that would hide the
  // open button for a session the GUI can clearly show.
  let liveAgent: { session?: unknown } | undefined
  try {
    liveAgent = (ctx as {
      agents?: { get?: (sessionId: string) => { session?: unknown } | undefined }
    } | undefined)?.agents?.get?.(sessionId)
  } catch (error) {
    debugLog('session health: agents.get threw', { sessionId, message: String(error) })
  }
  if (liveAgent?.session !== undefined) return { openable: true }
  if (ctx !== undefined) {
    const projection = readProjectionHealth(ctx, sessionId)
    if (projection !== undefined) return verdict(projection)
  }
  return readFileHealth(sessionId)
}

/**
 * Archived Session ids exposed directly by `workspaceRegistry` in DSH 0.3.
 *
 * Reading the service is zero-I/O and current; the workspace.json file read is
 * only the fallback for a context that does not provide the property.
 */
const contextArchivedIds = (ctx: unknown): ReadonlySet<string> | undefined => {
  const ids = (ctx as {
    workspaceRegistry?: { archivedSessionIds?: unknown }
  } | undefined)?.workspaceRegistry?.archivedSessionIds
  if (!Array.isArray(ids)) return undefined
  return new Set(ids.filter((id): id is string => typeof id === 'string'))
}

/**
 * A predicate for `makeSnapshot`, which asks about one id at a time.
 *
 * @param ctx - Host context passed to {@link sessionHealth}.
 * @returns a function answering whether that session is worth opening.
 */
export const createSessionHealthChecker = (ctx?: unknown): ((sessionId: string) => boolean) => (sessionId) =>
  sessionHealth(sessionId, Date.now(), ctx).openable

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

/** Clear every module-level health cache (plugin unload / tests). */
export const forgetAllSessionHealth = (): void => {
  cache.clear()
  archivedCache = undefined
}
