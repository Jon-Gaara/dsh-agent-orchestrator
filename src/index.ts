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
import { registerPanelRoute } from './host/panel-route.ts'
import { createSessionHealthChecker } from './host/session-health.ts'
import { RouterRegistry } from './host/router-registry.ts'
import { TaskCoordinator } from './host/task-coordinator.ts'
import { TaskStore } from './core/store.ts'
import { decideFastPath } from './core/routing.ts'
import { createOpenableSessionIndex, matchTaskFromSessionHeader, readStoredSessionTitle } from './host/session-index.ts'
import { TurnReportWatch } from './host/turn-report-watch.ts'
import { Watchdog } from './host/watchdog.ts'
import { debugLog } from './core/debug.ts'
import { isInjectedRequest } from './host/session-bridge.ts'
import { guardFileTools } from './host/tool-path-guard.ts'
import type { ToolRegistryLike } from './host/tool-path-guard.ts'
import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const name = 'dsh-agent-orchestrator'

export const inject = [
  'agents',
  'tools',
  'systemPrompt',
  'sessionPersistence',
  'storageDomain',
  'webServer',
  'sessionController',
  'workingDirectory',
  // IMPORTANT #5: Router-session identification reads this service; declaring
  // it gates the plugin on it (no silent no-op) instead of casting through
  // `unknown` and hoping it is present.
  'agentPresets',
  // Workspace membership for Worker sessions. Cordis refuses to READ a service
  // that was not declared here ("cannot get property ... without inject"), even
  // through `ctx.get()`, so a Worker session could never be adopted into a
  // workspace and the GUI had nothing to open.
  'workspaceRegistry',
  // `ctx.setInterval` / `ctx.setTimeout` are the timer service: the Watchdog's
  // sweep and the relay's delivery retries are registered through it, and
  // reading it undeclared fails activation outright.
  'timer',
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
  /** Recovers a Worker that stopped producing events (see host/watchdog.ts). */
  watchdog: Watchdog
  cfg: PluginConfig
  /** Every live Router session, and each one's Fast Path target. */
  routerRegistry: RouterRegistry
  /** The single writer for Task lifecycle changes (see host/task-coordinator.ts). */
  coordinator: TaskCoordinator
  /**
   * The most recently registered Router.
   *
   * Compatibility view over {@link routerRegistry}: older call sites (and the
   * diagnostics that print "the router") ask for one id, while the registry
   * tracks many. Writing to it registers a Router.
   */
  routerSessionId: string
  /** Spec §11: asks a Worker for a status report when its turn ends silent. */
  turnReport: TurnReportWatch
  /** The Task the PANEL selected, for the Fast Path. Compatibility view. */
  selectedTaskId: string | undefined
  /**
   * Task id → the absolute directory its Worker works in.
   *
   * Recorded by WorkerManager when it creates the directory, and read by the
   * file-tool guard so a Worker's relative paths land there instead of in the
   * workspace root. Guessing it from `workingDirectory.defaultDirectory` would
   * be wrong: that value is the PROFILE directory.
   */
  workDirs: Map<string, string>
  /** Optional injectable persistence medium for tests. */
  kv?: InjectableKv
}

const recordError = (error: unknown): void => {
  // Surfaced, never swallowed: an unobserved launch failure would leave a Task
  // `failed` with no visible cause.
  console.error('[dsh-agent-orchestrator]', error)
}

/**
 * Identities of Router-inbox messages the Fast Path already delivered.
 *
 * WHY THIS EXISTS: `agent/inbox/inserted` fires AFTER the message is queued, so
 * a Fast Path delivery is an EXTRA action — the message still sits in the
 * Router's inbox and the Router model then judges it too. That is exactly the
 * observed bug: the user picked a follow-up target, sent a message, and got a
 * brand-new task, because the Router accepted the message the Fast Path had
 * already routed. `agent/pre-step` can replace the messages entering a step
 * (`PreStepDecision`), so messages recorded here are dropped before the Router
 * ever sees them.
 */
const consumedInbox = new Set<string>()
/** Cap so a long-lived session cannot grow the ledger without bound. */
const CONSUMED_LIMIT = 256

