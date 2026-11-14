/**
 * SessionBridge — the ONLY place in this plugin that touches the highest-risk
 * Host Session APIs (session creation, inbox injection, cancellation, rename,
 * Agent resolution).
 *
 * Tasks 6 and 7 call this class and never reach into `ctx.sessionController`
 * themselves. Keeping the risk here also keeps the class free of store/tools
 * imports: it is a thin adapter, not business logic.
 *
 * Shapes below were taken from `research/api-contract.md` §"最高风险结论" and
 * re-verified against the installed declaration files of
 * `@deepseek-ai/dsh-api-session-controller@0.2.1-rc.5` (the version pnpm
 * resolves for this workspace):
 *
 * - `SessionCreateRequest = { workspaceId?, cwd?, sessionId?, agentPreset? }`
 *   — there is NO `title` field; `cwd` is exclusive with `workspaceId`.
 * - `SessionCreateValue = { sessionId, agentPreset? }`.
 * - `SessionPromptRequest = { requestId, sessionId, mode: 'queue'|'steer',
 *   content: PromptContentPart[], clientTimeZone? }` — `requestId` is
 *   caller-minted and required; `prompt(request, signal)` takes a REQUIRED
 *   AbortSignal as its second argument; `content` is an array of content
 *   parts, not a string.
 * - `SessionPromptValue = { accepted: true }`.
 * - `cancel({ sessionId })` is synchronous and returns `{ accepted: true }`.
 * - `rename({ sessionId, title })` is the only way to set a title.
 * - `resolveAgent(sessionId)` returns `ApiSessionAgentResult = { agent } |
 *   { error }`.
 *
 * Form used: the Host SERVICE (`ctx.sessionController.*`), not the Remote
 * namespace (`ctx.remote.session.*`). This class already holds a `Context`,
 * and the service methods are the documented Host-side equivalent of the
 * Remote ones; going through `ctx.remote` would require a Remote transport
 * binding the Router does not own.
 *
 * Fallback path (documented, NOT implemented here — see the report):
 * `research/api-contract.md` offers `ctx.subagents.sendMessage(senderAgent,
 * childSessionId, ContentBlock[], { signal })` if create/prompt are
 * unavailable. It is not wired up because its `senderAgent` argument cannot be
 * supplied through this class's fixed public signatures, and turning Workers
 * into subagents changes them from top-level Sessions into Router sub-sessions
 * (an intentional spec §16 decision that is not this task's call). When the
 * service is missing, the class fails fast with an error that names this
 * fallback so the decision stays visible.
 */
import type { Context } from '@deepseek-ai/cordis'
import { randomBytes } from 'node:crypto'

export type SessionId = string

/** `SessionPromptRequest.mode` — delivery choice for one inbox prompt. */
export type PromptMode = 'queue' | 'steer'

/**
 * Structural mirror of `SessionCreateRequest` (no `title`, by contract).
 * Declared locally so this module stays importable without pulling the whole
 * DSH declaration graph into the plugin's compile face.
 */
export interface SessionCreateRequestLike {
  workspaceId?: string
  cwd?: string
  sessionId?: string
  agentPreset?: string
}

/** Structural mirror of `SessionCreateValue`. */
export interface SessionCreateValueLike {
  sessionId: SessionId
  agentPreset?: string
}

/** Structural mirror of the text member of `PromptContentPart`. */
export interface TextContentPart {
  type: 'text'
  text: string
}

/** Structural mirror of `SessionPromptRequest`. */
export interface SessionPromptRequestLike {
  requestId: string
  sessionId: SessionId
  mode: PromptMode
  content: readonly TextContentPart[]
  clientTimeZone?: string
}

/** Structural mirror of `SessionPromptValue`. */
export interface SessionPromptValueLike {
  accepted: true
}

/** Structural mirror of `SessionRenameRequest`. */
export interface SessionRenameRequestLike {
  sessionId: SessionId
  title: string
}

/** Structural mirror of `ApiSessionAgentResult`: a live Agent or a failure. */
export type ApiSessionAgentResultLike = { agent: unknown } | { error: unknown }

