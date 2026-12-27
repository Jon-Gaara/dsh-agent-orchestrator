import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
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

/** One environment resource as exposed by `workspaceRegistry.environments` in DSH 0.4. */
interface EnvironmentResourceLike {
  kind?: unknown
  path?: unknown
}

/** One environment snapshot returned by `workspaceRegistry.environments.get()`. */
interface EnvironmentLike {
  resources?: readonly EnvironmentResourceLike[]
}

/** Minimal `workspaceRegistry` shape needed to list every workspace directory. */
interface WorkspaceRegistryLike {
  list?: () => readonly WorkspaceLike[]
  environments?: {
    get?: (id: string) => EnvironmentLike | undefined
    mainDirectory?: (id: string) => string
  }
}

/** One registered workspace, as far as this module needs it. */
interface WorkspaceLike {
  /** DSH 0.4+: id of the environment owning this workspace's directory list. */
  defaultEnvironmentId?: unknown
  /** Legacy DSH 0.3 fallback (removed from `Workspace` in DSH 0.4). */
  path?: unknown
}

/**
 * Collect every directory owned by every registered workspace.
 *
 * DSH 0.4 removed `Workspace.path` in favor of `defaultEnvironmentId` pointing
 * into `workspaceRegistry.environments`, where a workspace may list multiple
 * `{ kind: 'dir', path }` resources. Falls back to `mainDirectory(id)` when
 * `get(id)` is unavailable, and to legacy `workspace.path` for older shapes.
 */
const workspaceRoots = (registry: WorkspaceRegistryLike | undefined): string[] => {
  const roots = new Set<string>()
  const workspaces = registry?.list?.() ?? []
  const envs = registry?.environments
  for (const workspace of workspaces) {
    let added = false
    const envId = typeof workspace?.defaultEnvironmentId === 'string' && workspace.defaultEnvironmentId.length > 0
      ? workspace.defaultEnvironmentId
      : undefined
    if (envId !== undefined) {
      const resources = envs?.get?.(envId)?.resources
      if (Array.isArray(resources)) {
        for (const resource of resources) {
          if (resource?.kind === 'dir' && typeof resource.path === 'string' && resource.path.length > 0) {
            roots.add(resource.path)
            added = true
          }
        }
      }
      if (!added && typeof envs?.mainDirectory === 'function') {
        try {
          const mainDir = envs.mainDirectory(envId)
          if (typeof mainDir === 'string' && mainDir.length > 0) {
            roots.add(mainDir)
            added = true
          }
        } catch (error) {
          debugLog('sessions: workspace environment lookup failed', { envId, message: String(error) })
        }
      }
    }
    if (!added && typeof workspace?.path === 'string' && workspace.path.length > 0) {
      roots.add(workspace.path)
    }
  }
  return [...roots]
}

/** One stored session, as far as this module needs it. */
interface StoredSessionLike {
  header?: { id?: unknown; cwd?: unknown; [key: string]: unknown }
}

/** The public zero-I/O projection cache read this plugin now uses. */
interface SessionProjectionsLike {
  getProjectionsFromCache?: (
    header: unknown,
    keys?: readonly string[],
    options?: { acceptLowerFormatVersion?: boolean },
  ) => { values?: Record<string, unknown> } | undefined
}

/**
 * Read cached projection values through DSH's public service.
 *
 * `sessionProjections.getProjectionsFromCache` is the documented zero-I/O read
 * (DSH 0.3); reading `<DSH_HOME>/storages/session_projcache/...` directly is a
 * private-format dependency that can break with any cache/format bump.
 *
 * @param ctx - the Host context (must declare `sessionProjections` in inject).
 * @param header - the Session's stored header, the only identity witness.
 * @param keys - projection keys to read.
 * @returns the values, or undefined when the service or record is unavailable.
 */
export const readCachedProjections = (
  ctx: unknown,
  header: unknown,
  keys: readonly string[],
): Record<string, unknown> | undefined => {
  const service = (ctx as { sessionProjections?: SessionProjectionsLike } | undefined)?.sessionProjections
  if (typeof service?.getProjectionsFromCache !== 'function') return undefined
  try {
    return service.getProjectionsFromCache(header, keys, { acceptLowerFormatVersion: true })?.values
  } catch (error) {
    debugLog('sessions: projection cache read failed', { message: String(error) })
    return undefined
  }
}

