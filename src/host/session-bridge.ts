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
import { describeError } from '../core/errors.ts'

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
 * Request ids this plugin minted for `inject`.
 *
 * An injected message re-enters the SAME `agent/inbox/inserted` event the Fast
 * Path listens to, so without this ledger the plugin's own reports, replies and
 * reminders are mistaken for human requests. A report could then be delivered
 * into whichever Worker the panel had selected, and the Router would never see
 * it. The Host records the requestId on the message's `source.rpcId`.
 */
const touchBounded = <V>(map: Map<string, V>, key: string, value: V, limit: number): void => {
  // Delete first so refreshing an existing key moves it to the newest position
  // instead of leaving it vulnerable to FIFO eviction.
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  if (map.size <= limit) return
  const excess = map.size - limit
  let dropped = 0
  for (const oldKey of map.keys()) {
    if (dropped >= excess) break
    map.delete(oldKey)
    dropped++
  }
}

const injectedRequestIds = new Map<string, number>()
/**
 * Cap kept generous because Worker/Reviewer `agent/pre-step` now consults this
 * ledger too; a burst of injections must not evict still-queued prompt ids.
 */
const INJECTED_LIMIT = 4096

/**
 * Sessions whose active turn was just cancelled by THIS plugin (Watchdog,
 * WorkerManager.stop, ReviewManager, etc.). DSH emits `turn/end` with
 * `{ kind: 'aborted', reason: { kind: 'user' } }` for both UI Stop clicks and
 * `sessionController.cancel`, so this ledger lets `session/event` distinguish
 * plugin-initiated cancels from the user clicking Stop in the Worker UI.
 */
const pluginCancelAt = new Map<string, number>()
const PLUGIN_CANCEL_TTL_MS = 30_000
const PLUGIN_CANCEL_LIMIT = 512

export const markPluginCancel = (sessionId: string): void => {
  touchBounded(pluginCancelAt, sessionId, Date.now(), PLUGIN_CANCEL_LIMIT)
}

export const clearPluginCancel = (sessionId: string): void => {
  pluginCancelAt.delete(sessionId)
}

export const consumePluginCancel = (sessionId: string): boolean => {
  const at = pluginCancelAt.get(sessionId)
  if (at === undefined) return false
  pluginCancelAt.delete(sessionId)
  return Date.now() - at <= PLUGIN_CANCEL_TTL_MS
}

/** Whether this requestId belongs to a message the plugin injected itself. */
export const isInjectedRequest = (requestId: string): boolean =>
  injectedRequestIds.has(requestId)

/** Record a minted requestId (evicting the least-recently-recorded past the cap). */
export const rememberInjectedRequest = (requestId: string): void => {
  touchBounded(injectedRequestIds, requestId, Date.now(), INJECTED_LIMIT)
}

/**
 * Present a public plain-string id as the Host's branded `SessionId`.
 * The brand is compile-time only, so this is a no-op at runtime (it is exactly
 * what `brandString` from `@deepseek-ai/dsh-brand` does, which is not a direct
 * dependency of this plugin). This is the only cast in the module.
 */
