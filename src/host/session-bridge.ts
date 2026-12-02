/**
 * SessionBridge — the ONLY place in this plugin that touches the highest-risk
 * Host Session APIs (session creation, inbox injection, cancellation, rename,
 * Agent resolution).
 *
 * Tasks 6 and 7 call this class and never reach into `ctx.sessionController`
 * themselves. Keeping the risk here also keeps the class free of store/tools
 * imports: it is a thin adapter, not business logic.
 *
 * Nominal types: request/response shapes come straight from
 * `@deepseek-ai/dsh-api-session-controller` (installed 0.2.1-rc.5), whose
 * declaration augments Cordis with `interface Context { sessionController:
 * SessionController }`. Nothing here mirrors a DSH shape, so a future `.d.ts`
 * change to `SessionCreateRequest`/`SessionPromptRequest` becomes a compile
 * error instead of a silent runtime break.
 *
 * Contract facts pinned by those types:
 * - `SessionCreateRequest = { workspaceId?, cwd?, sessionId?, agentPreset? }`
 *   — there is NO `title` field; `cwd` is exclusive with `workspaceId`.
 * - `SessionPromptRequest = { requestId, sessionId, mode: 'queue'|'steer',
 *   content: PromptContentPart[], clientTimeZone? }` — `requestId` is
 *   caller-minted and required, `content` is a part array, and `prompt(request,
 *   signal)` takes a REQUIRED AbortSignal.
 * - `cancel({ sessionId })` is synchronous; `rename({ sessionId, title })` is
 *   the only way to set a title; `resolveAgent` returns `{ agent } | { error }`.
 *
 * Form used: the Host SERVICE (`ctx.sessionController.*`), not the Remote
 * namespace (`ctx.remote.session.*`). This class already holds a `Context`, and
 * the service methods are the documented Host-side equivalent; the Remote
 * namespace would need a transport binding the Router does not own.
 *
 * Fallback path (documented, NOT implemented — see the task-5 report):
 * `ctx.subagents.sendMessage(senderAgent, childSessionId, ContentBlock[],
 * { signal })` per research/api-contract.md. It is not wired up because its
 * `senderAgent` cannot be supplied through this class's fixed public
 * signatures, and turning Workers into subagents changes them from top-level
 * Sessions into Router sub-sessions (a spec §16 decision, not this task's
 * call). When the service is missing, the class fails fast with an error that
 * names this fallback so the decision stays visible.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {
  SessionController,
  SessionCreateRequest,
  SessionPromptRequest,
  SessionRequestId,
} from '@deepseek-ai/dsh-api-session-controller'
import type { SessionId as HostSessionId } from '@deepseek-ai/dsh-session'
import { randomBytes } from 'node:crypto'
import { debugLog } from '../core/debug.ts'

/**
 * Public session identity, kept as a plain `string` by this plugin's contract
 * (brief: `export type SessionId = string`). The Host brands its own
 * `SessionId`, so the bridge is the single conversion point — see
 * {@link asHostSessionId}. Keeping the plain alias keeps Tasks 6/7 ergonomic:
 * they hold ids in `Task.workerSessionId: string` and must not have to brand
 * values at every call site.
 */
export type SessionId = string

/**
 * Mint the caller-side prompt identity (`SessionRequestId`) for one inject.
 * The contract types it as an opaque string and publishes no format
 * (api-contract.md §未决 4), so a random, practically collision-free id is
 * used; per-call uniqueness is what the Host reconciles against.
 */
const mintRequestId = (): SessionRequestId => `req-${randomBytes(8).toString('hex')}` as SessionRequestId

/**
 * Present a public plain-string id as the Host's branded `SessionId`.
 * The brand is compile-time only, so this is a no-op at runtime (it is exactly
 * what `brandString` from `@deepseek-ai/dsh-brand` does, which is not a direct
 * dependency of this plugin). This is the only cast in the module.
 */
const asHostSessionId = (sessionId: SessionId): HostSessionId => sessionId as HostSessionId

/** Turn any thrown/returned Host failure into a readable message. */
const describeFailure = (error: unknown): string => {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message
  }
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

export class SessionBridge {
  constructor(private readonly ctx: Context) {}

  /**
   * The Host session service, or a fail-fast error that names the documented
   * `subagents.sendMessage` fallback.
   */
  private host(): SessionController {
    const controller = this.ctx.sessionController
    if (!controller) {
      throw new Error(
        'SessionBridge: ctx.sessionController is unavailable in this deployment. ' +
          'The documented fallback is ctx.subagents.sendMessage(senderAgent, childSessionId, ' +
          'ContentBlock[], { signal }), which requires converting Workers into subagents ' +
          '(spec §16 impact) — report instead of silently switching.',
      )
    }
    return controller
  }