/**
 * The slice of the Host `sessionController` service this bridge depends on.
 * Every method matches the installed Host declaration; `rename` stays optional
 * so a deployment without it degrades to an actionable error instead of a
 * `TypeError`.
 */
export interface SessionControllerLike {
  create(request: SessionCreateRequestLike): Promise<SessionCreateValueLike>
  prompt(request: SessionPromptRequestLike, signal: AbortSignal): Promise<SessionPromptValueLike>
  cancel(request: { sessionId: SessionId }): { accepted: true }
  rename?(request: SessionRenameRequestLike): Promise<{ title: string; seq: number }>
  resolveAgent(sessionId: SessionId): Promise<ApiSessionAgentResultLike>
}

/** The Host context shape this class consumes. */
interface SessionBridgeHost {
  sessionController?: SessionControllerLike
}

/**
 * Mint the caller-side prompt identity (`SessionRequestId`) for one inject.
 * The contract types it as an opaque string and does not publish a format
 * (api-contract.md §未决 4), so a random, practically collision-free id is
 * used; uniqueness per call is what the Host reconciles against.
 */
const mintRequestId = (): string => `req-${randomBytes(8).toString('hex')}`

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
   * Resolve the Host session service, or fail with an error that names the
   * documented `subagents.sendMessage` fallback.
   */
  private host(): SessionControllerLike {
    const host = this.ctx as unknown as SessionBridgeHost
    const controller = host?.sessionController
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
   * field, and `cwd`+`workspaceId` are the only placement inputs. Set a title
   * afterwards with {@link rename}.
   */
  async createWorkerSession(taskId: string, preset: string, cwd: string): Promise<SessionId> {
    const controller = this.host()
    // SessionCreateRequest: { workspaceId?, cwd?, sessionId?, agentPreset? }.
    // Exactly `agentPreset` + `cwd` — never `title`, never `workspaceId`.
    const request: SessionCreateRequestLike = { agentPreset: preset, cwd }
    const value = await controller.create(request)
    if (!value || typeof value.sessionId !== 'string' || value.sessionId.length === 0) {
      throw new Error(
        `SessionBridge.createWorkerSession: host returned no sessionId for task "${taskId}"`,
      )
    }
    return value.sessionId
  }

  /**
   * Deliver a plain string into an arbitrary Session's inbox.
   *
   * The string is wrapped as a single `{ type: 'text', text }` content part and
   * a fresh `requestId` is minted per call, because `SessionPromptRequest`
   * requires both. `mode` defaults to `'queue'` (never interrupts a running
   * turn); pass `'steer'` to redirect one.
   */
  async inject(sessionId: SessionId, content: string, mode: PromptMode = 'queue'): Promise<void> {
    // SessionPromptRequest.content: "At least one non-whitespace text part or
    // attachment." Fail here rather than at the Host.
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new Error(
        `SessionBridge.inject: content for session "${sessionId}" must contain at least one ` +
          'non-whitespace text part',
      )
    }
    const controller = this.host()
    const request: SessionPromptRequestLike = {
      requestId: mintRequestId(),
      sessionId,
      mode,
      content: [{ type: 'text', text: content }],
    }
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
    this.host().cancel({ sessionId })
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
    await controller.rename({ sessionId, title })
  }

  /**
   * Resolve a Session identity to its live Agent.
   *
   * The Host returns the `{ agent } | { error }` union; the bridge unwraps it
   * so callers never branch on a Host-internal shape — a failure is thrown.
   */
  async resolveAgent(sessionId: SessionId): Promise<unknown> {
    const controller = this.host()
    const result = await controller.resolveAgent(sessionId)
    if (result && typeof result === 'object' && 'agent' in result) {
      return (result as { agent: unknown }).agent
    }
    const failure = result && typeof result === 'object' ? (result as { error?: unknown }).error : result
    throw new Error(
      `SessionBridge.resolveAgent: could not resolve an Agent for session "${sessionId}": ` +
        describeFailure(failure),
    )
  }
}
