/**
 * Plugin entry: wires Tasks 0-7 into a running plugin.
 *
 * Responsibilities, deliberately kept thin here:
 * - build the runtime graph (store, slots, bridge, relay, worker manager),
 * - register the 6 tools globally and scope them structurally per preset,
 * - register the prompt sections and the panel Remote methods,
 * - restore persisted state on load and mark unconfirmable running tasks
 *   `blocked` so they are visible in the panel (spec §11 简单恢复).
 *
 * Router session identification: never hardcoded. The Router session is the one
 * whose Agent runs the router preset, learned from `agent/created` through
 * `agentPresets.presetForSession(agent.session)`. `session/created` alone cannot
 * answer this (a Session carries a preset only through its Agent), so the
 * documented fallback — the first Agent whose session's preset is the router
 * preset — is what this implements, with `agent/created` as the trigger.
 *
 * `buildRuntime` is the injectable seam: `apply` calls it with the real Host
 * services, the tests call it with fakes (see tests/fake-ctx.ts). Every
 * dependency the graph needs is read through it, so no test reaches a live DSH
 * service.
 */
import type { Context } from '@deepseek-ai/cordis'
import { Config } from './config.ts'
import type { PluginConfig } from './config.ts'
import { openStore, restoreStore } from './core/store-domain.ts'
import type { InjectableKv } from './core/store-domain.ts'
import { WorkerSlots } from './core/slots.ts'
import { SessionBridge } from './host/session-bridge.ts'
import { WorkerManager } from './host/worker-manager.ts'
import { ReportRelay } from './host/report-relay.ts'
import { makeRouterTools, handleFastPath } from './host/router-tools.ts'
import type { ToolDeps } from './host/router-tools.ts'
import { makeWorkerTools } from './host/worker-tools.ts'
import { registerRouterPrompt, registerWorkerPrompt } from './host/prompts.ts'
import { registerRemote } from './host/remote.ts'
import { TaskStore } from './core/store.ts'

export const name = 'dsh-router-worker'

export const inject = [
  'agents',
  'tools',
  'systemPrompt',
  'sessionPersistence',
  'storageDomain',
  'webServer',
  'llm',
  'sessionController',
  'workingDirectory',
  // IMPORTANT #5: Router-session identification reads this service; declaring
  // it gates the plugin on it (no silent no-op) instead of casting through
  // `unknown` and hoping it is present.
  'agentPresets',
]

export { Config }

/** Tool names, split by the preset that may see them. */
export const ROUTER_TOOLS = ['router_route', 'router_read', 'router_reply'] as const
export const WORKER_TOOLS = ['worker_ack', 'worker_report', 'worker_handback'] as const

/** Everything the plugin graph owns, in one object. */
export interface Runtime {
  store: TaskStore
  slots: WorkerSlots
  bridge: SessionBridge
  relay: ReportRelay
  workerManager: WorkerManager
  cfg: PluginConfig
  /** Mutable: filled when the Router Agent is created (never hardcoded). */
  routerSessionId: string
  /** Mutable: filled when the panel selects a task (Fast Path target). */
  selectedTaskId: string | undefined
  /** Optional injectable persistence medium for tests. */
  kv?: InjectableKv
}

const recordError = (error: unknown): void => {
  // Surfaced, never swallowed: an unobserved launch failure would leave a Task
  // `failed` with no visible cause.
  console.error('[dsh-router-worker]', error)
}

/**
 * The plain text of one inbox message.
 *
 * `agent/inbox/inserted` carries a `UserMessage`, whose `content` is a list of
 * content blocks; only the `text` blocks carry the human's words. Non-text
 * blocks (an image, a file) are ignored: the Fast Path routes on the message
 * text only.
 */