const asHostSessionId = (sessionId: SessionId): HostSessionId => sessionId as HostSessionId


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
    const sessionId = value.sessionId as SessionId
    // Join the owning workspace, or the GUI shows the session as "ungrouped":
    // membership comes from the workspace's own session list, not from the cwd.
    // This now succeeds because the session's cwd IS the workspace root — the
    // earlier attempts failed precisely because it was `<root>/tasks/<taskId>`.
    await this.attachToOwningWorkspace(sessionId, cwd)
    return sessionId
  }

  /**
   * Add a Session to the Workspace whose root IS its cwd.
   *
   * Best-effort: a launch must not fail because the workspace bookkeeping did.
   * A child cwd (the old per-task layout) resolves to no workspace, which is
   * reported and skipped rather than thrown.
   *
   * @param sessionId - the session to register.
   * @param cwd - the session's working directory (the workspace root).
   */
  private async attachToOwningWorkspace(sessionId: SessionId, cwd: string): Promise<void> {
    const registry = (this.ctx as unknown as {
      workspaceRegistry?: {
        resolveByPath?: (path: string) => Promise<unknown> | unknown
      }
    }).workspaceRegistry
    if (typeof registry?.resolveByPath !== 'function') return
    try {
      const workspace = (await registry.resolveByPath(cwd)) as
        | { attachSession?: (id: SessionId) => Promise<void> | void; id?: unknown }
        | undefined
      if (workspace === undefined || workspace === null) {
        debugLog('workspace: no workspace owns the session cwd', { sessionId, cwd })
        return
      }
      if (typeof workspace.attachSession !== 'function') return
      await workspace.attachSession(sessionId)
      debugLog('workspace: session attached', { sessionId, cwd, workspace: workspace.id ?? null })
    } catch (error) {
      // Surfaced, never fatal: the Task can still run, it just will not be
      // listed in the sidebar group.
      debugLog('workspace: attach failed', { sessionId, message: String(error) })
    }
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
    const requestId = mintRequestId()
    rememberInjectedRequest(requestId)
    const request: SessionPromptRequest = {
      requestId,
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
    markPluginCancel(sessionId)
    try {
      this.host().cancel({ sessionId: asHostSessionId(sessionId) })
    } catch (error) {
      clearPluginCancel(sessionId)
      throw error
    }
  }

  /**
   * Best-effort archive of a session in DSH's workspace registry.
   *
   * Deliberately omits `stopActivity: true`: only finished/non-running task
   * sessions should be archived on removal, and missing/already-archived/active
   * errors are logged rather than aborting task removal.
   */
  async archiveSession(sessionId: SessionId): Promise<boolean> {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) return false
    const carrier = this.ctx as unknown as {
      get?: (name: string) => unknown
      workspaceRegistry?: { archiveSession?: (id: HostSessionId) => Promise<void> | void }
    }
    let registry: typeof carrier.workspaceRegistry
    if (typeof carrier.get === 'function') {
      try {
        registry = carrier.get('workspaceRegistry') as typeof carrier.workspaceRegistry
      } catch (error) {
        debugLog('workspace: ctx.get("workspaceRegistry") threw', { sessionId, message: String(error) })
      }
    }
    if (registry === undefined) {
      registry = carrier.workspaceRegistry
    }
    if (typeof registry?.archiveSession !== 'function') {
      debugLog('workspace: archiveSession unavailable on workspaceRegistry', { sessionId })
      return false
    }
    try {
      await registry.archiveSession(asHostSessionId(sessionId))
      debugLog('workspace: session archived', { sessionId })
      return true
    } catch (error) {
      debugLog('workspace: archive skipped or failed', { sessionId, message: String(error) })
      return false
    }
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
   * Apply one Session-local model selection.
   *
   * Deliberately NOT `sessionController.selectModel`: that method also calls
   * `agentDefaultModel.saveSelection(selected)`, so dispatching one light-tier
   * Worker would overwrite the user's global default model. Resolve the Agent
   * and append the Session-local selection with `agent.model.select` instead.
   *
   * `ctx.llm.resolveCallConfig` is used when present to validate the model
   * before recording it. A failure leaves the preset's default model in place.
   *
   * @param sessionId - the Worker Session to configure.
   * @param selection - provider, model, and optional reasoning effort.
   */
  async selectModel(
    sessionId: SessionId,
    selection: { provider: string; model: string; reasoningEffort?: string },
  ): Promise<void> {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
      throw new Error('SessionBridge.selectModel: sessionId must be a non-empty string')
    }
    if (typeof selection.provider !== 'string' || selection.provider.trim().length === 0) {
      throw new Error('SessionBridge.selectModel: provider must be a non-empty string')
    }
    if (typeof selection.model !== 'string' || selection.model.trim().length === 0) {
      throw new Error('SessionBridge.selectModel: model must be a non-empty string')
    }
    const selectionWithOptionalEffort = {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined || selection.reasoningEffort.trim().length === 0
        ? {}
        : { reasoningEffort: selection.reasoningEffort }),
    }
    // Validate availability/capability without recording anything globally.
    const services = this.ctx as unknown as {
      get?: (name: string) => unknown
      llm?: { resolveCallConfig?: (selected: unknown) => Promise<unknown> | unknown }
    }
    // Cordis refuses a direct property read on an undeclared service. Prefer
    // `ctx.get('llm')` (which works without inject) and keep the property read
    // only for plain test stubs that have no `get`.
    let llm: typeof services.llm
    if (typeof services.get === 'function') {
      llm = services.get('llm') as typeof services.llm
    } else {
      llm = services.llm
    }
    if (typeof llm?.resolveCallConfig === 'function') {
      await llm.resolveCallConfig(selectionWithOptionalEffort)
    }
    const agent = await this.resolveAgent(sessionId) as {
      model?: { select?: (selected: { provider: string; model: string; reasoningEffort?: string }) => void }
    }
    if (typeof agent?.model?.select !== 'function') {
      throw new Error(
        `SessionBridge.selectModel: the Agent for session "${sessionId}" exposes no model.select`,
      )
    }
    agent.model.select(selectionWithOptionalEffort)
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
        describeError(failure),
    )
  }
}