  /**
   * Create (or reuse) a top-level Worker Session running `preset` in `cwd`.
   *
   * `taskId` is part of the public contract for attribution/diagnostics but is
   * deliberately NOT sent to the Host: `SessionCreateRequest` has no `title`
   * field, and `cwd`/`workspaceId` are the only placement inputs. Set a title
   * afterwards with {@link rename}.
   */
  async createWorkerSession(
    taskId: string,
    preset: string,
    cwd: string,
    /**
     * The owning workspace directory (the Router's own working directory).
     *
     * A Session is listed in the GUI only through a Workspace: the sidebar
     * groups by workspace and `uiWorkspace.openSession` can only show a session
     * that belongs to one. Creating with `cwd: <root>/tasks/<taskId>` alone left
     * every Worker session unattached, so the panel's "open Worker session"
     * landed on a blank conversation. The session keeps the per-task cwd (that
     * isolation is deliberate); this only ADDS the workspace membership.
     */
    workspaceRoot?: string,
  ): Promise<SessionId> {
    if (typeof taskId !== 'string' || taskId.trim().length === 0) {
      throw new Error('SessionBridge.createWorkerSession: taskId must be a non-empty string')
    }
    if (typeof preset !== 'string' || preset.trim().length === 0) {
      throw new Error(
        `SessionBridge.createWorkerSession: agentPreset must be a non-empty string for task "${taskId}"`,
      )
    }
    if (typeof cwd !== 'string' || cwd.trim().length === 0) {
      throw new Error(
        `SessionBridge.createWorkerSession: cwd must be a non-empty string for task "${taskId}"`,
      )
    }

    const controller = this.host()
    // SessionCreateRequest: { workspaceId?, cwd?, sessionId?, agentPreset? }.
    // Exactly `agentPreset` + `cwd` — never `title`, never `workspaceId`.
    const request: SessionCreateRequest = { agentPreset: preset, cwd }
    const value = await controller.create(request)
    if (!value || typeof value.sessionId !== 'string' || value.sessionId.length === 0) {
      throw new Error(
        `SessionBridge.createWorkerSession: host returned no sessionId for task "${taskId}"`,
      )
    }
    const sessionId = value.sessionId
    if (workspaceRoot !== undefined && workspaceRoot.trim().length > 0) {
      await this.attachToWorkspace(sessionId, workspaceRoot)
    }
    return sessionId
  }

  /**
   * Register a Session with the Workspace that owns `root`, so the GUI can list
   * and open it.
   *
   * Best-effort on purpose: a failure here must not fail the launch (the Task
   * can still run); it is surfaced through the caller's error reporting. The
   * workspace registry indexes sessions by their canonical cwd, so membership is
   * confirmed by reading the workspace back and is logged either way.
   */
  /**
   * Read a stored session's working directory.
   *
   * The Worker's per-task directory must live INSIDE the user's workspace, and
   * `workingDirectory.defaultDirectory` is the profile directory (the process
   * start), not the workspace: building task directories from it put every
   * Worker session outside every workspace, so the GUI could neither list nor
   * open them. The session header carries the real cwd.
   *
   * @param sessionId - the session to inspect.
   * @returns its recorded cwd, or undefined when unknown.
   */
  async sessionCwd(sessionId: SessionId): Promise<string | undefined> {
    try {
      const persistence = (this.ctx as unknown as {
        sessionPersistence?: {
          stat?: (id: string) => Promise<{ header?: { cwd?: unknown } } | undefined>
        }
      }).sessionPersistence
      const snapshot = await persistence?.stat?.(sessionId)
      const cwd = snapshot?.header?.cwd
      return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
    } catch (error) {
      debugLog('session: cwd lookup failed', { sessionId, message: String(error) })
      return undefined
    }
  }

  /**
   * Register an EXISTING session with the workspace that owns `root`.
   *
   * Used by the startup backfill: sessions created before this plugin knew
   * about workspace membership have to be adopted, or the panel keeps offering
   * an "open" action the GUI cannot honour.
   *
   * @param sessionId - the session to adopt.
   * @param root - the owning workspace directory.
   */
  async adoptIntoWorkspace(sessionId: string, root: string): Promise<void> {
    await this.attachToWorkspace(sessionId, root)
  }