/**
 * Headers remembered by the last openable-index refresh.
 *
 * `sessionHealth` is a SYNCHRONOUS check called from `makeSnapshot`, which runs
 * right after the async index refresh in both snapshot paths. Passing the
 * header from that refresh lets it use the public projection API without making
 * the snapshot async.
 */
let rememberedHeaders = new Map<string, unknown>()

/** Remember the Session headers from one listing (replaces the previous map). */
export const rememberSessionHeaders = (sessions: readonly StoredSessionLike[]): void => {
  const next = new Map<string, unknown>()
  for (const session of sessions) {
    const header = session?.header
    const id = typeof header?.id === 'string' ? header.id : ''
    if (id.length > 0) next.set(id, header)
  }
  rememberedHeaders = next
}

/** The header remembered for a Session, if the last listing saw it. */
export const getRememberedSessionHeader = (sessionId: string): unknown => rememberedHeaders.get(sessionId)

/** Forget remembered headers (tests, or a disposed plugin instance). */
export const forgetRememberedSessionHeaders = (): void => {
  rememberedHeaders = new Map()
}

/** Normalise a directory for prefix comparison: no trailing separator except root `/`. */
const normalize = (path: string): string => {
  const unified = path.replace(/\\/g, '/')
  if (/^\/+$/.test(unified)) return '/'
  return unified.replace(/\/+$/, '')
}

/** Whether `cwd` is `root` itself or a descendant of it. */
const isUnder = (cwd: string, root: string): boolean => {
  if (cwd.length === 0 || root.length === 0) return false
  let dir = normalize(cwd)
  let base = normalize(root)
  if (base.length === 0) return false
  if (process.platform === 'win32') {
    dir = dir.toLowerCase()
    base = base.toLowerCase()
  }
  if (base === '/') return dir.startsWith('/')
  return dir === base || dir.startsWith(`${base}/`)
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
      workspaceRegistry?: WorkspaceRegistryLike
    }
    if (typeof services.sessionPersistence?.list !== 'function') {
      return cached
    }

    try {
      const sessions = await services.sessionPersistence.list()
      // Keep the headers for the synchronous health check that runs in the same
      // snapshot request, so it can use the public projection cache API.
      rememberSessionHeaders(sessions)
      const roots = workspaceRoots(services.workspaceRegistry)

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
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]+$/

/** Resolve `<DSH_HOME>/storages/session_projcache/sessions/<id>.json` safely. */
export const resolveSessionProjFile = (sessionId: string): string | undefined => {
  if (typeof sessionId !== 'string' || !SAFE_SESSION_ID_RE.test(sessionId)) {
    return undefined
  }
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const baseDir = resolve(home, 'storages', 'session_projcache', 'sessions')
  const file = resolve(baseDir, `${sessionId}.json`)
  const rel = relative(baseDir, file)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || rel.length === 0) {
    return undefined
  }
  return file
}

export const readStoredSessionTitle: (sessionId: string) => string | undefined = (sessionId) => {
  try {
    const file = resolveSessionProjFile(sessionId)
    if (file === undefined) return undefined
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      record?: { rows?: { title?: { val?: unknown } } }
    }
    const title = parsed?.record?.rows?.title?.val
    return typeof title === 'string' && title.length > 0 ? title : undefined
  } catch {
    return undefined
  }
}

/**
 * Read a stored Session's title, preferring the public projection API.
 *
 * Falls back to the on-disk cache only when the Host does not expose
 * `sessionProjections` (tests, or a composition without the projection row).
 *
 * @param ctx - the Host context.
 * @param header - the Session's stored header.
 * @returns the title, or undefined when unavailable.
 */
export const readSessionTitle = (
  ctx: unknown,
  header: { id?: unknown; [key: string]: unknown } | undefined,
): string | undefined => {
  if (header === undefined) return undefined
  const values = readCachedProjections(ctx, header, ['title'])
  const title = values?.title
  if (typeof title === 'string' && title.length > 0) return title
  const id = typeof header.id === 'string' ? header.id : ''
  return id.length > 0 ? readStoredSessionTitle(id) : undefined
}