export const messageText = (message: unknown): string => {
  const content = (message as { content?: unknown } | undefined)?.content
  if (!Array.isArray(content)) return typeof message === 'string' ? message : ''
  const parts = content
    .filter((block): block is { type: 'text'; text: string } =>
      typeof block === 'object' && block !== null &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string')
    .map(block => block.text)
  return parts.join('\n').trim()
}

/** Build the runtime graph. Injectable for tests; `ctx` is the Host context. */
export async function buildRuntime(
  ctx: Context,
  config: unknown,
  opts: { kv?: InjectableKv; onRestore?: (store: TaskStore) => void } = {},
): Promise<Runtime> {
  // `Config` is the schemastery schema: it both validates and fills defaults.
  // The declared export type is the validated shape, so the cast only bridges
  // schemastery's generic return to this plugin's named alias.
  const cfg = Config(config as never) as PluginConfig
  const store = await restoreStore(ctx, opts.kv)
  opts.onRestore?.(store)
  const slots = new WorkerSlots(cfg.maxWorkers)
  const bridge = new SessionBridge(ctx)
  const runtime: Runtime = {
    store,
    slots,
    bridge,
    relay: undefined as unknown as ReportRelay,
    workerManager: undefined as unknown as WorkerManager,
    cfg,
    routerSessionId: '',
    selectedTaskId: undefined,
    ...(opts.kv ? { kv: opts.kv } : {}),
  }
  // ReportRelay takes the Router session id by value; the holder is re-read
  // through this small indirection, which is the ONE mutable seam the Relay
  // needs (a second id would silently report to the wrong session).
  const relay = new ReportRelay(store, bridge, () => runtime.routerSessionId)
  const workerManager = new WorkerManager({
    ctx,
    store,
    slots,
    bridge,
    config: cfg,
    // Observe queued launch failures (MINOR): the entry records every error
    // the manager surfaces, so a drain-failed Task has a visible cause.
    onError: recordError,
  })
  runtime.relay = relay
  runtime.workerManager = workerManager
  return runtime
}

/**
 * Plugin activation.
 *
 * `opts` is the injectable seam for tests (see tests/fake-ctx.ts): a KV medium
 * and a runtime observer. The production call passes nothing.
 */
export async function apply(
  ctx: Context,
  config: unknown,
  opts: {
    kv?: InjectableKv
    onRuntime?: (runtime: Runtime) => void
  } = {},
): Promise<void> {
  const runtime = await buildRuntime(ctx, config, opts)
  opts.onRuntime?.(runtime)
  const { store, slots, bridge, relay, workerManager, cfg } = runtime
  // IMPORTANT #5: a Router-preset agent that never appears is diagnosed once.
  let routerWarned = false

  const routerDeps: ToolDeps = {
    store,
    slots,
    bridge,
    relay,
    workerManager,
    // Late-bound READER, exactly like the ReportRelay above: the Router
    // session id is learned in the `agent/created` listener, AFTER these deps
    // are built, so a frozen `''` would make every `router_reply` inject into
    // nothing.
    routerSessionId: () => runtime.routerSessionId,
    config: cfg,
    onError: recordError,
  }

  // IMPORTANT #7: handed-back messages that arrive before Router
  // identification are queued (never dropped) and flushed once the session is
  // known. Declared BEFORE `workerDeps` (whose `onSlowPath` closes over it).
  const slowPathQueue: Array<{ content: string; sourceRef: string }> = []
  const flushSlowPath = (): void => {
    const sessionId = runtime.routerSessionId
    if (!sessionId) return
    while (slowPathQueue.length > 0) {
      const { content, sourceRef } = slowPathQueue.shift()!
      void bridge
        .inject(sessionId, JSON.stringify({ type: 'slow-path', sourceRef, content }))
        .catch(recordError)
    }
  }
  const workerDeps: ToolDeps = {
    ...routerDeps,
    onSlowPath: (content, sourceRef) => {
      // The requeued message goes to the Router session, which is where the
      // model authors `router_route` items. It is never attached back to the
      // origin task (router_route refuses that with handbackOrigin). Before
      // the Router session is identified the message is QUEUED (mirroring
      // ReportRelay's "do not consume the dedup key" behaviour) instead of
      // dropped, and every inject is observed so a bridge throw (empty id /
      // whitespace / host refusal) is surfaced.
      const sessionId = runtime.routerSessionId
      if (!sessionId) {
        slowPathQueue.push({ content, sourceRef })
        return
      }
      void bridge
        .inject(sessionId, JSON.stringify({ type: 'slow-path', sourceRef, content }))
        .catch(recordError)
    },
  }

  const toolDefs = [
    ...makeRouterTools(routerDeps).defs,
    ...makeWorkerTools(workerDeps).defs,
  ]
  for (const def of toolDefs) ctx.effect(() => ctx.tools.register(def))

  ctx.effect(() => registerRemote(ctx, {
    store,
    cfg,
    // IMPORTANT #8: the LIVE slot counters the panel shows. `runningCount()`
    // counts NORMAL slots only — the documented meaning of `running / maxWorkers`.
    liveCounts: () => ({ running: slots.runningCount(), queued: workerManager.pendingCount() }),
    onSelectTarget: (taskId) => { runtime.selectedTaskId = taskId },
    onStopTask: (taskId) => {
      // stop() can synchronously start a Worker (its queue drain calls
      // launch()); the tool layer tolerates that because the drain observes
      // each rejection instead of leaving it unhandled.
      workerManager.stop(taskId, 'human')
    },
  }))
  // Queued tasks are drained by WorkerManager itself; queue drain runs before
  // listeners, and the panel reads its snapshot on demand through its own
  // Remote method, so a refresh here would be redundant — the notification is
  // a hint, not the data path.
  ctx.effect(() => workerManager.onSlotFree(() => {
    // The panel pulls `snapshot()` through its Remote method itself; the
    // discarded local snapshot (IMPORTANT #8) is gone — nothing to build here.
  }))

  /**
   * Fast Path wiring (spec §8). The inbound user message arrives in the
   * Router Session's inbox, so `agent/inbox/inserted` is the hook that carries
   * the message text. A message that names a target explicitly (`@task-…`) or
   * matches the panel selection goes STRAIGHT to the Worker — no Router tool
   * call at all — and the panel selection is cleared once consumed.
   *
   * Messages that resolve to no target stay on the Slow Path: the Router model
   * sees them in its own inbox and routes them with `router_route`.
   */
  ctx.on('agent/inbox/inserted', (payload: {
    agent: { session?: { id?: unknown } }
    message?: { content?: unknown }
  }) => {
    const sessionId = String(payload?.agent?.session?.id ?? '')
    // Only the Router Session's own inbox carries human requests; a Worker
    // session's inbox must never trigger a Fan-Out.
    if (!runtime.routerSessionId || sessionId !== runtime.routerSessionId) return
    const text = messageText(payload?.message)
    if (!text) return
    const selected = runtime.selectedTaskId
    void handleFastPath(text, selected, routerDeps)
      .then((result) => {
        // The selection is CONSUMED by a successful Fast Path: it names the
        // target of the NEXT message only.
        if (result === 'fan-out') runtime.selectedTaskId = undefined
      })
      .catch(recordError)
  })

  /**
   * Router session identification + tool scoping, in ONE `agent/created`
   * listener (dsh-doc practices.md: register per-agent behaviour on
   * `agent.ctx`, obtained in an `agent/created` listener).
   *
   * 1. Read the Agent's preset with `agentPresets.presetForSession`. The first
   *    router-preset Agent becomes the Router session — no hardcoded id.
   * 2. Scope tools STRUCTURALLY with `tools.restrict({ deny })` on the agent's
   *    OWN context: the mask removes the other preset's tools from this agent's
   *    inherited surface, so presentation, lookup and execution all agree.
   *    `restrict` only accepts names known to the global layer, and the tools
   *    this plugin registers are global, so both masks always name real tools.
   *
   * Registered EAGERLY (not inside ctx.effect): an agent created before the
   * effect body ran would otherwise never be classified, and its tools would
   * stay unscoped for its whole life.
   */
  /**
   * Router/Worker session identification + tool scoping + prompt registration,
   * applied to one session id.
   *
   * Runs from TWO triggers (dsh-doc practices.md: register per-agent behaviour
   * on `agent.ctx`):
   * - `agent/created` (serial): the Agent is ready for per-agent init. The
   *   preset is read through `agentPresets.presetForSession` (the session's
   *   COMMITTED projection).
   * - `agent-preset/selected` (emit): the authoritative signal that a preset
   *   selection just committed to the session's durable log.
   *
   * Why both: for a GUI-created session the preset selection is committed to
   * the projection AFTER the agent announces (the `agentPreset` row lands at
   * the end of the first turn), so `agent/created` alone reads a `null`
   * preset and classifies nothing — the Router session is never identified,
   * no prompt is registered, no tool is scoped. The `agent-preset/selected`
   * listener picks up every commit that the creation hook missed (and is a
   * no-op when the creation hook already classified, since it is idempotent
   * on the session id).
   *
   * 1. Read the session's preset with `agentPresets.presetForSession` (the
   *    event name is only used when the session id alone cannot answer).
   * 2. Scope tools STRUCTURALLY with `tools.restrict({ deny })` on the
   *    agent's OWN context: the mask removes the other preset's tools from
   *    this agent's inherited surface, so presentation, lookup and execution
   *    all agree. `restrict` only accepts names known to the global layer,
   *    and the tools this plugin registers are global, so both masks always
   *    name real tools.
   *
   * Registered EAGERLY (not inside ctx.effect): an agent created before the
   * effect body ran would otherwise never be classified, and its tools would
   * stay unscoped for its whole life.
   */
  const agents = (ctx as unknown as { agents?: { get?: (id: string) => unknown } }).agents
  const classifySession = (sessionId: string, presetHint?: string): void => {
    if (!sessionId) return
    const agent = (agents?.get?.(sessionId) ?? null) as
      | { session?: { id?: unknown }; ctx?: Context }
      | null
    if (!agent?.ctx) return
    const presets = (ctx as unknown as {
      agentPresets?: { presetForSession?: (session: unknown) => string | undefined }
    }).agentPresets
    // The `agent-preset/selected` hint is the COMMITTED name; prefer it over a
    // projection read that may still lag behind the commit.
    const preset = presetHint ?? presets?.presetForSession?.(agent.session) ?? ''
    if (preset !== cfg.routerPreset && preset !== cfg.workerPreset) return
    if (!runtime.routerSessionId && !routerWarned && preset !== cfg.routerPreset) {
      // A non-router preset was committed before any router session appeared:
      // surface the unidentified-Router condition ONCE instead of staying
      // silent (a later `agent-preset/selected` may still name the router).
      routerWarned = true
      console.error(
        `[dsh-router-worker] no session with the router preset "${cfg.routerPreset}" was committed ` +
          'yet; the Router session is unidentified, so replies and report relays are not being delivered.',
      )
    }
    // `restrict` resolves its scope from the CONTEXT the tools service is read
    // through (`scopeOf(this.ctx)`), so it must be read from the agent's own
    // scoped context — never the plugin's global one, which the runtime rejects
    // with "requires a scoped context (agent.ctx)".
    const agentTools = (agent.ctx as unknown as { tools?: { restrict?: (f: unknown) => unknown } }).tools
    const deny = preset === cfg.routerPreset
      ? [...WORKER_TOOLS]
      : preset === cfg.workerPreset ? [...ROUTER_TOOLS] : undefined
    if (deny && agentTools?.restrict) {
      try {
        agentTools.restrict({ deny })
      } catch (error) {
        // A preset whose agent context exposes no scope (or an already-torn-down
        // agent) must not fail the creation announcement.
        recordError(error)
      }
    }
    // Per-preset system prompt sections. Registered on the AGENT's own
    // scoped ctx (dsh-doc practices.md: per-agent behaviour on agent.ctx),
    // NEVER on the plugin-global ctx: a global registration would put BOTH
    // the Router and the Worker instructions in front of every Agent, and a
    // Router that reads "你是 Worker" stops routing and starts producing code
    // — the exact behaviour seen in the first real-session run.
    const agentPrompt = (agent.ctx as unknown as { systemPrompt?: { section?: (s: unknown) => unknown } }).systemPrompt
    const promptScope = agentPrompt ? { systemPrompt: agentPrompt } : undefined
    if (promptScope) {
      try {
        if (preset === cfg.routerPreset) {
          registerRouterPrompt(promptScope)
        } else if (preset === cfg.workerPreset) {
          registerWorkerPrompt(promptScope, cfg)
        }
      } catch (error) {
        recordError(error)
      }
    }
    if (preset === cfg.routerPreset && !runtime.routerSessionId) {
      runtime.routerSessionId = sessionId
      // IMPORTANT #7: flush handed-back messages that were queued while the
      // Router session was unidentified.
      flushSlowPath()
    }
  }

  ctx.on('agent/created', ({ agent }) => {
    classifySession(String((agent.session as { id?: unknown }).id ?? ''))
  })

  // The preset-commit listener: fires when a session's preset selection lands
  // in its durable log. The `agentPresets` service (the dsh-agent-preset-
  // registry plugin, a base-bundle row ACTIVE IN EVERY preset composition)
  // re-emits it on the global ctx, so a plain `ctx.on` reaches the plugin
  // fiber through the context filter. Covers the GUI race (the creation hook
  // read a not-yet-committed projection) and re-selection of a live session.
  //
  // The Host event catalogue type-checks `ctx.on` against the base `Events`
  // interface, which does not name this emit-mode host event, so widen
  // through a minimal structural cast (the runtime `ctx.on` accepts any
  // registered name; registration is effect-scoped like every listener here).
  ;(ctx as unknown as {
    on: (event: string, listener: (...args: unknown[]) => void) => () => void
  }).on('agent-preset/selected', (sessionId: unknown, agentPreset: unknown) => {
    classifySession(String(sessionId ?? ''), typeof agentPreset === 'string' ? agentPreset : undefined)
  })


  /**
   * Restart recovery: a Task that was `running` whose Worker session cannot be
   * confirmed alive becomes `blocked` (visible in the panel). No resume, no
   * replay — the spec's simple implementation.
   */
  for (const task of store.listTasks()) {
    if (task.state !== 'running') continue
    const sessionId = task.assignments[0]?.workerSessionId
    let alive = false
    if (sessionId) {
      try {
        await bridge.resolveAgent(sessionId)
        alive = true
      } catch {
        alive = false
      }
    }
    if (!alive) {
      try {
        store.transition(task.id, 'blocked', 'host', 'worker session not found after restart')
      } catch {
        // A Task stopped mid-reconcile (叫停优先) is already terminal; leaving
        // it alone is correct and must not abort the recovery loop.
      }
    }
  }
}

/** Re-exported so the entry's tests and later tasks share one call site. */
export { handleFastPath, openStore, restoreStore }