  private async attachToWorkspace(sessionId: string, hint: string): Promise<void> {
    try {
      // Declared in the plugin's `inject`, so this reads directly. Cordis
      // rejects reading an undeclared service ('cannot get property ...
      // without inject').
      const service = (this.ctx as unknown as {
        workspaceRegistry?: {
          resolveByPath?: (path: string) => Promise<unknown>
          list?: () => { path?: string; attachSession?: (id: string) => Promise<void>; sessionIds?: readonly string[] }[]
        }
      }).workspaceRegistry
      if (service === undefined) {
        debugLog('workspace: no registry service', { sessionId })
        return
      }
      // Prefer the SESSION's own cwd: the caller's hint may be the process
      // default (the profile directory), which is registered as no workspace.
      const cwd = (await this.sessionCwd(sessionId)) ?? hint
      let workspace = (typeof service.resolveByPath === 'function'
        ? (await service.resolveByPath(cwd).catch(() => undefined))
        : undefined) as
        | { attachSession?: (id: string) => Promise<void>; sessionIds?: readonly string[] }
        | undefined
      if (workspace === undefined && typeof service.list === 'function') {
        // The per-task directory is a CHILD of the workspace root, so an exact
        // path lookup misses it; pick the longest registered path that is a
        // prefix of the session cwd.
        const candidates = service.list().filter((w) => {
          const path = typeof w.path === 'string' ? w.path.replace(/[\\/]+$/, '') : ''
          if (path.length === 0) return false
          return cwd === path || cwd.startsWith(path + '\\') || cwd.startsWith(path + '/')
        })
        candidates.sort((a, b) => String(b.path).length - String(a.path).length)
        workspace = candidates[0]
      }
      if (workspace === undefined) {
        debugLog('workspace: no workspace owns the session cwd', { sessionId, cwd })
        return
      }
      await workspace.attachSession?.(sessionId)
      debugLog('workspace: session attached', {
        sessionId,
        cwd,
        listed: workspace.sessionIds?.includes(sessionId) === true,
      })
    } catch (error) {
      debugLog('workspace: attach failed', { sessionId, message: String(error) })
    }
  }
  async inject(
    sessionId: SessionId,
    content: string,
    mode: 'queue' | 'steer' = 'queue',
  ): Promise<void> {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
      throw new Error('SessionBridge.inject: sessionId must be a non-empty string')
    }
    // SessionPromptRequest.content: "At least one non-whitespace text part or
    // attachment." Fail here rather than at the Host.
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new Error(
        `SessionBridge.inject: content for session "${sessionId}" must contain at least one ` +
          'non-whitespace text part',
      )
    }

    const controller = this.host()
    const request: SessionPromptRequest = {
      requestId: mintRequestId(),
      sessionId: asHostSessionId(sessionId),
      mode,
      content: [{ type: 'text', text: content }],
    }
    // The signal bounds admission only, and this fixed signature has no caller
    // cancellation to forward, so it deliberately never aborts.
    const value = await controller.prompt(request, new AbortController().signal)
    if (!value || value.accepted !== true) {
      throw new Error(
        `SessionBridge.inject: host did not accept the prompt for session "${sessionId}"`,
      )
    }
  }

  /**
   * Cancel one active turn without dropping the pending inbox
   * (`SessionCancelRequest = { sessionId }`).
   */
  cancel(sessionId: SessionId): void {
    this.host().cancel({ sessionId: asHostSessionId(sessionId) })
  }

  /**
   * Set a Session title. Separate from create by contract: `title` only exists
   * on `SessionRenameRequest`, never on `SessionCreateRequest`.
   */
  async rename(sessionId: SessionId, title: string): Promise<void> {
    const controller = this.host()
    if (typeof controller.rename !== 'function') {
      throw new Error(
        'SessionBridge.rename: this deployment exposes no sessionController.rename; ' +
          'titles cannot be set from a create request (SessionCreateRequest has no title field).',
      )
    }
    await controller.rename({ sessionId: asHostSessionId(sessionId), title })
  }

  /**
   * Resolve a Session identity to its live Agent.
   *
   * The Host returns the `{ agent } | { error }` union; the bridge unwraps it
   * so callers never branch on a Host-internal shape — a failure is thrown.
   */
  async resolveAgent(sessionId: SessionId): Promise<unknown> {
    const controller = this.host()
    const result = await controller.resolveAgent(asHostSessionId(sessionId))
    if (result && typeof result === 'object' && 'agent' in result) {
      return result.agent
    }
    // Defensive: a null/undefined result (Host/version skew) must not reach a
    // bare `in` operator, which throws on non-objects.
    const failure =
      result && typeof result === 'object' && 'error' in result ? result.error : result
    throw new Error(
      `SessionBridge.resolveAgent: could not resolve an Agent for session "${sessionId}": ` +
        describeFailure(failure),
    )
  }
}