/** The identity of one pending message, when it carries one. */
const messageIdOf = (message: unknown): string =>
  String((message as { id?: unknown } | undefined)?.id ?? '')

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
  // A failing persist used to be completely silent: the store exposed
  // `onPersistError` and nobody registered it, so a disk/QUOTA problem looked
  // like normal operation until a restart lost the work.
  store.onPersistError((error) => {
    debugLog('store: persist failed', { message: String(error) })
    console.error('[dsh-agent-orchestrator] task state could not be persisted:', error)
  })
  opts.onRestore?.(store)
  const slots = new WorkerSlots(cfg.maxWorkers)
  const bridge = new SessionBridge(ctx)
  const routerRegistry = new RouterRegistry()
  const runtime: Runtime = {
    store,
    slots,
    bridge,
    relay: undefined as unknown as ReportRelay,
    workerManager: undefined as unknown as WorkerManager,
    watchdog: undefined as unknown as Watchdog,
    cfg,
    routerRegistry,
    coordinator: undefined as unknown as TaskCoordinator,
    // Compatibility views over the registry: every existing call site reads or
    // writes ONE router id, while the registry tracks all of them. Reading it
    // returns the most recent Router; writing registers one.
    get routerSessionId(): string { return routerRegistry.primaryRouterId() },
    set routerSessionId(sessionId: string) {
      // '' means "the Router I knew about is gone" (a preset switch or a
      // disposal), so it unregisters rather than registering an empty id.
      if (sessionId.length === 0) {
        const current = routerRegistry.primaryRouterId()
        if (current.length > 0) routerRegistry.unregister(current)
        return
      }
      routerRegistry.register(sessionId)
    },
    get selectedTaskId(): string | undefined { return routerRegistry.getSelectedTarget(routerRegistry.primaryRouterId()) },
    set selectedTaskId(taskId: string | undefined) { routerRegistry.setSelectedTarget(taskId) },
    workDirs: new Map<string, string>(),
    turnReport: undefined as unknown as TurnReportWatch,
    ...(opts.kv ? { kv: opts.kv } : {}),
  }
  // Spec §11: a Worker turn that ends without a terminal report gets ONE ask,
  // then the Task fails. Without it the Task sits `running` until the
  // Watchdog's silence window expires.
  runtime.turnReport = new TurnReportWatch({
    store,
    bridge,
    onError: recordError,
    // Giving up is a FAILURE, and a failure has three consequences: the report is
    // recorded, the slot goes back to the pool, and the Router hears about it.
    // The relay does all three (it is the documented path for a terminal report);
    // calling `setReport` here instead did only the first — three give-ups
    // deadlocked a maxWorkers pool permanently.
    // Through the coordinator, so the failure gets the SAME treatment as any
    // other terminal report: recorded with the right attribution, the slot
    // released, and the notification addressed to the Router that owns the Task
    // (a global id sent it to whichever Router registered last).
    onGaveUp: (taskId, report) => {
      void runtime.coordinator
        .report(taskId, report, 'turn-watch')
        .catch((error: unknown) => recordError(error))
    },
  })  // ReportRelay takes the Router session id by value; the holder is re-read
  // through this small indirection, which is the ONE mutable seam the Relay
  // needs (a second id would silently report to the wrong session).
  // Delivery retries need a timer. `ctx.setTimeout` belongs to the fiber, so a
  // pending retry cannot outlive a plugin reload.
  const scheduleRetry = (fn: () => void, ms: number): (() => void) => {
    const timer = (ctx as unknown as {
      setTimeout?: (callback: () => void, delay: number) => () => void
    }).setTimeout
    if (typeof timer !== 'function') {
      debugLog('relay: no timeout service; delivery retries disabled')
      return () => {}
    }
    return timer.call(ctx, fn, ms)
  }
  const relay = new ReportRelay(store, bridge, () => runtime.routerSessionId, undefined, {
    ...cfg.relay,
    schedule: scheduleRetry,
    onError: recordError,
    onGiveUp: ({ taskId, kind, attempts }) => {
      console.error('[dsh-agent-orchestrator] report delivery abandoned', { taskId, kind, attempts })
    },
  })
  const workerManager = new WorkerManager({
    ctx,
    store,
    slots,
    bridge,
    config: cfg,
    // Observe queued launch failures (MINOR): the entry records every error
    // the manager surfaces, so a drain-failed Task has a visible cause.
    onError: recordError,
    // Late-bound: the Router session is identified after this object is built,
    // and its cwd is the workspace every per-task directory belongs to.
    routerSessionId: () => runtime.routerSessionId,
    onTaskDirectory: (taskId: string, dir: string) => { runtime.workDirs.set(taskId, dir) },
  })
  runtime.relay = relay
  runtime.workerManager = workerManager
  // The relay releases a Task's slot on a terminal report; it needs the manager
  // that owns the slot ledger.
  relay.attachWorkerManager?.(workerManager)
  // THE single writer for Task lifecycle changes. Every module that used to do
  // "record + state + slot + notify" by hand (the turn watcher, the tools, the
  // watchdog) now goes through this one, so no path can forget a step.
  runtime.coordinator = new TaskCoordinator({
    store,
    routerRegistry,
    workerManager,
    relay,
    turnReportWatch: runtime.turnReport,
    wake: (taskId) => { slots.enqueueWake(taskId) },
    onError: recordError,
  })
  // The Watchdog is constructed EXACTLY ONCE, here. `apply` starts its sweep
  // inside a `ctx.effect`, which runs synchronously, and the `session/event`
  // heartbeat also reads `runtime.watchdog` — a second construction later would
  // leave the timer bound to the abandoned instance, whose activity map stays
  // empty forever. It would then judge every Worker by the "never spoke" window
  // and cancel live work after a few minutes.
  runtime.watchdog = new Watchdog(
    {
      store,
      bridge,
      workerManager,
      onError: recordError,
      // A Task queued past the limit gets ONE reminder, delivered into the
      // Router session inbox (the only channel that reaches the model).
      onQueueRemind: (taskId, waitedMs) => {
        // The Router that OWNS this Task, not whichever registered last: a
        // reminder about another workspace Task landed in the wrong session.
        const sessionId = runtime.routerRegistry.resolveTargetRouter(store.getTask(taskId))
        if (!sessionId) {
          debugLog("watchdog: queue reminder skipped (no Router session)", { taskId })
          return
        }
        void bridge
          .inject(sessionId, JSON.stringify({
            type: "queue-reminder",
            taskId,
            waitedMinutes: Math.round(waitedMs / 60000),
          }))
          .catch(recordError)
      },
    },
    cfg.watchdog,
  )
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

  const listStoredSessions = createOpenableSessionIndex(ctx)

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
    // The single writer for lifecycle changes: attach/stop/report/handback go
    // through it instead of each tool remembering which side effects to do.
    coordinator: runtime.coordinator,
    // Without this the tools fall back to comparing against ONE compatibility id,
    // so Router A lost `router_read` the moment Router B registered.
    routerRegistry: runtime.routerRegistry,
    onError: recordError,
  }

  const GLOBAL = { global: true as const }
  // `approval/request` is a WATERFALL: listeners chain through `next()`, so a
  // listener that awaits the user WITHOUT calling `next()` (the shipped approval
  // UI does exactly that) hides every listener registered after it. Registering
  // with `prepend` puts this one first, where it can observe the request, start
  // the native path with `next()`, and race the panel's answer against it.
  const APPROVAL_LISTENER = { global: true as const, prepend: true as const }

  // --- Pending approvals --------------------------------------------------
  //
  // A Worker blocked on a tool the user has not approved is still `running`, so
  // the Task state cannot show it, and the shipped approval UI lives INSIDE the
  // conversation composer — which a Worker session whose transcript cannot be
  // opened never reaches. This ledger is therefore also an ANSWER channel: the
  // panel can decide the request itself.
  //
  // `approval/request` is a waterfall run AROUND the decision. We start the
  // native path with `next()` and race it against the panel's answer, so both
  // remain usable and whoever decides first wins.
  type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
  interface PendingApproval {
    taskId: string
    toolName: string
    /** Resolves the request from the panel. */
    answer: (outcome: ApprovalOutcome) => void
  }
  debugLog('approval: listener installed')
  const pendingApprovals = new Map<string, string>()
  const pendingApprovalRequests = new Map<string, PendingApproval>()
  const pendingApprovalsFor = (): ReadonlyMap<string, string> => pendingApprovals

  /** Decide one pending approval from the panel (or report that none is open). */
  const answerApproval = (taskId: string, decision: 'allow' | 'deny'): boolean => {
    const pending = pendingApprovalRequests.get(taskId)
    if (pending === undefined) {
      debugLog('approval: answer for a request that is no longer open', { taskId })
      return false
    }
    const outcome: ApprovalOutcome = decision === 'allow' ? 'allowed-once' : 'rejected'
    debugLog('approval: answered from the panel', { taskId, tool: pending.toolName, outcome })
    pending.answer(outcome)
    return true
  }

  ;(ctx as unknown as {
    on: (event: string, listener: (...args: unknown[]) => unknown, options?: { global?: boolean }) => () => void
  }).on('approval/request', async (request: unknown, next: unknown) => {
    const req = request as { agent?: { id?: unknown }; toolName?: unknown } | undefined
    const sessionId = String(req?.agent?.id ?? '')
    const toolName = typeof req?.toolName === 'string' ? req.toolName : 'a tool'
    // Only a Worker session maps to a Task; a Router approval has no task row
    // and keeps the shipped behaviour untouched.
    const taskId = sessionId.length > 0 ? store.findByWorkerSession(sessionId) : undefined
    const callNext = next as () => Promise<ApprovalOutcome>
    if (taskId === undefined) return callNext()

    let resolvePanel: (outcome: ApprovalOutcome) => void = () => {}
    const fromPanel = new Promise<ApprovalOutcome>((resolve) => { resolvePanel = resolve })
    pendingApprovals.set(taskId, toolName)
    pendingApprovalRequests.set(taskId, { taskId, toolName, answer: resolvePanel })
    debugLog('approval: waiting on a human', { taskId, toolName })

    // The native answerer keeps its own waiting too, but `unavailable` is NOT a
    // decision: it means "no answerer could handle this" (the shipped UI lives
    // in the conversation composer, which an unopenable Worker session never
    // reaches). Treating it as final would close the request before the panel
    // could answer — the exact case this channel exists for. So a real native
    // outcome wins, `unavailable` is ignored, and the panel keeps the request
    // open until it answers or the timeout below fires.
    const native = callNext()
      .catch((): ApprovalOutcome => 'unavailable')
      .then((outcome): Promise<ApprovalOutcome> =>
        outcome === 'unavailable' ? new Promise<ApprovalOutcome>(() => {}) : Promise.resolve(outcome))
    const timeoutMs = 10 * 60 * 1000
    // Keep the canceller: the timer belongs to the fibre and dies with the
    // plugin, but one per approval that answers in a second would still hold a
    // 10-minute timer each.
    let cancelTimeout: (() => void) | undefined
    const timedOut = new Promise<ApprovalOutcome>((resolve) => {
      const schedule = (ctx as unknown as {
        setTimeout?: (fn: () => void, ms: number) => () => void
      }).setTimeout
      if (typeof schedule !== 'function') return
      cancelTimeout = schedule(() => resolve('unavailable'), timeoutMs)
    })
    try {
      return await Promise.race([fromPanel, native, timedOut])
    } finally {
      // Whichever path settled it, the timeout must not outlive the request.
      try { cancelTimeout?.() } catch { /* already fired */ }
      pendingApprovals.delete(taskId)
      pendingApprovalRequests.delete(taskId)
      debugLog('approval: settled', { taskId })
    }
  }, APPROVAL_LISTENER)
  // IMPORTANT #7: handed-back messages that arrive before Router
  // identification are queued (never dropped) and flushed once the session is
  // known. Declared BEFORE `workerDeps` (whose `onSlowPath` closes over it).
  const SLOW_PATH_LIMIT = 256
  /**
   * Messages handed back to the Slow Path while no Router could take them.
   *
   * `targetRouterSessionId` is the Router that OWNED the Task: with several
   * Routers live, draining the whole queue when one of them appears would hand
   * another Router's message to the wrong model.
   */
  const slowPathQueue: Array<{ content: string; sourceRef: string; targetRouterSessionId?: string }> = []
  /**
   * Deliver the backlog addressed to ONE Router (and unbound entries).
   *
   * @param routerSessionId - the Router that just became available.
   */
  const flushSlowPathFor = (routerSessionId: string): void => {
    if (!routerSessionId) return
    const keep: typeof slowPathQueue = []
    for (const entry of slowPathQueue) {
      const target = entry.targetRouterSessionId
      if (target !== undefined && target !== routerSessionId) {
        keep.push(entry)
        continue
      }
      void bridge
        .inject(routerSessionId, JSON.stringify({ type: 'slow-path', sourceRef: entry.sourceRef, content: entry.content }))
        .catch(recordError)
    }
    slowPathQueue.length = 0
    slowPathQueue.push(...keep)
  }
  /** Drain anything addressed to the most recent Router (compatibility helper). */
  const flushSlowPath = (): void => { flushSlowPathFor(runtime.routerSessionId) }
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
        // Bounded: a Router that is never identified must not let a queue of
      // handed-back messages grow without limit. The oldest are dropped — a
      // stale message is worth less than unbounded memory.
      slowPathQueue.push({ content, sourceRef, ...(runtime.routerSessionId ? { targetRouterSessionId: runtime.routerSessionId } : {}) })
      if (slowPathQueue.length > SLOW_PATH_LIMIT) slowPathQueue.shift()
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

  // Which file DSH actually serves as this package's Client bundle. A stale
  // or missing entry here explains a panel that renders old code after a
  // reinstall; `undefined` means the package is not in the Client module table
  // at all, so the browser never receives our bundle.
  try {
    const modules = (ctx as unknown as {
      get?: (name: string) => unknown
      clientModules?: { clientPath?: (id: string) => string | undefined }
    })
    const table = (modules.clientModules
      ?? (typeof modules.get === 'function' ? modules.get('clientModules') : undefined)) as
      | { clientPath?: (id: string) => string | undefined }
      | undefined
    debugLog('client: bundle path', { path: table?.clientPath?.('dsh-agent-orchestrator') ?? null })
  } catch (error) {
    debugLog('client: bundle path probe threw', { message: String(error) })
  }

  /**
   * Arm the Fast Path target on the Router that OWNS this Task.
   *
   * Writing through the compatibility setter always targeted the most recently
   * registered Router, so selecting a Task in one conversation armed another
   * conversation's Fast Path.
   *
   * @param taskId - the Task the panel selected.
   */
  const selectTargetForOwnTask = (taskId: string | undefined): void => {
    const registry = runtime.routerRegistry
    // `undefined` is the HTTP form of "clear the current target".
    if (taskId === undefined) {
      registry.setSelectedTarget(undefined)
      return
    }
    // TOGGLE BY TASK ID, not by "the primary Router".
    //
    // Clearing used to fall through to `setSelectedTarget(undefined)`, which
    // disarms whichever Router registered last. With two open, cancelling a target
    // on Router A's Task disarmed Router B and left A highlighted. The Task is what
    // the person clicked, so it is what to match on.
    if (registry.isSelected(taskId)) {
      registry.clearSelectedTask(taskId)
      return
    }
    registry.setSelectedTarget(taskId, store.getTask(taskId)?.routerSessionId)
  }
  ctx.effect(() => {
    // The Client reaches this only when the service is actually mounted; a
    // registration failure is otherwise invisible (the panel just shows an
    // empty list), so it is recorded and rethrown.
    try {
      const dispose = registerRemote(ctx, {
    store,
    cfg,
    // IMPORTANT #8: the LIVE slot counters the panel shows. `runningCount()`
    // counts NORMAL slots only — the documented meaning of `running / maxWorkers`.
    liveCounts: () => ({ running: slots.runningCount(), queued: workerManager.pendingCount() }),
    // Arm the ACTING Router's target, not whichever Router registered last:
    // the panel acts on a Task that belongs to a specific conversation.
    onSelectTarget: selectTargetForOwnTask,
    // Through the coordinator: `workerManager.stop` alone leaves the give-up
    // counter, the queued report retries and the panel highlight behind.
    onStopTask: (taskId) => { runtime.coordinator.stop(taskId, 'human') },
    // The panel asks whether a transcript can still be opened: the stored
    // session table answers that (an idle Agent does not).
    listStoredSessions,
    // And whether a Worker is blocked on an approval the user has not given.
    pendingApprovals: pendingApprovalsFor,
    answerApproval,
      })
      debugLog('remote: routerWorkerPanel registered')
      // The HTTP route is what the browser actually uses (see panel-route.ts).
      const disposeRoute = registerPanelRoute(ctx, {
        store,
        cfg,
        liveCounts: () => ({ running: slots.runningCount(), queued: workerManager.pendingCount() }),
        onSelectTarget: selectTargetForOwnTask,
        onStopTask: (taskId) => { runtime.coordinator.stop(taskId, 'human') },
        listStoredSessions,
        pendingApprovals: pendingApprovalsFor,
        // A listed session is not the same as a loadable one: this asks the
        // projection cache whether the GUI will show anything.
        sessionOpenable: createSessionHealthChecker(),
        // The HOST owns the Fast Path target; the panel must not keep its own.
        selectedTaskId: () => runtime.selectedTaskId,
        selectedTargets: () => runtime.routerRegistry.snapshotSelectedTargets(),
        answerApproval,
      })
      return () => {
        try { dispose() } finally { disposeRoute() }
      }
    } catch (error) {
      debugLog('remote: registration threw', { message: String(error) })
      throw error
    }
  })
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
    // Only a ROUTER session's inbox carries human requests; a Worker session's
    // inbox must never trigger a Fan-Out. Asking the registry (rather than
    // comparing against the single compatibility id) is what lets a second
    // workspace's Router use the Fast Path at all.
    if (!runtime.routerRegistry.isRouter(sessionId)) return
    // A message THIS PLUGIN injected re-enters the same event: worker reports,
    // router replies, queue reminders and slow-path requeues all land here. They
    // are not user requests — treating them as such delivered a report into
    // whichever Worker the panel had selected (the Router never saw it) and let
    // a Worker's own summary, containing `@task-…`, fan out into another task.
    // The Host records the requestId we minted on `source.rpcId`.
    const rpcId = (payload?.message as { source?: { rpcId?: unknown } } | undefined)?.source?.rpcId
    if (typeof rpcId === 'string' && isInjectedRequest(rpcId)) {
      debugLog('fastpath: ignored an injected message', { rpcId })
      return
    }
    const text = messageText(payload?.message)
    if (!text) return
    const selected = runtime.routerRegistry.getSelectedTarget(sessionId)
    // Pre-judge SYNCHRONOUSLY: the delivery below is async, and the Router's
    // pre-step can arrive first. Recording the id here guarantees the message is
    // dropped from the Router's step whichever order they run in.
    const preview = decideFastPath(text, selected, store)
    const messageId = messageIdOf(payload?.message)
    if (preview.kind === 'fan-out') {
      if (messageId) {
        consumedInbox.add(messageId)
        if (consumedInbox.size > CONSUMED_LIMIT) {
          // Drop the oldest entries; a stale id simply never matches again.
          const excess = consumedInbox.size - CONSUMED_LIMIT
          let dropped = 0
          for (const id of consumedInbox) {
            if (dropped >= excess) break
            consumedInbox.delete(id)
            dropped++
          }
        }
        debugLog('fastpath: claiming inbox message', { messageId, taskId: preview.taskId })
      }
    }
    void handleFastPath(text, selected, routerDeps, sessionId)
      .then((result) => {
        // The selection names the target of the NEXT message only, so ANY
        // outcome consumes it. `stopped` matters most: the Fast Path refused the
        // delivery (the Task is terminal), and leaving the selection armed made
        // every later message fall through to the Router — which created a new
        // task each time while the panel still showed a target.
        if (result === 'fan-out' || result === 'stopped') runtime.routerRegistry.setSelectedTarget(undefined, sessionId)
      })
      .catch((error: unknown) => {
        // The delivery failed, so the message reached NEITHER the Worker NOR
        // the Router (the claim above already hid it from the step). Give it
        // back so the Router at least sees the user's request instead of the
        // message vanishing silently.
        if (messageId) consumedInbox.delete(messageId)
        debugLog('fastpath: delivery failed; message returned to the Router', {
          messageId: messageId ?? null,
          taskId: preview.kind === 'fan-out' ? preview.taskId : null,
          message: String(error),
        })
        recordError(error)
      })
  }, { global: true })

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
  /**
   * Per-session classification progress. Each of the three effects (tool
   * scoping, prompt section, Router identification) is applied ONCE per
   * session and only after it actually succeeded, so every later trigger can
   * retry just the missing piece instead of re-registering a duplicate
   * section. A session that could not be classified at creation time (no
   * agent context yet) is therefore repaired by the next trigger, not
   * abandoned.
   */
  // `scoped` / `prompted` are one-shot; `pathGuarded` / `listed` are RETRIED,
  // because both depend on the Task->Session link which is written AFTER the
  // Host has already announced the Agent (see the retry block below).
  const classified = new Map<
    string,
    { scoped?: boolean; prompted?: boolean; pathGuarded?: boolean; listed?: boolean }
  >()
  const presetsOf = (ctx as unknown as {
    agentPresets?: { presetForSession?: (session: unknown) => string | null }
  }).agentPresets

  /**
   * The global-tool allow list for one Worker session's Task type.
   *
   * The Worker never receives its Task id through a channel this module can
   * read at classification time, so the assignment is the lookup: the Task that
   * owns this Worker session carries the type that selects the role.
   *
   * @param sessionId - the Worker session being classified.
   * @returns the allow list, or undefined when the type imposes none (an empty
   *   list means "no restriction", matching the config default).
   */
  /**
   * The Task directory of the Task that owns this Worker session.
   *
   * Mirrors `WorkerManager.ensureTaskDirectory`; a path is all this needs, so
   * creating the directory here would only risk a race.
   *
   * @param sessionId - the Worker session.
   * @returns the absolute task directory, or undefined when unknown.
   */
  const workerTaskDirectory = (sessionId: string): string | undefined => {
    const taskId = store.findByWorkerSession(sessionId)
    if (taskId === undefined) return undefined
    // The directory WorkerManager actually created. Guessing it from
    // `workingDirectory.defaultDirectory` would be WRONG: that is the profile
    // directory, not the workspace.
    return runtime.workDirs.get(taskId)
  }
  const workerAllowedTools = (sessionId: string): string[] | undefined => {
    const taskId = store.findByWorkerSession(sessionId)
    if (taskId === undefined) return undefined
    const type = store.getTask(taskId)?.type
    if (type === undefined) return undefined
    const allow = cfg.roleMap[type]?.toolAllowList
    return allow !== undefined && allow.length > 0 ? [...allow] : undefined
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
      // session whose agent was already disposed). Nothing to register on;
      // a later trigger with the agent in hand will finish the job.
      debugLog('classify: no agent ctx', { sessionId, presetHint })
      return
    }
    const preset = presetHint ?? presetsOf?.presetForSession?.(agent.session) ?? ''

    // A session that WAS the Router and has switched to another preset must
    // LOSE the role. The id is otherwise set once and kept for the life of the
    // process, so a session the user changed to `standard` kept receiving
    // report injections (and, worse, kept its unrestricted tool surface while
    // still being treated as the router). Checked BEFORE the early return
    // below, which is exactly what made this invisible: a non-plugin preset
    // returned before any cleanup could run.
    if (runtime.routerRegistry.isRouter(sessionId) && preset !== cfg.routerPreset) {
      debugLog('classify: the router session changed preset; unregistering it', { sessionId, preset })
      runtime.routerRegistry.unregister(sessionId)
    }

    if (preset !== cfg.routerPreset && preset !== cfg.workerPreset) {
      debugLog('classify: preset not ours', { sessionId, preset })
      return
    }
    const done = classified.get(sessionId) ?? {}

    // 1. EVERY router-preset session is a Router.
    //
    //    It used to be "the FIRST one only": the id was set once and every later
    //    Router was ignored, so a second workspace's conversation routed nothing
    //    and its reports went to the first workspace's inbox. `register` returns
    //    true only for a NEW registration, so the backlog is flushed once.
    if (preset === cfg.routerPreset) {
      const fresh = runtime.routerRegistry.register(sessionId)
      if (fresh) {
        debugLog('classify: router registered', { sessionId, total: runtime.routerRegistry.hasActiveRouter() })
        // IMPORTANT #7: flush handed-back messages queued while unidentified.
        flushSlowPathFor(sessionId)
        // Only the deliveries ADDRESSED to this Router; flushing everything here
        // would send another Router's reports into this session.
        runtime.relay.flushForRouter(sessionId)
        debugLog('relay: flushed for the router', { sessionId, pending: runtime.relay.pendingCount })
      }
    }
    if (!runtime.routerRegistry.hasActiveRouter() && !routerWarned && preset !== cfg.routerPreset) {
      // A Worker-preset session was classified before any Router appeared. This
      // is the diagnosis for an unidentified Router (a later commit can still
      // name it), surfaced ONCE instead of staying silent.
      routerWarned = true
      console.error(
        `[dsh-agent-orchestrator] no session with the router preset "${cfg.routerPreset}" was classified ` +
          'yet; the Router session is unidentified, so replies and report relays are not being delivered.',
      )
    }

    // 2. Tool scoping. `restrict` resolves its scope from the CONTEXT the tools
    //    service is read through, so it must be the AGENT's own scoped context
    //    — a plugin-global read is rejected ("requires a scoped context").
    if (!done.scoped) {
      const agentTools = (agent.ctx as unknown as {
        tools?: { restrict?: (f: unknown) => unknown; register?: (d: unknown) => unknown }
      }).tools
      const deny = preset === cfg.routerPreset
        ? [...WORKER_TOOLS]
        : preset === cfg.workerPreset ? [...ROUTER_TOOLS] : undefined
      if (deny && agentTools?.restrict) {
        try {
          // The preset mask ONLY. The per-task allow list is applied by the
          // retry block below: it needs the Task link, which does not exist yet
          // when `agent/created` fires during Session creation.
          agentTools.restrict({ deny })
          done.scoped = true
          debugLog('classify: scoped', { sessionId, preset, deny })
        } catch (error) {
          // A preset whose agent context exposes no scope (or an already-torn-down
          // agent) must not fail the announcement; the next trigger retries.
          debugLog('classify: restrict threw', { sessionId, message: String(error) })
          recordError(error)
        }
      } else {
        debugLog('classify: no restrict service', { sessionId, hasTools: !!agentTools })
      }
    }

    // 2b. Per-Task masks, RETRIED on every classification.
    //
    // Both need the Task -> Session link (`store.findByWorkerSession`), and the
    // Host announces the Agent DURING `createWorkerSession`, i.e. BEFORE
    // `attachSession` writes that link. Doing this inside the one-shot `scoped`
    // block meant it never ran in a real launch: the Worker kept its relative
    // paths landing in the workspace root (the bug `c1ebf78` meant to fix) and
    // ignored `toolAllowList`. `agent/pre-step` re-classifies, so leaving these
    // bits false retries once the link exists.
    if (preset === cfg.workerPreset) {
      const workerTools = (agent.ctx as unknown as {
        tools?: { restrict?: (f: unknown) => unknown; register?: (d: unknown) => unknown }
      }).tools
      if (!done.listed && workerTools?.restrict) {
        const allow = workerAllowedTools(sessionId)
        if (allow !== undefined && allow.length > 0) {
          try {
            // `restrict` intersects, so this narrows the preset mask further.
            workerTools.restrict({ allow })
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
          for (const definition of guardFileTools(
            (ctx as unknown as { tools?: ToolRegistryLike }).tools,
            workDir,
          )) {
            try {
              workerTools.register(definition)
              guarded++
            } catch (error) {
              debugLog('classify: path guard registration failed', {
                sessionId, message: String(error),
              })
            }
          }
          done.pathGuarded = true
          debugLog('classify: file paths guarded', { sessionId, workDir, guarded })
        }
      }
    }

    // 3. Per-preset system prompt section, registered on the AGENT's own
    //    scoped ctx (dsh-doc practices.md) — NEVER on the plugin-global ctx: a
    //    global registration would put BOTH instruction sets in front of every
    //    Agent, and a Router that reads "你是 Worker" stops routing and starts
    //    writing code.
    if (!done.prompted) {
      const agentPrompt = (agent.ctx as unknown as { systemPrompt?: { section?: (s: unknown) => unknown } }).systemPrompt
      if (typeof agentPrompt?.section === 'function') {
        try {
          if (preset === cfg.routerPreset) registerRouterPrompt({ systemPrompt: agentPrompt })
          else registerWorkerPrompt({ systemPrompt: agentPrompt }, cfg)
          done.prompted = true
          debugLog('classify: prompt registered', { sessionId, preset })
        } catch (error) {
          debugLog('classify: prompt registration threw', { sessionId, message: String(error) })
          recordError(error)
        }
      } else {
        debugLog('classify: no systemPrompt service', { sessionId, hasPrompt: !!agentPrompt })
      }
    }
    classified.set(sessionId, done)
  }

  /** Classify from an Agent object (the shape every host event carries). */
  const classifyFromAgent = (agent: unknown, presetHint?: string): void => {
    // A listener must never throw into the host's dispatch: a failing `pre-step`
    // waterfall would abort the step, and `agent/created` is serial, so a throw
    // there fails agent registration outright.
    try {
      classifyAgent(agent as { session?: { id?: unknown }; ctx?: Context } | undefined, presetHint)
    } catch (error) {
      debugLog('classify: threw', { message: String(error) })
      recordError(error)
    }
  }


  // --- Watchdog -----------------------------------------------------------
  //
  // Heartbeat: EVERY event from a Worker's session proves it is still working,
  // so a streaming reply is never mistaken for silence. `session/event` is
  // dispatched with a Session scope carrier, hence the global option.
  ;(ctx as unknown as {
    on: (event: string, listener: (...args: unknown[]) => void, options?: { global?: boolean }) => () => void
  }).on('session/event', (session: unknown) => {
    const id = String((session as { id?: unknown } | undefined)?.id ?? '')
    if (id.length > 0) runtime.watchdog.touch(id)
  }, GLOBAL)

  // The recurring sweep. `ctx.setInterval` belongs to the owning fiber, so the
  // timer dies with the plugin instead of leaking across a reload.
  ctx.effect(() => {
    const scheduler = (ctx as unknown as {
      setInterval?: (fn: () => void, ms: number) => () => void
    }).setInterval
    if (typeof scheduler !== 'function') {
      // No timer service: the Watchdog still works if something else sweeps,
      // but nothing here would ever fire — say so instead of dying silently.
      debugLog('watchdog: no interval service; sweeps disabled')
      return () => {}
    }
    const stop = runtime.watchdog.start((fn, ms) => scheduler.call(ctx, fn, ms))
    debugLog('watchdog: started', {
      sweepMs: cfg.watchdog.sweepMs,
      silenceMs: cfg.watchdog.silenceMs,
      queueRemindMs: cfg.watchdog.queueRemindMs,
      noResponseMs: cfg.watchdog.noResponseMs,
    })
    return stop
  })

  // GLOBAL listener options are load-bearing. `agent/created`, `agent/pre-step`
  // and `agent/inbox/inserted` are all dispatched with an agent scope carrier
  // as `this`; Cordis asks that carrier's filter whether a listener belongs to
  // that agent's scope, and a plugin-global listener is only admitted when it
  // is marked global (or carries no scope tag). Registering without this
  // option left every one of these hooks silent in a real session — the
  // failure that made the Router session look like a plain coding agent.

  ctx.on('agent/created', ({ agent }) => {
    debugLog('event: agent/created', { id: String((agent?.session as { id?: unknown })?.id ?? '') })
    classifyFromAgent(agent)
  }, GLOBAL)

  // The preset-commit signal: the `agentPresets` service (the preset-registry
  // plugin, a base row active in every preset composition) re-emits it on the
  // global ctx when a session records its selection in the durable log. It
  // carries no Agent object, so resolve one through `agents.get` — the commit
  // can legitimately arrive for an already-disposed session, which then has
  // nothing to classify (the next trigger covers the live case).
  const agentsOf = (ctx as unknown as { agents?: { get?: (id: string) => unknown } }).agents
  ;(ctx as unknown as {
    on: (event: string, listener: (...args: unknown[]) => void) => () => void
  }).on('agent-preset/selected', (sessionId: unknown, agentPreset: unknown) => {
    const id = String(sessionId ?? '')
    debugLog('event: agent-preset/selected', { id, preset: agentPreset })
    if (!id) return
    classifyFromAgent(agentsOf?.get?.(id), typeof agentPreset === 'string' ? agentPreset : undefined)
  })

  // `agent/pre-step` is the SAFETY NET: it fires before every step with the
  // live Agent in hand, so a session whose creation hook could not classify
  // (no committed preset yet, no scoped services at that instant) is repaired
  // before the step's system prompt is assembled. Every effect is idempotent
  // per session, so repeated firing costs one map lookup.
  // Session disposal: the per-session ledgers were module-level and only ever
  // grew, and the Router id outlived its session — so `router_reply` and the
  // report relay kept injecting into a dead session after it closed. DSH
  // disposes an idle Agent too, which is why clearing the id here is safe: the
  // next `agent/created` re-identifies it, and the relay's queue waits instead
  // of dropping (see `flushPending`).
  // Spec §11, wired: `agent/turn-stopping` fires as a turn closes, so this is
  // the exact moment a Worker 'stopped talking'. The handler is deliberately
  // synchronous and swallows everything — a serial listener that throws fails
  // the turn.
  ctx.on('agent/turn-stopping', (payload: { agent?: { session?: { id?: unknown } } }) => {
    const id = String(payload?.agent?.session?.id ?? '')
    if (id.length === 0) return
    try {
      runtime.turnReport.onTurnStopping(id)
    } catch (error) {
      debugLog('turn-report: threw', { sessionId: id, message: String(error) })
      recordError(error)
    }
  }, GLOBAL)
  ctx.on('agent/disposed', (payload: { agent?: { session?: { id?: unknown } } }) => {
    const id = String(payload?.agent?.session?.id ?? '')
    if (id.length === 0) return
    classified.delete(id)
    if (runtime.routerRegistry.isRouter(id)) {
      runtime.routerRegistry.unregister(id)
      debugLog('classify: router session disposed; unregistered', { sessionId: id })
    }
  }, GLOBAL)
  ctx.on('agent/pre-step', async (payload, next) => {
    const p = payload as { agent?: { session?: { id?: unknown } } } | undefined
    classifyFromAgent(p?.agent)
    const decision = await next()
    // Fast Path interception: a message this plugin already delivered to a
    // Worker must not ALSO be judged by the Router (that double handling is what
    // created a second task). Drop those messages from the step; when nothing
    // else is left, reject the step so no model call happens at all.
    if (consumedInbox.size === 0) return decision
    const sessionId = String(p?.agent?.session?.id ?? '')
    if (!runtime.routerRegistry.isRouter(sessionId)) return decision
    if (decision.kind !== 'enter') return decision
    const kept = decision.messages.filter((message) => {
      const id = messageIdOf(message)
      if (!id || !consumedInbox.has(id)) return true
      consumedInbox.delete(id)
      debugLog('fastpath: dropped delivered message from the Router step', { messageId: id })
      return false
    })
    if (kept.length === 0) {
      debugLog('fastpath: rejected an all-delivered Router step')
      return { kind: 'reject' }
    }
    return { ...decision, messages: kept }
  }, GLOBAL)


  /**
   * Repair Worker-session links that were lost.
   *
   * A Task's link is cleared by `detachSession` on stop (so a relaunch mints a
   * fresh Session) and never written at all when a crash lands between creating
   * the Session and recording it. The Session survives either way, and each one
   * lives in `<workspace>/tasks/<taskId>` — its cwd names the Task it serves. So
   * the link is recoverable from the session table, without reading any log.
   *
   * Without this, such a Task's row can never open its transcript (the panel has
   * no id to navigate to) and the Watchdog would treat it as never launched.
   */
  const relinkWorkerSessions = async (): Promise<void> => {
    const persistence = (ctx as unknown as {
      sessionPersistence?: {
        list?: () => Promise<readonly { header?: { id?: unknown; cwd?: unknown; createdAt?: unknown; title?: unknown } }[]>
      }
    }).sessionPersistence
    if (typeof persistence?.list !== 'function') return
    const byTask = new Map<string, { sessionId: string; createdAt: number }>()
    // Tasks with no session link, for the title fallback below.
    const unlinked = store.listTasks().filter((t) => t.assignments[0]?.workerSessionId === undefined)
    try {
      for (const snapshot of await persistence.list()) {
        const header = snapshot?.header
        const id = String(header?.id ?? '')
        const cwd = header?.cwd
        if (id.length === 0 || typeof cwd !== 'string') continue
        const match = matchTaskFromSessionHeader(header, unlinked, readStoredSessionTitle(id))
        if (match === undefined) continue
        const createdAt = typeof header?.createdAt === 'number' ? header.createdAt : 0
        const known = byTask.get(match)
        // A retried Task may have several Sessions; the newest one is the live
        // attempt.
        if (known === undefined || createdAt > known.createdAt) {
          byTask.set(match, { sessionId: id, createdAt })
        }
      }
    } catch (error) {
      recordError(error)
      return
    }
    let repaired = 0
    for (const task of store.listTasks()) {
      if (task.assignments[0]?.workerSessionId !== undefined) continue
      const found = byTask.get(task.id)
      if (found === undefined) continue
      try {
        if (store.relinkWorkerSession(task.id, found.sessionId)) repaired++
      } catch (error) {
        recordError(error)
      }
    }
    if (repaired > 0) debugLog('recovery: relinked worker sessions', { repaired })
  }
  await relinkWorkerSessions()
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
      // Two different situations, and reporting them the same way is how a Task
      // that never launched looked identical to one whose session went away.
      const reason = sessionId === undefined
        ? 'launch never completed: this task owns no worker session'
        : 'its worker session no longer exists'
      try {
        store.transition(task.id, 'blocked', 'host', reason)
      } catch {
        // A Task stopped mid-reconcile (叫停优先) is already terminal; leaving
        // it alone is correct and must not abort the recovery loop.
      }
    }
  }

  // Release the relay's pending deliveries when the plugin unloads. The timers
  // belong to this fiber and die with it, but the QUEUE would otherwise keep
  // entries (and their closures) alive across a reload.
  ctx.effect(() => () => { runtime.relay.dispose() })
}

/** Re-exported so the entry's tests and later tasks share one call site. */
export { handleFastPath, openStore, restoreStore }