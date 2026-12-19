/**
 * Deciding what a session IS: a Router, a Worker, or neither.
 *
 * Every host event that carries an Agent funnels through here — `agent/created`,
 * the preset-selected commit, and `agent/pre-step`. Classification is therefore
 * RE-ENTERED, and the work is split by whether it can be done once:
 *
 * - scoping the preset mask and registering the prompt are one-shot;
 * - the per-Task allow list and the path guard need the Task→Session link, which
 *   the Host writes AFTER announcing the Agent, so they retry on every pass.
 *
 * That split is the whole design, and getting it wrong is silent: doing the
 * per-Task work inside the one-shot block left Workers with unguarded paths and an
 * ignored allow list, because the link never existed on the only pass that ran.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { PluginConfig } from '../config.ts'
import type { TaskStore } from '../core/store.ts'
import type { RouterRegistry } from './router-registry.ts'
import type { ReportRelay } from './report-relay.ts'
import type { ToolRegistryLike } from './tool-path-guard.ts'
import { guardFileTools } from './tool-path-guard.ts'
import { registerReviewerPrompt, registerRouterPrompt, registerWorkerPrompt } from './prompts.ts'
import { debugLog } from '../core/debug.ts'

/** Tools each role must not see. */
export const ROUTER_TOOLS = ['router_route', 'router_read', 'router_reply'] as const
export const WORKER_TOOLS = ['worker_ack', 'worker_report', 'worker_handback'] as const
export const DEFAULT_REVIEW_ALLOW_LIST = ['read', 'glob', 'grep', 'read_image'] as const
const REVIEW_FORBIDDEN_TOOLS = new Set<string>([
  ...ROUTER_TOOLS,
  ...WORKER_TOOLS,
  'review_report',
  'write',
  'edit',
  'apply_patch',
  'bash',
  'pwsh',
  'delete',
  'move',
  'copy',
  'mkdir',
])

export type AgentRole = 'router' | 'worker' | 'reviewer'

/** What one session has already had done to it. */
interface Classified {
  role?: AgentRole
  scoped?: boolean
  scopedForPreset?: string
  prompted?: boolean
  pathGuarded?: boolean
  listed?: boolean
  reviewToolRegistered?: boolean
  scopedDisposer?: () => void
  promptDisposer?: () => void
  allowDisposer?: () => void
  reviewToolDisposer?: () => void
  pathGuardDisposers?: Array<() => void>
}

const resetSessionClassification = (done: Classified): void => {
  try { done.scopedDisposer?.() } catch { /* ignore */ }
  try { done.promptDisposer?.() } catch { /* ignore */ }
  try { done.allowDisposer?.() } catch { /* ignore */ }
  try { done.reviewToolDisposer?.() } catch { /* ignore */ }
  for (const dispose of done.pathGuardDisposers ?? []) {
    try { dispose() } catch { /* ignore */ }
  }
  delete done.scopedDisposer
  delete done.promptDisposer
  delete done.allowDisposer
  delete done.reviewToolDisposer
  delete done.pathGuardDisposers
  done.scoped = false
  done.scopedForPreset = undefined
  done.prompted = false
  done.listed = false
  done.pathGuarded = false
  done.reviewToolRegistered = false
}

/** Everything the classifier reaches outside itself. */
export interface ClassifierDeps {
  /** The plugin context (only `tools` is read, for the path guard). */
  ctx: unknown
  store: TaskStore
  cfg: PluginConfig
  registry: RouterRegistry
  relay: ReportRelay
  /** Task id → the directory its Worker owns. */
  workDirs: Map<string, string>
  /** Deliver queued handed-back messages now that a Router exists. */
  flushSlowPathFor: (sessionId: string) => void
  /** Independent read-only review session lookup and scoped `review_report` tool. */
  review?: {
    getSession: (sessionId: string) => {
      taskId: string
      runId: string
      taskDir?: string
      workspaceRoot?: string
    } | undefined
    toolDef: ToolDefinition
    onScopeFailed?: (sessionId: string, reason: string) => void
  }
  /** Report a failure that should reach the Host console. */
  onError: (error: unknown) => void
}

