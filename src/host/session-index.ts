import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
/**
 * Which Worker sessions can the panel actually OPEN?
 *
 * "Stored" is not enough. A Session reaches the GUI through a Workspace: the
 * sidebar groups by workspace and `uiWorkspace.openSession` can only show a
 * session that belongs to one. A session whose cwd lives OUTSIDE every
 * registered workspace is therefore unopenable no matter how complete its log
 * is — that is exactly what the earlier bug produced (task directories under
 * the profile directory), and what the panel must not offer.
 *
 * So the honest predicate is: the session is stored AND its recorded cwd is the
 * workspace root or inside one. `ctx.agents.get()` is a different question
 * (whether an Agent is currently loaded — an idle Worker's is not, while its log
 * stays readable) and must not be used here.
 *
 * The old, already-misplaced sessions stay unopenable forever: their cwd is not
 * translatable, so the panel greys the action instead of promising a blank page.
 */
import type { Context } from '@deepseek-ai/cordis'
import { debugLog } from '../core/debug.ts'

/** One registered workspace, as far as this module needs it. */
interface WorkspaceLike {
  path?: unknown
}

/** One stored session, as far as this module needs it. */
interface StoredSessionLike {
  header?: { id?: unknown; cwd?: unknown }
}

/** Normalise a directory for prefix comparison: no trailing separator. */
const normalize = (path: string): string => path.replace(/[\\/]+$/, '')

/** Whether `cwd` is `root` itself or a descendant of it. */
const isUnder = (cwd: string, root: string): boolean => {
  const dir = normalize(cwd)
  const base = normalize(root)
  if (base.length === 0) return false
  return dir === base || dir.startsWith(`${base}\\`) || dir.startsWith(`${base}/`)
}

/**
 * Build an accessor for the ids of sessions the panel can open.
 *
 * Cached briefly: the panel polls every couple of seconds while both the session
 * table and the workspace list change slowly, so one sweep per window is enough.
 * A failed refresh keeps the previous answer rather than reporting every session
 * as unopenable.
 *
 * @param ctx - Host context with `sessionPersistence` and `workspaceRegistry`
 *   declared in the plugin's `inject`.
 * @returns an accessor resolving to the openable session ids.
 */
/**
 * `undefined` means the index could not be built (no persistence service, or a
 * failed refresh with nothing cached). Callers MUST treat that as "unknown":
 * an empty set means "nothing is openable", which is a very different claim and
 * it is what made a bulk cleanup delete every task.
 */
export const createOpenableSessionIndex = (ctx: Context): (() => Promise<ReadonlySet<string> | undefined>) => {
  let cached: ReadonlySet<string> | undefined
  let cachedAt = 0
  const TTL_MS = 4000

  return async () => {
    const now = Date.now()
    if (cached !== undefined && now - cachedAt < TTL_MS) return cached

    const services = ctx as unknown as {
      sessionPersistence?: { list?: () => Promise<readonly StoredSessionLike[]> }
      workspaceRegistry?: { list?: () => readonly WorkspaceLike[] }
    }
    if (typeof services.sessionPersistence?.list !== 'function') {
      return cached
    }

    try {
      const sessions = await services.sessionPersistence.list()
      const roots = (services.workspaceRegistry?.list?.() ?? [])
        .map((workspace) => (typeof workspace?.path === 'string' ? workspace.path : ''))
        .filter((path) => path.length > 0)

      const openable = new Set<string>()
      let outsideWorkspace = 0
      for (const session of sessions) {
        const id = String(session?.header?.id ?? '')
        if (id.length === 0) continue
        const cwd = session?.header?.cwd
        if (typeof cwd === 'string' && roots.some((root) => isUnder(cwd, root))) {
          openable.add(id)
        } else {
          outsideWorkspace++
        }
      }
      cached = openable
      cachedAt = now
      debugLog('sessions: openable index refreshed', {
        stored: sessions.length,
        openable: openable.size,
        // The count the panel greys out: sessions whose directory is outside
        // every workspace (e.g. the earlier mis-placed task directories).
        outsideWorkspace,
      })
      return cached
    } catch (error) {
      debugLog('sessions: openable index refresh failed', { message: String(error) })
      // Keep the previous answer; with none, report UNKNOWN rather than empty.
      return cached
    }
  }
}

/** @deprecated Use {@link createOpenableSessionIndex}; kept for the older tests. */
export const createStoredSessionIndex = createOpenableSessionIndex

/**
 * The Task a stored Session belongs to, from its header alone.
 *
 * Two shapes, because the launch strategy changed: a Session created before
 * the workspace-root change has `<root>/tasks/<taskId>` for a cwd, and every
 * Session created since carries the Task id in its TITLE (the cwd is the
 * workspace root, so the GUI groups it instead of showing "ungrouped").
 *
 * Matching only the old cwd shape is what left `task-ff34af0fe1` pointing at
 * a Session that existed the whole time.
 *
 * @param header - the stored Session header.
 * @returns the Task id, or undefined when this Session is not a Worker one.
 */
export const matchTaskFromSessionHeader = (
  header: { cwd?: unknown; title?: unknown } | undefined,
  /**
   * Tasks that currently own NO session, for the last-resort title match.
   *
   * A Session created inside the launch's stop-race never gets the Task id in
   * its title: `rename` runs after the point where the race returns, so DSH
   * falls back to naming it after the user's request. That fallback is exactly
   * what makes the request text a usable key — but only for a Task with no link
   * of its own, otherwise a re-delivered request would steal a live Session.
   */
  unlinked?: readonly { id: string; source: { text: string } }[],
  /** Title read from the projection cache; the header does not carry one. */
  titleOverride?: string,
): string | undefined => {
  const cwd = typeof header?.cwd === 'string' ? header.cwd : ''
  const fromCwd = /[\\/]tasks[\\/](task-[A-Za-z0-9]+)$/.exec(cwd)
  if (fromCwd !== null) return fromCwd[1]
  const title = titleOverride ?? (typeof header?.title === 'string' ? header.title : '')
  const fromTitle = /(task-[A-Za-z0-9]+)/.exec(title)
  if (fromTitle !== null) return fromTitle[1]
  if (title.length === 0 || unlinked === undefined) return undefined
  const exact = unlinked.filter((task) => task.source.text === title)
  // Ambiguous (two Tasks asked the same thing): pick nothing rather than a
  // coin flip, which would attach the conversation to the wrong Task.
  return exact.length === 1 ? exact[0]!.id : undefined
}

/**
 * The title of a stored Session, read from the projection cache.
 *
 * The session header does NOT carry it: `sessionPersistence.list()` and `stat()`
 * both return only the header line of the log, and the title is written later as
 * a `session/title` event whose projection lives in
 * `<DSH_HOME>/storages/session_projcache/sessions/<id>.json`. Matching a Session
 * to a Task by title therefore has to read that file — without it the title rule
 * never fires, which is why the first relink attempt repaired nothing.
 *
 * @param sessionId - the stored Session.
 * @returns the title, or undefined when the cache is unreadable.
 */
export const readStoredSessionTitle: (sessionId: string) => string | undefined = (sessionId) => {
  try {
    const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
    const file = join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      record?: { rows?: { title?: { val?: unknown } } }
    }
    const title = parsed?.record?.rows?.title?.val
    return typeof title === 'string' && title.length > 0 ? title : undefined
  } catch {
    return undefined
  }
}