/** The classifier's one public entry point. */
export interface AgentClassifier {
  /** Classify from an Agent object (the shape every host event carries). */
  classifyFromAgent: (agent: unknown, presetHint?: string) => void
  /** Whether a review session has successfully enforced strict allow-only read-only tool scoping. */
  isReviewerScoped: (sessionId: string) => boolean
  /** Role currently classified for a live session, if any. */
  roleOf: (sessionId: string) => AgentRole | undefined
  /**
   * Forget what was done for a session that has gone away.
   *
   * Held per session id and never cleared, the ledger would grow for the life of
   * the process; and a re-created session with a reused id would skip the one-shot
   * steps because it looked already done.
   *
   * @param sessionId - the disposed session.
   */
  forget: (sessionId: string) => void
}

/**
 * Build the classifier.
 *
 * @param deps - everything it reaches outside itself.
 * @returns the entry point every host listener calls.
 */
export const createAgentClassifier = (deps: ClassifierDeps): AgentClassifier => {
  const { ctx, store, cfg, registry, relay, workDirs, flushSlowPathFor, review, onError } = deps
  const classified = new Map<string, Classified>()
  let routerWarned = false

  const presetsOf = (ctx as unknown as {
    agentPresets?: { presetForSession?: (session: unknown) => string | null }
  }).agentPresets

  /**
   * The Task directory of the Task that owns this Worker session.
   *
   * Mirrors `WorkerManager.ensureTaskDirectory`; a path is all this needs, so
   * creating the directory here would only risk a race.
   */
  const workerTaskDirectory = (sessionId: string): string | undefined => {
    const taskId = store.findByWorkerSession(sessionId)
    if (taskId === undefined) return undefined
    // The directory WorkerManager actually created. Guessing it from
    // `workingDirectory.defaultDirectory` would be WRONG: that is the profile
    // directory, not the workspace.
    return workDirs.get(taskId)
  }

  /**
   * The global-tool allow list for one Worker session's Task type.
   *
   * The Worker never receives its Task id through a channel this module can read
   * at classification time, so the assignment is the lookup: the Task that owns
   * this Worker session carries the type that selects the role.
   */
  const workerAllowedTools = (sessionId: string): string[] | undefined => {
    const taskId = store.findByWorkerSession(sessionId)
    if (taskId === undefined) return undefined
    const type = store.getTask(taskId)?.type
    if (type === undefined) return undefined
    const allow = cfg.roleMap[type]?.toolAllowList
    if (allow === undefined || allow.length === 0) return undefined
    // Always preserve WORKER_TOOLS so a role allow list never hides the Worker's
    // own ack/report/handback reporting channel.
    return [...new Set([...allow, ...WORKER_TOOLS])]
  }

  const classifyAgent = (
    agent: { session?: { id?: unknown }; ctx?: Context } | null | undefined,
    presetHint?: string,
  ): void => {
    const sessionId = String(agent?.session?.id ?? '')
    if (!sessionId) {
      debugLog('classify: no session id')
      return
    }
    if (!agent?.ctx) {
      // The trigger fired without a live agent context (e.g. a commit for a
      // session whose agent was already disposed). Nothing to register on; a later
      // trigger with the agent in hand will finish the job.
      debugLog('classify: no agent ctx', { sessionId, presetHint })
      return
    }
    const preset = presetHint ?? presetsOf?.presetForSession?.(agent.session) ?? ''

    // A session that WAS the Router and has switched to another preset must LOSE
    // the role. Registration is otherwise set once and kept for the life of the
    // process, so a session the user changed to `standard` kept receiving report
    // injections — and kept its unrestricted tool surface. Checked BEFORE the
    // early return below, which is what made it invisible: a non-plugin preset
    // returned before any cleanup could run.
    if (registry.isRouter(sessionId) && preset !== cfg.routerPreset) {
      debugLog('classify: the router session changed preset; unregistering it', { sessionId, preset })
      registry.unregister(sessionId)
    }

    const done = classified.get(sessionId) ?? {}
    if (preset !== cfg.routerPreset && preset !== cfg.workerPreset) {
      if (done.role !== undefined) {
        resetSessionClassification(done)
        classified.delete(sessionId)
      }
      debugLog('classify: preset not ours', { sessionId, preset })
      return
    }

    // 0. Independent read-only Reviewer branch (uses `workerPreset` for session
    //    creation, identified via `reviewSessions` rather than `task.assignments`).
    const reviewInfo = preset === cfg.workerPreset ? review?.getSession(sessionId) : undefined
    if (reviewInfo !== undefined && review !== undefined) {
      if (done.role === 'worker' || done.role === 'router') {
        // Unwind any prior Router/Worker restrictions, prompts, allowLists, and path guards.
        resetSessionClassification(done)
      }
      done.role = 'reviewer'
      done.scopedForPreset = preset
      const agentTools = (agent.ctx as unknown as {
        tools?: { restrict?: (f: unknown) => unknown; register?: (d: unknown) => unknown }
      }).tools
      if (!done.reviewToolRegistered && typeof agentTools?.register === 'function') {
        try {
          const disposer = agentTools.register(review.toolDef)
          if (typeof disposer === 'function') done.reviewToolDisposer = disposer as () => void
          done.reviewToolRegistered = true
        } catch (error) {
          debugLog('classify: review tool registration threw', { sessionId, message: String(error) })
          onError(error)
        }
      }
      if (!done.scoped) {
        if (typeof agentTools?.restrict !== 'function') {
          const reason = 'cannot enforce read-only allowlist: agent tools.restrict is unavailable'
          debugLog('classify: reviewer scope failed closed', { sessionId, taskId: reviewInfo.taskId, reason })
          classified.set(sessionId, done)
          review.onScopeFailed?.(sessionId, reason)
          return
        }
        const configuredAllow = cfg.review?.toolAllowList !== undefined && cfg.review.toolAllowList.length > 0
          ? cfg.review.toolAllowList
          : [...DEFAULT_REVIEW_ALLOW_LIST]
        const sanitized = [...new Set(configuredAllow)].filter((tool) => !REVIEW_FORBIDDEN_TOOLS.has(tool))
        const candidateAllow = sanitized.length > 0 ? sanitized : [...DEFAULT_REVIEW_ALLOW_LIST]
        // Preset-provided tools (`read`, `glob`, `grep`, `read_image`) live in the
        // Worker preset scope, NOT the unscoped global layer. Passing `agent` as the
        // scope key (per DSH ToolsService.get/getAll) resolves inherited preset tools.
        type ScopedToolLookup = {
          get?: (name: string, scope?: unknown) => unknown
          getAll?: (scope?: unknown) => ReadonlyArray<{ name: string }>
        }
        const scopedAgentTools = agentTools as ScopedToolLookup
        const globalTools = (ctx as unknown as { tools?: ScopedToolLookup }).tools
        const hasToolLookup =
          typeof scopedAgentTools?.get === 'function'
          || typeof globalTools?.get === 'function'
          || typeof scopedAgentTools?.getAll === 'function'
          || typeof globalTools?.getAll === 'function'
        let effectiveAllow = candidateAllow
        const visibleNames = new Set<string>()
        const lookupErrors: string[] = []
        if (hasToolLookup) {
          const recordLookupError = (source: string, error: unknown): void => {
            if (lookupErrors.length < 5) lookupErrors.push(`${source}: ${String(error)}`)
          }
          const collectFrom = (label: string, lookup: ScopedToolLookup | undefined) => {
            if (typeof lookup?.getAll !== 'function') return
            try {
              for (const def of lookup.getAll(agent)) {
                if (def && typeof def.name === 'string') visibleNames.add(def.name)
              }
            } catch (error) {
              recordLookupError(`${label}.getAll`, error)
            }
          }
          collectFrom('agentTools', scopedAgentTools)
          collectFrom('globalTools', globalTools)
          const isAvailable = (tool: string): boolean => {
            if (visibleNames.has(tool)) return true
            try {
              if (typeof scopedAgentTools?.get === 'function' && scopedAgentTools.get(tool, agent) !== undefined) {
                return true
              }
            } catch (error) {
              recordLookupError(`agentTools.get(${tool})`, error)
            }
            try {
              if (typeof globalTools?.get === 'function' && globalTools.get(tool, agent) !== undefined) {
                return true
              }
            } catch (error) {
              recordLookupError(`globalTools.get(${tool})`, error)
            }
            return false
          }
          effectiveAllow = candidateAllow.filter(isAvailable)
          if (effectiveAllow.length === 0) {
            effectiveAllow = DEFAULT_REVIEW_ALLOW_LIST.filter(isAvailable)
          }
        }
        if (effectiveAllow.length === 0) {
          const reason = 'cannot enforce read-only allowlist: no read-only tools are available in registry'
          debugLog('classify: reviewer scope failed closed', {
            sessionId,
            taskId: reviewInfo.taskId,
            reason,
            candidateAllow,
            visibleTools: [...visibleNames].slice(0, 30),
            ...(lookupErrors.length > 0 ? { lookupErrors } : {}),
          })
          classified.set(sessionId, done)
          review.onScopeFailed?.(sessionId, reason)
          return
        }
        try {
          const disposer = agentTools.restrict({ allow: effectiveAllow })
          if (typeof disposer === 'function') done.scopedDisposer = disposer as () => void
          done.scoped = true
          debugLog('classify: reviewer scoped', { sessionId, taskId: reviewInfo.taskId, allow: effectiveAllow })
        } catch (error) {
          const reason = `cannot enforce read-only allowlist: ${String(error)}`
          debugLog('classify: reviewer restrict threw (fail closed)', { sessionId, message: String(error) })
          onError(error)
          classified.set(sessionId, done)
          review.onScopeFailed?.(sessionId, reason)
          return
        }
      }
      if (!done.prompted) {
        const agentPrompt = (agent.ctx as unknown as { systemPrompt?: { section?: (s: unknown) => unknown } }).systemPrompt
        if (typeof agentPrompt?.section === 'function') {
          try {
            done.promptDisposer = registerReviewerPrompt({ systemPrompt: agentPrompt }, cfg, {
              taskId: reviewInfo.taskId,
              taskDir: reviewInfo.taskDir,
              workspaceRoot: reviewInfo.workspaceRoot,
            })
            done.prompted = true
            debugLog('classify: reviewer prompt registered', { sessionId, taskId: reviewInfo.taskId })
          } catch (error) {
            debugLog('classify: reviewer prompt threw', { sessionId, message: String(error) })
            onError(error)
          }
        }
      }
      classified.set(sessionId, done)
      return
    }

    const targetRole = preset === cfg.routerPreset ? 'router' : 'worker'
    if ((done.scopedForPreset !== undefined && done.scopedForPreset !== preset) || done.role === 'reviewer') {
      resetSessionClassification(done)
    }
    done.role = targetRole

    // 1. EVERY router-preset session is a Router.
    //
    //    It used to be "the FIRST one only": the id was set once and every later
    //    Router was ignored, so a second workspace's conversation routed nothing
    //    and its reports went to the first workspace's inbox. `register` returns
    //    true only for a NEW registration, so the backlog is flushed once.
    if (preset === cfg.routerPreset) {
      const fresh = registry.register(sessionId)
      if (fresh) {
        debugLog('classify: router registered', { sessionId, total: registry.hasActiveRouter() })
        // IMPORTANT #7: flush handed-back messages queued while unidentified.
        flushSlowPathFor(sessionId)
        // Only the deliveries ADDRESSED to this Router; flushing everything here
        // would send another Router's reports into this session.
        relay.flushForRouter(sessionId)
        debugLog('relay: flushed for the router', { sessionId, pending: relay.pendingCount })
      }
    }
    if (!registry.hasActiveRouter() && !routerWarned && preset !== cfg.routerPreset) {
      // A Worker-preset session was classified before any Router appeared. This is
      // the diagnosis for an unidentified Router (a later commit can still name
      // it), surfaced ONCE instead of staying silent.
      routerWarned = true
      console.error(
        `[dsh-agent-orchestrator] no session with the router preset "${cfg.routerPreset}" was classified ` +
          'yet; the Router session is unidentified, so replies and report relays are not being delivered.',
      )
    }

    // 2. Tool scoping. `restrict` resolves its scope from the CONTEXT the tools
    //    service is read through, so it must be the AGENT's own scoped context —
    //    a plugin-global read is rejected ("requires a scoped context").
    if (done.scopedForPreset !== preset) {
      const agentTools = (agent.ctx as unknown as {
        tools?: { restrict?: (f: unknown) => unknown; register?: (d: unknown) => unknown }
      }).tools
      const deny = preset === cfg.routerPreset
        ? [...WORKER_TOOLS]
        : preset === cfg.workerPreset ? [...ROUTER_TOOLS] : undefined
      if (deny && agentTools?.restrict) {
        try {
          // The preset mask ONLY. The per-task allow list is applied below: it
          // needs the Task link, which does not exist yet when `agent/created`
          // fires during Session creation.
          const disposer = agentTools.restrict({ deny })
          if (typeof disposer === 'function') done.scopedDisposer = disposer as () => void
          done.scoped = true
          done.scopedForPreset = preset
          debugLog('classify: scoped', { sessionId, preset, deny })
        } catch (error) {
          // A preset whose agent context exposes no scope (or an already-torn-down
          // agent) must not fail the announcement; the next trigger retries.
          debugLog('classify: restrict threw', { sessionId, message: String(error) })
          onError(error)
        }
      } else {
        debugLog('classify: no restrict service', { sessionId, hasTools: !!agentTools })
      }
    }

    // 2b. Per-Task masks, RETRIED on every classification.
    //
    // Both need the Task → Session link (`store.findByWorkerSession`), and the
    // Host announces the Agent DURING `createWorkerSession`, i.e. BEFORE
    // `attachSession` writes that link. Doing this inside the one-shot `scoped`
    // block meant it never ran in a real launch: the Worker kept its relative
    // paths landing in the workspace root and ignored `toolAllowList`.
    if (preset === cfg.workerPreset) {
      const workerTools = (agent.ctx as unknown as {
        tools?: { restrict?: (f: unknown) => unknown; register?: (d: unknown) => unknown }
      }).tools
      if (!done.listed && workerTools?.restrict) {
        const allow = workerAllowedTools(sessionId)
        if (allow !== undefined && allow.length > 0) {
          try {
            // `restrict` intersects, so this narrows the preset mask further.
            const allowDispose = workerTools.restrict({ allow })
            if (typeof allowDispose === 'function') done.allowDisposer = allowDispose as () => void
            done.listed = true
            debugLog('classify: allow list applied', { sessionId, allow })
          } catch (error) {
            debugLog('classify: allow list threw', { sessionId, message: String(error) })
          }
        }
      }
      if (!done.pathGuarded && workerTools?.register) {
        const workDir = workerTaskDirectory(sessionId)
        if (workDir !== undefined) {
          let guarded = 0
          const disposers: Array<() => void> = []
          for (const definition of guardFileTools(
            (ctx as unknown as { tools?: ToolRegistryLike }).tools,
            workDir,
            agent,
            workerTools as ToolRegistryLike,
          )) {
            try {
              const d = workerTools.register(definition)
              if (typeof d === 'function') disposers.push(d as () => void)
              guarded++
            } catch (error) {
              debugLog('classify: path guard registration failed', { sessionId, message: String(error) })
            }
          }
          done.pathGuardDisposers = disposers
          done.pathGuarded = true
          debugLog('classify: file paths guarded', { sessionId, workDir, guarded })
        }
      }
    }

    // 3. Per-preset system prompt section, registered on the AGENT's own scoped
    //    ctx — NEVER on the plugin-global ctx: a global registration would put
    //    BOTH instruction sets in front of every Agent, and a Router that reads
    //    "你是 Worker" stops routing and starts writing code.
    if (!done.prompted) {
      const agentPrompt = (agent.ctx as unknown as { systemPrompt?: { section?: (s: unknown) => unknown } }).systemPrompt
      if (typeof agentPrompt?.section === 'function') {
        try {
          done.promptDisposer = preset === cfg.routerPreset
            ? registerRouterPrompt({ systemPrompt: agentPrompt })
            : registerWorkerPrompt({ systemPrompt: agentPrompt }, cfg)
          done.prompted = true
          debugLog('classify: prompt registered', { sessionId, preset })
        } catch (error) {
          debugLog('classify: prompt registration threw', { sessionId, message: String(error) })
          onError(error)
        }
      } else {
        debugLog('classify: no systemPrompt service', { sessionId, hasPrompt: !!agentPrompt })
      }
    }
    classified.set(sessionId, done)
  }

  const classifyFromAgent = (agent: unknown, presetHint?: string): void => {
    // A listener must never throw into the host's dispatch: a failing `pre-step`
    // waterfall would abort the step, and `agent/created` is serial, so a throw
    // there fails agent registration outright.
    try {
      classifyAgent(agent as { session?: { id?: unknown }; ctx?: Context } | undefined, presetHint)
    } catch (error) {
      debugLog('classify: threw', { message: String(error) })
      onError(error)
    }
  }

  return {
    classifyFromAgent,
    isReviewerScoped: (sessionId: string): boolean => {
      const done = classified.get(sessionId)
      return done?.role === 'reviewer' && done.scoped === true
    },
    roleOf: (sessionId: string) => classified.get(sessionId)?.role,
    forget: (sessionId: string) => { classified.delete(sessionId) },
  }
}