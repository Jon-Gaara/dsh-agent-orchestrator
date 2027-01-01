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
import { openStore, restoreStore, restoreStoreWithKv } from './core/store-domain.ts'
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
import { createSessionHealthChecker, forgetAllSessionHealth } from './host/session-health.ts'
import { RouterRegistry } from './host/router-registry.ts'
import { TaskCoordinator, NON_TEXT_PLACEHOLDER } from './host/task-coordinator.ts'
import type { DirectWorkerRejectReason } from './host/task-coordinator.ts'
import { TaskStore } from './core/store.ts'
import { decideFastPath } from './core/routing.ts'
import { createOpenableSessionIndex, forgetRememberedSessionHeaders } from './host/session-index.ts'
import { TurnReportWatch, ASK_TEXT } from './host/turn-report-watch.ts'
import { Watchdog } from './host/watchdog.ts'
import { debugLog } from './core/debug.ts'
import { isInjectedRequest, clearPluginCancel, consumePluginCancel } from './host/session-bridge.ts'
import { guardFileTools } from './host/tool-path-guard.ts'
import type { ToolRegistryLike } from './host/tool-path-guard.ts'
import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fiberOn, fiberTimer } from './host/dsh-adapter.ts'
import { installApprovalBridge } from './host/approval-bridge.ts'
import { createAgentClassifier } from './host/agent-classifier.ts'
import { createRouterModelApplier } from './host/router-model.ts'
import { recoverOnStartup } from './host/recovery.ts'
import { JournalSink } from './host/journal.ts'
import { ReviewManager, REVIEW_ASK_TEXT } from './host/review-manager.ts'
import { makeReviewReportTool } from './host/review-tools.ts'
import { OutcomeStore } from './core/rsi-outcome.ts'
import { PolicyStore } from './core/rsi-policy-store.ts'
import { EvolverManager, EVOLVER_ASK_TEXT } from './host/evolver-manager.ts'
import { makeEvolveProposeTool } from './host/evolver-tools.ts'
import { DigestBuffer } from './core/digest.ts'
import { TriggerRouter, normalizeWorkspacePath } from './host/trigger-routing.ts'
import { startScriptTriggers } from './host/script-triggers.ts'
import { registerWebhookRoute } from './host/webhook-route.ts'

const createSessionWorkspaceResolver = (ctx: Context, bridge: SessionBridge) =>
  async (sessionId: string): Promise<string | undefined> => {
    try {
      const agents = (ctx as unknown as {
        agents?: { get?: (id: string) => { session?: { header?: { cwd?: unknown }; cwd?: unknown } } | undefined }
      }).agents
      const session = agents?.get?.(sessionId)?.session
      const headerCwd = session?.header?.cwd
      if (typeof headerCwd === 'string' && headerCwd.length > 0) return headerCwd
      const liveCwd = session?.cwd
      if (typeof liveCwd === 'string' && liveCwd.length > 0) return liveCwd
    } catch (error) {
      debugLog('triggers: agents.get threw', { sessionId, message: String(error) })
    }
    return bridge.sessionCwd(sessionId)
  }

const isDirectHumanMessage = (message: unknown): boolean => {
  if (message === null || typeof message !== 'object') return false
  const msg = message as { role?: unknown; source?: { kind?: unknown; rpcId?: unknown } | null }
  if (msg.role !== undefined && msg.role !== 'user') return false
  const src = msg.source
  if (src !== undefined && src !== null && src.kind !== 'user') return false
  const rpcId = src?.rpcId
  if (typeof rpcId === 'string' && isInjectedRequest(rpcId)) return false
  return true
}

const hasNonTextContent = (messages: readonly unknown[]): boolean =>
  messages.some((message) => {
    const content = (message as { content?: unknown } | null | undefined)?.content
    if (!Array.isArray(content)) return false
    return content.some((part) => part !== null && typeof part === 'object' && (part as { type?: unknown }).type !== 'text')
  })

const DIRECT_REJECT_NOTICE: Record<DirectWorkerRejectReason, (taskId: string) => string> = {
  'not-found': (taskId) => `[系统拦截] 任务 ${taskId} 当前无法接收执行器直接输入，请在本主 Session 发起。`,
  terminal: (taskId) => `[系统拦截] 任务 ${taskId} 已停止，执行器会话不能继续接收直接输入。如需继续，请在本主 Session 重新发起新任务。`,
  'stale-session': (taskId) => `[系统拦截] 任务 ${taskId} 的该执行器会话已失效（已有更新的执行器会话），不支持继续直接输入，请在本主 Session 或面板操作。`,
  'slots-full-no-text': (taskId) => `[系统拦截] 任务 ${taskId} 的非文本直连消息因并发槽位已满暂无法排队，请待空闲后在主 Session 或执行器重试。`,
  'slots-full-attachment': (taskId) => `[系统拦截] 任务 ${taskId} 的消息包含附件/非文本内容，因并发槽位已满暂无法排队（未丢弃附件），请待空闲后在主 Session 或执行器重发。`,
}

const dropDirectMessages = <M, D extends { kind: 'enter'; messages: M[] }>(
  decision: D,
): { kind: 'reject' } | D => {
  const kept = decision.messages.filter((m) => !isDirectHumanMessage(m))
  if (kept.length === 0) return { kind: 'reject' }
  return { ...decision, messages: kept }
}

const previewDirectText = (messages: readonly unknown[]): { joined: string; preview: string } => {
  const joined = messages.map(messageText).filter((t) => t.length > 0).join('\n').trim()
  const compact = joined.replace(/\s+/g, ' ')
  const preview = compact.length <= 120 ? compact : `${compact.slice(0, 120)}…`
  return { joined, preview }
}

export const name = 'dsh-agent-orchestrator'

export const inject = [
  'agents',
  'tools',
  'systemPrompt',
  // Validation for modelTiers: SessionBridge.selectModel reads `llm` through
  // ctx.get, but declaring it here is the honest service dependency.
  'llm',
  'sessionPersistence',
  'sessionProjections',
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
  // DSH 0.4 moved Cordis's timer service key to `std:timer`. `ctx.setInterval`
  // and `ctx.setTimeout` remain on `ctx` as aliases backed by this injection;
  // declaring the old `'timer'` key blocks activation on DSH 0.4.
  'std:timer',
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
  /** Markdown journal sink for terminal, decision, and approval events (v1.4). */
  journal: JournalSink
  /** Independent read-only final review manager (v1.4). */
  reviewManager: ReviewManager
  /** Focus / Quiet mode P1 digest buffer (v1.5). */
  digestBuffer: DigestBuffer
  /** Trigger router & offline queue for scripts and webhooks (v1.5). */
  triggerRouter: TriggerRouter
  /** RSI 0-token objective outcome store (v1.7). */
  outcomes: OutcomeStore
  /** RSI L1 policy store + L2 runtime tuning overrides (v1.7). */
  policies: PolicyStore
  /** RSI isolated async reflection manager (v1.7). */
  evolver: EvolverManager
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
  const { store, kv } = await restoreStoreWithKv(ctx, opts.kv)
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
  const journal = new JournalSink({ config: cfg.journal, onError: recordError })
  const workDirs = new Map<string, string>()
  const outcomes = new OutcomeStore({
    kv,
    reworkWindowMs: cfg.evolution?.reworkWindowMs,
  })
  const policies = new PolicyStore({
    kv,
    approvalMode: cfg.evolution?.approvalMode,
    canaryPercent: cfg.evolution?.canaryPercent,
    minCanarySamples: cfg.evolution?.minCanarySamples,
    rollbackDropThreshold: cfg.evolution?.rollbackDropThreshold,
  })
  await Promise.all([outcomes.restore(), policies.restore()])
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
    workDirs,
    journal,
    reviewManager: undefined as unknown as ReviewManager,
    digestBuffer: undefined as unknown as DigestBuffer,
    triggerRouter: undefined as unknown as TriggerRouter,
    outcomes,
    policies,
    evolver: undefined as unknown as EvolverManager,
    turnReport: undefined as unknown as TurnReportWatch,
    kv,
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
    const timer = fiberTimer(ctx)
    if (timer === undefined) {
      debugLog('relay: no timeout service; delivery retries disabled')
      return () => {}
    }
    return timer(fn, ms)
  }
  const relay = new ReportRelay(store, bridge, () => runtime.routerSessionId, undefined, {
    ...cfg.relay,
    schedule: scheduleRetry,
    onError: recordError,
    onGiveUp: ({ taskId, kind, attempts }) => {
      console.error('[dsh-agent-orchestrator] report delivery abandoned', { taskId, kind, attempts })
    },
  })
  const rsiEnabled = cfg.evolution?.enabled === true
  const rsiCollect = cfg.evolution?.collectMetrics !== false
  const rsiBudgets = cfg.evolution?.budgets ?? {}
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
    rsi: {
      resolveModelTier: (taskType, defaultTier) => policies.resolveModelTier(taskType, defaultTier),
      selectWorkerPolicies: ({ taskId, workspaceKey, taskType }) => {
        if (!rsiEnabled) return { policies: [], applied: [] }
        return policies.selectForTarget({
          target: 'worker',
          taskId,
          workspaceKey,
          taskType,
          maxRules: rsiBudgets.workerMaxRules ?? 3,
          maxChars: rsiBudgets.workerMaxChars ?? 500,
        })
      },
    },
  })
  runtime.relay = relay
  runtime.workerManager = workerManager
  // The relay releases a Task's slot on a terminal report; it needs the manager
  // that owns the slot ledger.
  relay.attachWorkerManager?.(workerManager)
  const evolver = new EvolverManager({
    ctx,
    slots,
    bridge,
    config: cfg,
    outcomes,
    policies,
    resolveDefaultCwd: async () => {
      const routerId = runtime.routerSessionId
      if (routerId) {
        const cwd = await bridge.sessionCwd(routerId).catch(() => undefined)
        if (cwd) return cwd
      }
      const wd = (ctx as unknown as { workingDirectory?: { defaultDirectory?: string } }).workingDirectory
      return wd?.defaultDirectory ?? process.cwd()
    },
    onSlotReleased: () => { workerManager.notifySlotFree() },
    onError: recordError,
  })
  runtime.evolver = evolver
  const reviewManager = new ReviewManager({
    ctx,
    store,
    slots,
    bridge,
    config: cfg,
    workDirs: runtime.workDirs,
    onSlotReleased: () => { workerManager.notifySlotFree() },
    routerSessionId: () => runtime.routerSessionId,
    onError: recordError,
    rsi: {
      isAutoReviewEnabled: (taskType, defaultAutoForTypes) =>
        policies.isAutoReviewEnabled(taskType, defaultAutoForTypes),
      selectReviewerPolicies: ({ taskId, workspaceKey, taskType }) => {
        if (!rsiEnabled) return { policies: [], applied: [] }
        return policies.selectForTarget({
          target: 'reviewer',
          taskId,
          workspaceKey,
          taskType,
          maxRules: rsiBudgets.reviewerMaxRules ?? 3,
          maxChars: rsiBudgets.reviewerMaxChars ?? 400,
        })
      },
      onReviewCompleted: (taskId, report) => {
        if (!rsiCollect) return
        const appliedPolicies = store.getTask(taskId)?.appliedPolicies
        const updated = outcomes.recordReview(taskId, report, Date.now(), appliedPolicies)
        if (updated !== undefined) {
          policies.recordAttribution(updated)
        }
        void evolver.maybeAutoTrigger().catch(recordError)
      },
    },
  })
  runtime.reviewManager = reviewManager
  const fiberInterval = (fn: () => void, ms: number): (() => void) => {
    const intervalFn = (ctx as unknown as { setInterval?: (f: () => void, delay: number) => () => void }).setInterval
    if (typeof intervalFn === 'function') return intervalFn.call(ctx, fn, ms)
    const handle = setInterval(fn, ms)
    return () => clearInterval(handle)
  }
  const digestBuffer = new DigestBuffer({
    config: cfg.quiet,
    kv,
    isRouterActive: (id) => routerRegistry.isRouter(id),
    primaryRouterId: () => routerRegistry.primaryRouterId(),
    inject: (sessionId, content) => bridge.inject(sessionId, content),
    markTerminalNotified: (taskId, kind) => relay.markTerminalNotified(taskId, kind),
    scheduleTimer: scheduleRetry,
    scheduleInterval: fiberInterval,
    onError: recordError,
  })
  runtime.digestBuffer = digestBuffer
  store.onTaskRemoved((taskId, removedTask) => {
    void digestBuffer.removeTask(taskId)
    if (cfg.archiveOnRemove === false) return
    const sessionIds = new Set<string>()
    for (const a of removedTask.assignments) {
      if (typeof a.workerSessionId === 'string' && a.workerSessionId.length > 0) {
        sessionIds.add(a.workerSessionId)
      }
    }
    const reviewSessionId = removedTask.review?.reviewSessionId
    if (typeof reviewSessionId === 'string' && reviewSessionId.length > 0) {
      sessionIds.add(reviewSessionId)
    }
    for (const sid of sessionIds) {
      // Defensive guard: never archive a live Router session or a session still
      // referenced by another remaining task (e.g. malformed/relinked data).
      if (routerRegistry.isRouter(sid)) continue
      const stillReferenced = store.listTasks().some(
        (t) =>
          t.review?.reviewSessionId === sid
          || t.assignments.some((a) => a.workerSessionId === sid),
      )
      if (stillReferenced) {
        debugLog('workspace: skip archiving session still referenced by another task', { taskId, sessionId: sid })
        continue
      }
      void bridge.archiveSession(sid).catch((error: unknown) => {
        debugLog('workspace: archive task session threw', { taskId, sessionId: sid, message: String(error) })
      })
    }
  })
  const resolveSessionWorkspace = createSessionWorkspaceResolver(ctx, bridge)
  const triggerRouter = new TriggerRouter({
    registry: routerRegistry,
    bridge,
    resolveSessionWorkspace,
    kv,
    onError: recordError,
  })
  runtime.triggerRouter = triggerRouter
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
    journal,
    reviewManager,
    digestBuffer,
    rsi: {
      onTaskEnd: (task, finalState, failureSummary) => {
        if (!rsiCollect) return
        const taskDir = runtime.workDirs.get(task.id)
        const workspaceKey = taskDir !== undefined ? dirname(dirname(taskDir)) : undefined
        const modelTier = policies.resolveModelTier(task.type, cfg.roleMap[task.type]?.modelTier)
        const { outcome, isNew } = outcomes.recordTaskEnd({
          task,
          finalState,
          workspaceKey,
          modelTier,
          failureSummary,
        })
        if (isNew || finalState !== 'ready') {
          policies.recordAttribution(outcome)
        }
        void evolver.maybeAutoTrigger().catch(recordError)
      },
      onRework: (taskId) => {
        if (!rsiCollect) return
        const { reworked, outcome } = outcomes.recordPossibleRework(taskId)
        if (reworked && outcome !== undefined) {
          const task = store.getTask(taskId)
          if (task !== undefined) {
            task.reworkCount = Math.max(task.reworkCount ?? 0, outcome.reworkCount)
          }
          policies.recordAttribution(outcome)
        }
      },
      onInterrupt: (task) => {
        if (!rsiCollect) return
        const updated = outcomes.recordInterrupt(task.id)
        if (updated === undefined) {
          const taskDir = runtime.workDirs.get(task.id)
          const workspaceKey = taskDir !== undefined ? dirname(dirname(taskDir)) : undefined
          const modelTier = policies.resolveModelTier(task.type, cfg.roleMap[task.type]?.modelTier)
          const { outcome } = outcomes.recordTaskEnd({
            task,
            finalState: 'blocked',
            workspaceKey,
            modelTier,
            failureSummary: '用户在执行器会话中手动中断',
          })
          policies.recordAttribution(outcome)
        } else {
          policies.recordAttribution(updated)
        }
        void evolver.maybeAutoTrigger().catch(recordError)
      },
      onHandback: (task, reason) => {
        if (!rsiCollect) return
        const taskDir = runtime.workDirs.get(task.id)
        const workspaceKey = taskDir !== undefined ? dirname(dirname(taskDir)) : undefined
        outcomes.recordHandback({
          taskId: task.id,
          taskType: task.type,
          workspaceKey,
          reason,
        })
        void evolver.maybeAutoTrigger().catch(recordError)
      },
    },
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
      onSilenced: (taskId, _silentMs, at) => {
        if (rsiCollect) outcomes.recordWatchdogSilence(taskId, at)
      },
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
  await digestBuffer.restore()
  await triggerRouter.restore()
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

  const listStoredSessions = createOpenableSessionIndex(ctx)
  const isSessionOpenable = createSessionHealthChecker(ctx)

  const routerDeps: ToolDeps = {
    ctx,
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
  // --- Pending approvals --------------------------------------------------
  //
  // A Worker blocked on a tool the user has not approved is still `running`, so
  // the Task state cannot show it, and the shipped approval UI lives INSIDE the
  // conversation composer — which a Worker session whose transcript cannot be
  // opened never reaches. `approval-bridge.ts` owns that ledger and the answer
  // channel; this call is the only wiring it needs.
  const {
    pendingApprovalsFor,
    pendingApprovalDetailsFor,
    getApprovalPreview,
    answerApproval,
  } = installApprovalBridge(ctx, store, {
    onSettled: (event) => {
      runtime.journal.recordApproval(event)
      if (event.outcome === 'rejected' && cfg.evolution?.collectMetrics !== false) {
        const t = store.getTask(event.taskId)
        if (t !== undefined) {
          t.approvalRejectionCount = (t.approvalRejectionCount ?? 0) + 1
        }
        runtime.outcomes.recordApprovalRejection(event.taskId, event.settledAt)
      }
    },
  })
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
  const flushingSlowPath = new Set<object>()
  const slowPathTimer = fiberTimer(ctx)
  const slowPathRetries = new Map<string, { cancel: () => void; attempts: number }>()
  const SLOW_PATH_MAX_RETRIES = 12
  const scheduleSlowPathRetry = (routerId: string): void => {
    if (!routerId || slowPathTimer === undefined || slowPathRetries.has(routerId)) return
    const arm = (attempt: number): void => {
      if (attempt >= SLOW_PATH_MAX_RETRIES) return
      const cancel = slowPathTimer(() => {
        slowPathRetries.delete(routerId)
        if (slowPathQueue.length === 0) return
        flushSlowPathFor(routerId, { fromRetry: true, nextAttempt: attempt + 1 })
      }, 5_000)
      slowPathRetries.set(routerId, { cancel, attempts: attempt })
    }
    arm(0)
  }
  /**
   * Deliver the backlog addressed to ONE Router (and unbound entries).
   * Only removes an entry once `inject` resolves so failed injections stay queued.
   *
   * @param routerSessionId - the Router that just became available.
   */
  const flushSlowPathFor = (
    routerSessionId: string,
    opts?: { fromRetry?: boolean; nextAttempt?: number },
  ): void => {
    if (!routerSessionId) return
    if (!opts?.fromRetry) {
      void runtime.triggerRouter.drainForRouter(routerSessionId).catch(recordError)
      if (!runtime.digestBuffer.isQuietMode()) {
        void runtime.digestBuffer.flushForRouter(routerSessionId).catch(recordError)
      }
    }
    for (const entry of [...slowPathQueue]) {
      if (flushingSlowPath.has(entry)) continue
      const target = entry.targetRouterSessionId
      if (target !== undefined && target !== routerSessionId) continue
      flushingSlowPath.add(entry)
      void bridge
        .inject(routerSessionId, JSON.stringify({ type: 'slow-path', sourceRef: entry.sourceRef, content: entry.content }))
        .then(() => {
          const idx = slowPathQueue.indexOf(entry)
          if (idx !== -1) slowPathQueue.splice(idx, 1)
          const hasRemainingForRouter = slowPathQueue.some(
            (item) => item.targetRouterSessionId === undefined || item.targetRouterSessionId === routerSessionId,
          )
          if (!hasRemainingForRouter) {
            const pendingRetry = slowPathRetries.get(routerSessionId)
            if (pendingRetry !== undefined) {
              pendingRetry.cancel()
              slowPathRetries.delete(routerSessionId)
            }
          }
        })
        .catch((error: unknown) => {
          recordError(error)
          const attempt = opts?.nextAttempt ?? 0
          if (attempt < SLOW_PATH_MAX_RETRIES && slowPathTimer !== undefined && !slowPathRetries.has(routerSessionId)) {
            const cancel = slowPathTimer(() => {
              slowPathRetries.delete(routerSessionId)
              if (slowPathQueue.length === 0) return
              flushSlowPathFor(routerSessionId, { fromRetry: true, nextAttempt: attempt + 1 })
            }, 5_000)
            slowPathRetries.set(routerSessionId, { cancel, attempts: attempt })
          }
        })
        .finally(() => {
          flushingSlowPath.delete(entry)
        })
    }
  }
  /** Drain anything addressed to the most recent Router (compatibility helper). */
  const flushSlowPath = (): void => { flushSlowPathFor(runtime.routerSessionId) }
  const workerDeps: ToolDeps = {
    ...routerDeps,
    onSlowPath: (content, sourceRef) => {
      // Resolve the owning Task's Router from the store (since `sourceRef` is the
      // handed-back `inputId`), falling back to `runtime.routerSessionId`.
      const owningTask = store.listTasks().find((t) => t.inputs.some((i) => i.id === sourceRef))
      const targetRouterSessionId = owningTask !== undefined
        ? runtime.routerRegistry.resolveTargetRouter(owningTask)
        : runtime.routerSessionId
      if (!targetRouterSessionId) {
        // Bounded: a Router that is never identified must not let a queue of
        // handed-back messages grow without limit.
        const pinnedRouter = typeof owningTask?.routerSessionId === 'string' && owningTask.routerSessionId.length > 0
          ? owningTask.routerSessionId
          : undefined
        slowPathQueue.push({
          content,
          sourceRef,
          ...(pinnedRouter !== undefined ? { targetRouterSessionId: pinnedRouter } : {}),
        })
        if (slowPathQueue.length > SLOW_PATH_LIMIT) slowPathQueue.shift()
        return
      }
      void bridge
        .inject(targetRouterSessionId, JSON.stringify({ type: 'slow-path', sourceRef, content }))
        .catch((error: unknown) => {
          slowPathQueue.push({ content, sourceRef, targetRouterSessionId })
          if (slowPathQueue.length > SLOW_PATH_LIMIT) slowPathQueue.shift()
          recordError(error)
          scheduleSlowPathRetry(targetRouterSessionId)
        })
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
    // Cordis 4.2 refuses a direct read of an undeclared service property;
    // ctx.get(name) is the safe lookup and the property read remains only for
    // plain test stubs that cannot implement get().
    const table = (typeof modules.get === 'function'
      ? modules.get('clientModules')
      : modules.clientModules) as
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
  let scriptsActive = false
  const getObservabilityState = () => {
    const scripts = cfg.triggers?.scripts?.length ?? 0
    const webhookEnabled = cfg.triggers?.webhook?.enabled === true
    const hasSecret = typeof cfg.triggers?.webhook?.secret === 'string' && cfg.triggers.webhook.secret.trim().length > 0
    const triggerStatus = runtime.triggerRouter.getStatus()
    const triggers = (scripts > 0 || webhookEnabled || triggerStatus.queuedOffline > 0 || triggerStatus.lastError !== undefined)
      ? {
          scripts,
          subprocessAvailable: scripts === 0 || scriptsActive,
          webhookActive: webhookEnabled && hasSecret,
          ...(webhookEnabled && !hasSecret ? { webhookMissingSecret: true } : {}),
          queuedOffline: triggerStatus.queuedOffline,
          ...(triggerStatus.lastError !== undefined ? { lastError: triggerStatus.lastError } : {}),
        }
      : undefined
    const jStatus = runtime.journal.getStatus()
    const journal = (cfg.journal?.enabled === true || jStatus.lastError !== undefined)
      ? jStatus
      : undefined
    const counts = runtime.policies.pendingCounts()
    const evolutionSummary = {
      enabled: cfg.evolution?.enabled === true,
      collectMetrics: cfg.evolution?.collectMetrics !== false,
      pendingPolicyProposals: counts.pendingPolicyProposals,
      pendingTuningProposals: counts.pendingTuningProposals,
      activePolicies: counts.activePolicies,
      canaryPolicies: counts.canaryPolicies,
      running: runtime.evolver.status().running,
    }
    return {
      ...(triggers !== undefined ? { triggers } : {}),
      ...(journal !== undefined ? { journal } : {}),
      evolutionSummary,
    }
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
    // session table only says it is listed; health adds blank/turns/live checks.
    listStoredSessions,
    sessionOpenable: isSessionOpenable,
    // The HOST owns the Fast Path target; the panel must not keep its own.
    selectedTaskId: () => runtime.selectedTaskId,
    selectedTargets: () => runtime.routerRegistry.snapshotSelectedTargets(),
    // And whether a Worker is blocked on an approval the user has not given.
    pendingApprovals: pendingApprovalsFor,
    pendingApprovalDetails: pendingApprovalDetailsFor,
    viewApprovalPreview: getApprovalPreview,
    answerApproval,
    onStartReview: (taskId) => runtime.reviewManager.startReview(taskId, { trigger: 'manual' }),
    quietState: () => ({
      quietMode: runtime.digestBuffer.isQuietMode(),
      digestPendingByRouter: runtime.digestBuffer.pendingCountsByRouter(),
    }),
    onSetQuietMode: (enabled) => runtime.digestBuffer.setQuietMode(enabled),
    onFlushDigest: (routerSessionId) => runtime.digestBuffer.flushAll(routerSessionId),
    observabilityState: getObservabilityState,
    evolutionSnapshot: () => runtime.evolver.snapshot(),
    onTriggerEvolution: () => runtime.evolver.triggerManual(),
    onPolicyAction: (policyId, action) => runtime.policies.applyPolicyAction(policyId, action),
    onTuningAction: (proposalId, action) => runtime.policies.applyTuningAction(proposalId, action),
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
        pendingApprovalDetails: pendingApprovalDetailsFor,
        viewApprovalPreview: getApprovalPreview,
        // A listed session is not the same as a loadable one: this asks the
        // projection cache whether the GUI will show anything.
        sessionOpenable: isSessionOpenable,
        // The HOST owns the Fast Path target; the panel must not keep its own.
        selectedTaskId: () => runtime.selectedTaskId,
        selectedTargets: () => runtime.routerRegistry.snapshotSelectedTargets(),
        answerApproval,
        onStartReview: (taskId) => runtime.reviewManager.startReview(taskId, { trigger: 'manual' }),
        quietState: () => ({
          quietMode: runtime.digestBuffer.isQuietMode(),
          digestPendingByRouter: runtime.digestBuffer.pendingCountsByRouter(),
        }),
        onSetQuietMode: (enabled) => runtime.digestBuffer.setQuietMode(enabled),
        onFlushDigest: (routerSessionId) => runtime.digestBuffer.flushAll(routerSessionId),
        observabilityState: getObservabilityState,
        evolutionSnapshot: () => runtime.evolver.snapshot(),
        onTriggerEvolution: () => runtime.evolver.triggerManual(),
        onPolicyAction: (policyId, action) => runtime.policies.applyPolicyAction(policyId, action),
        onTuningAction: (proposalId, action) => runtime.policies.applyTuningAction(proposalId, action),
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
    // Drain any pending reviews first, then queued background evolution.
    runtime.reviewManager.drain()
    runtime.evolver.drain()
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
        // If Fast Path did NOT deliver (e.g. Task became terminal between preview
        // and delivery), release `messageId` so the Router still sees the user's
        // message instead of silently dropping it.
        if (result !== 'fan-out' && messageId) consumedInbox.delete(messageId)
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
  // Classification lives in `host/agent-classifier.ts`: every rule about what a
  // session IS, what it may do, and which retries are safe lives there.
  const reviewToolDef = makeReviewReportTool(runtime.reviewManager)
  const evolverToolDef = makeEvolveProposeTool(runtime.evolver)
  const classifier = createAgentClassifier({
    ctx,
    store,
    cfg,
    registry: runtime.routerRegistry,
    relay: runtime.relay,
    workDirs: runtime.workDirs,
    flushSlowPathFor,
    review: {
      getSession: (id) => runtime.reviewManager.getSession(id),
      toolDef: reviewToolDef,
      onScopeFailed: (sessionId, reason) => {
        runtime.reviewManager.recordScopeFailure(sessionId, reason)
      },
    },
    evolver: {
      getSession: (id) => runtime.evolver.getSession(id),
      toolDef: evolverToolDef,
      onScopeFailed: (sessionId, reason) => {
        runtime.evolver.recordScopeFailure(sessionId, reason)
      },
    },
    getRouterRsiPolicies: ({ sessionId, workspaceKey }) => {
      if (cfg.evolution?.enabled !== true) return []
      const budgets = cfg.evolution?.budgets ?? {}
      return runtime.policies.selectForTarget({
        target: 'router',
        bucketKey: sessionId,
        workspaceKey,
        maxRules: budgets.routerMaxRules ?? 5,
        maxChars: budgets.routerMaxChars ?? 600,
      }).policies
    },
    onError: recordError,
  })
  const { classifyFromAgent } = classifier
  const agentsOf = (ctx as unknown as { agents?: { get?: (id: string) => unknown } }).agents
  runtime.reviewManager.setScopeVerifier((sessionId) => classifier.isReviewerScoped(sessionId))
  runtime.reviewManager.setOnSessionRegistered((sessionId, liveAgent) => {
    const live = liveAgent ?? agentsOf?.get?.(sessionId)
    if (live !== undefined) classifyFromAgent(live)
  })
  runtime.evolver.setScopeVerifier((sessionId) => classifier.isEvolverScoped(sessionId))
  runtime.evolver.setOnSessionRegistered((sessionId, liveAgent) => {
    const live = liveAgent ?? agentsOf?.get?.(sessionId)
    if (live !== undefined) classifyFromAgent(live)
  })
  // Wire live Router RSI overlay refreshes whenever a Router policy activates/rolls back.
  runtime.policies.setOnRouterPoliciesChanged(() => { classifier.refreshRouterRsi() })
  workerManager.setRouterPoliciesReader((routerId) =>
    cfg.evolution?.enabled === true ? classifier.routerRsiAttribution(routerId) : [],
  )
  const routerModel = await createRouterModelApplier({
    ctx,
    cfg,
    bridge,
    kv: runtime.kv,
    isRouter: (id) => runtime.routerRegistry.isRouter(id),
    onError: recordError,
  })


  const notifyRouterBestEffort = (routerSessionId: string | undefined, notice: string): void => {
    if (!routerSessionId) return
    void bridge.inject(routerSessionId, notice).catch((error: unknown) => {
      debugLog('worker-guard: router notice failed', { routerSessionId, message: String(error) })
      recordError(error)
    })
  }

  // --- Watchdog & user-stop sync ------------------------------------------
  //
  // Heartbeat: EVERY event from a Worker's session proves it is still working,
  // so a streaming reply is never mistaken for silence. `session/event` is
  // dispatched with a Session scope carrier, hence the global option.
  //
  // Stop sync: when the user clicks Stop in a Worker/Reviewer session UI, DSH
  // calls `agent.cancel({ kind: 'user' }, { keepInbox: true })` and appends a
  // `turn/end` event with `reason: { kind: 'aborted', reason: { kind: 'user' } }`.
  // Plugin-initiated cancels (Watchdog/WorkerManager/ReviewManager) are tagged
  // via `SessionBridge.cancel()` so they are ignored here.
  ;(ctx as unknown as {
    on: (event: string, listener: (...args: unknown[]) => void, options?: { global?: boolean }) => () => void
  }).on('session/event', (session: unknown, event: unknown) => {
    const id = String((session as { id?: unknown } | undefined)?.id ?? '')
    if (id.length === 0) return
    runtime.watchdog.touch(id)
    const ev = event as {
      type?: unknown
      data?: { reason?: { kind?: unknown; reason?: { kind?: unknown } } }
    } | undefined
    if (ev?.type === 'turn/start') {
      clearPluginCancel(id)
      return
    }
    if (ev?.type !== 'turn/end') return
    if (ev.data?.reason?.kind !== 'aborted' || ev.data?.reason?.reason?.kind !== 'user') return
    if (consumePluginCancel(id)) {
      debugLog('session-stop: ignored plugin-initiated cancel', { sessionId: id })
      return
    }
    if (runtime.evolver.cancelSession(id, '用户已在反思会话中手动停止')) {
      debugLog('session-stop: cancelled evolver session by user', { sessionId: id })
      return
    }
    const cancelledReview = runtime.reviewManager.cancelFromUser(id)
    if (cancelledReview !== undefined) {
      const reviewTask = store.getTask(cancelledReview.taskId)
      const target = runtime.routerRegistry.resolveTargetRouter(reviewTask)
      notifyRouterBestEffort(
        target.length > 0 ? target : undefined,
        `[系统同步] 用户已在独立终审会话中手动停止任务 ${cancelledReview.taskId} 的终审（已标为已取消，并发槽位已释放）。`,
      )
      return
    }
    const taskId = store.findByWorkerSession(id)
    if (taskId === undefined) return
    const task = store.getTask(taskId)
    if (task === undefined || store.isTerminal(taskId)) return
    if (task.state !== 'running' && task.state !== 'waiting' && task.state !== 'pending') return
    if (!store.isLatestWorkerSession(taskId, id)) return
    debugLog('session-stop: syncing user interrupt from worker session', { sessionId: id, taskId })
    try {
      const result = runtime.coordinator.interruptFromWorker(taskId)
      if (!result.interrupted) return
      notifyRouterBestEffort(
        result.routerSessionId,
        `[系统同步] 用户已在执行器会话中手动中断任务 ${taskId}（面板状态已同步为阻塞/可恢复，并发槽位已释放）。可设为追问目标、使用 @${taskId} 或直接在执行器继续，也可在面板点「停止」彻底终止。`,
      )
    } catch (error) {
      debugLog('session-stop: failed to sync interrupt', { sessionId: id, taskId, message: String(error) })
      recordError(error)
    }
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
    if (cfg.routerModelTier) {
      return routerModel.maybeApply(agent).then(() => undefined)
    }
    return undefined
  }, GLOBAL)

  // The preset-commit signal: the `agentPresets` service (the preset-registry
  // plugin, a base row active in every preset composition) re-emits it on the
  // global ctx when a session records its selection in the durable log. It
  // carries no Agent object, so resolve one through `agents.get` — the commit
  // can legitimately arrive for an already-disposed session, which then has
  // nothing to classify (the next trigger covers the live case).
  // `agentsOf` is already bound above for both `reviewManager` and `agent-preset/selected`.
  ;(ctx as unknown as {
    on: (event: string, listener: (...args: unknown[]) => void) => () => void
  }).on('agent-preset/selected', (sessionId: unknown, agentPreset: unknown) => {
    const id = String(sessionId ?? '')
    debugLog('event: agent-preset/selected', { id, preset: agentPreset })
    if (!id) return
    const agent = agentsOf?.get?.(id)
    classifyFromAgent(agent, typeof agentPreset === 'string' ? agentPreset : undefined)
    if (agent !== undefined && cfg.routerModelTier) {
      void routerModel.maybeApply(agent)
    }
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
  ctx.on('agent/turn-stopping', (payload: { agent?: { session?: { id?: unknown } }; signal?: AbortSignal }) => {
    const id = String(payload?.agent?.session?.id ?? '')
    if (id.length === 0) return
    if (payload?.signal?.aborted) {
      debugLog('turn-report: skipped aborted turn', { sessionId: id })
      return
    }
    try {
      runtime.turnReport.onTurnStopping(id)
      runtime.reviewManager.onTurnStopping(id)
      runtime.evolver.onTurnStopping(id)
    } catch (error) {
      debugLog('turn-report: threw', { sessionId: id, message: String(error) })
      recordError(error)
    }
  }, GLOBAL)
  ctx.on('agent/disposed', (payload: { agent?: { session?: { id?: unknown } } }) => {
    const id = String(payload?.agent?.session?.id ?? '')
    if (id.length === 0) return
    classifier.forget(id)
    if (runtime.routerRegistry.isRouter(id)) {
      runtime.routerRegistry.unregister(id)
      debugLog('classify: router session disposed; unregistered', { sessionId: id })
    }
  }, GLOBAL)
  const resolveSessionWorkspace = createSessionWorkspaceResolver(ctx, bridge)
  const resolveRouterForUnboundWorker = async (
    agent: unknown,
    sessionId: string,
  ): Promise<string | undefined> => {
    const session = (agent as { session?: { header?: { cwd?: unknown }; cwd?: unknown } } | undefined)?.session
    const rawCwd =
      (typeof session?.header?.cwd === 'string' && session.header.cwd.length > 0 ? session.header.cwd : undefined)
      ?? (typeof session?.cwd === 'string' && session.cwd.length > 0 ? session.cwd : undefined)
      ?? await resolveSessionWorkspace(sessionId)
    if (typeof rawCwd === 'string' && rawCwd.length > 0) {
      const normalized = normalizeWorkspacePath(rawCwd)
      const matches: string[] = []
      for (const routerId of runtime.routerRegistry.listActiveRouters()) {
        const routerCwd = await resolveSessionWorkspace(routerId)
        if (typeof routerCwd === 'string' && routerCwd.length > 0 && normalizeWorkspacePath(routerCwd) === normalized) {
          matches.push(routerId)
        }
      }
      if (matches.length === 1) return matches[0]
      if (matches.length > 1) return undefined
    }
    return runtime.routerRegistry.primaryRouterId() || undefined
  }
  ctx.on('agent/pre-step', async (payload, next) => {
    const p = payload as { agent?: { session?: { id?: unknown } } } | undefined
    classifyFromAgent(p?.agent)
    const preStepSessionId = String(p?.agent?.session?.id ?? '')
    if (
      preStepSessionId.length > 0
      && runtime.evolver.getSession(preStepSessionId) !== undefined
      && !classifier.isEvolverScoped(preStepSessionId)
    ) {
      debugLog('evolver: rejecting pre-step because tool-only allowlist is not enforced', {
        sessionId: preStepSessionId,
      })
      return { kind: 'reject' }
    }
    if (
      preStepSessionId.length > 0
      && runtime.reviewManager.getSession(preStepSessionId) !== undefined
      && !classifier.isReviewerScoped(preStepSessionId)
    ) {
      debugLog('review: rejecting pre-step because read-only allowlist is not enforced', {
        sessionId: preStepSessionId,
      })
      return { kind: 'reject' }
    }
    if (cfg.routerModelTier) {
      await routerModel.maybeApply(p?.agent)
    }
    const decision = await next()
    if (decision.kind !== 'enter') return decision

    // Fast Path interception: a message this plugin already delivered to a
    // Worker must not ALSO be judged by the Router (that double handling is what
    // created a second task). Drop those messages from the step; when nothing
    // else is left, reject the step so no model call happens at all.
    if (runtime.routerRegistry.isRouter(preStepSessionId)) {
      if (consumedInbox.size === 0) return decision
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
    }

    // Worker / Reviewer direct-input guard (Option 1):
    // - Bound, non-terminal Worker with active/revivable assignment: auto-adopt
    //   into TaskCoordinator lifecycle and notify owning Router.
    // - Unbound Worker, stopped Task, stale superseded session, or Reviewer:
    //   strip direct human messages and warn owning/matched Router.
    // - Also drop stale turn-stopping ask nudges that raced a user Stop.
    if (preStepSessionId.length === 0 || !Array.isArray(decision.messages) || decision.messages.length === 0) {
      return decision
    }
    try {
      const role = classifier.roleOf(preStepSessionId)
      const reviewInfo = runtime.reviewManager.getSession(preStepSessionId)
      const evolverInfo = runtime.evolver.getSession(preStepSessionId)
      if (role !== 'worker' && role !== 'reviewer' && role !== 'evolver' && reviewInfo === undefined && evolverInfo === undefined) {
        return decision
      }

      // Drop stale plugin-injected ask prompts if the task/review/evolver already stopped.
      const boundTaskId = store.findByWorkerSession(preStepSessionId)
      const isStoppedBound = boundTaskId !== undefined && store.isTerminal(boundTaskId)
      const isInactiveReview = reviewInfo !== undefined
        && store.getTask(reviewInfo.taskId)?.review?.state !== 'running'
      const isInactiveEvolver = evolverInfo !== undefined
        && runtime.evolver.status().runId !== evolverInfo.runId
      let activeMessages = decision.messages
      if (isStoppedBound || isInactiveReview || isInactiveEvolver) {
        const filtered = activeMessages.filter((m) => {
          const text = messageText(m)
          if (isStoppedBound && text === ASK_TEXT) return false
          if (isInactiveReview && text === REVIEW_ASK_TEXT) return false
          if (isInactiveEvolver && text === EVOLVER_ASK_TEXT) return false
          return true
        })
        if (filtered.length === 0) return { kind: 'reject' }
        activeMessages = filtered
      }

      const directMessages = activeMessages.filter(isDirectHumanMessage)
      if (directMessages.length === 0) {
        return activeMessages === decision.messages ? decision : { ...decision, messages: activeMessages }
      }

      const effectiveDecision = activeMessages === decision.messages
        ? decision
        : { ...decision, messages: activeMessages }
      const { joined, preview } = previewDirectText(directMessages)
      const hasNonTextParts = hasNonTextContent(directMessages)

      if (role === 'evolver' || evolverInfo !== undefined) {
        const routerId = await resolveRouterForUnboundWorker(p?.agent, preStepSessionId)
        notifyRouterBestEffort(
          routerId,
          '[系统拦截] RSI 反思会话为只读后台会话，不支持直接输入。请回到本主 Session 或 SuperAgent 面板操作。',
        )
        debugLog('worker-guard: rejected direct input in evolver session', { sessionId: preStepSessionId })
        return dropDirectMessages(effectiveDecision)
      }

      if (role === 'reviewer' || reviewInfo !== undefined) {
        const reviewTask = reviewInfo !== undefined ? store.getTask(reviewInfo.taskId) : undefined
        const resolved = runtime.routerRegistry.resolveTargetRouter(reviewTask)
        const routerId = resolved.length > 0
          ? resolved
          : await resolveRouterForUnboundWorker(p?.agent, preStepSessionId)
        notifyRouterBestEffort(
          routerId,
          `[系统拦截] ${reviewInfo !== undefined ? `任务 ${reviewInfo.taskId} 的` : ''}独立终审会话为只读审阅会话，不支持直接输入。如需追问或修改，请在本主 Session（或通过面板设为追问目标）发起。`,
        )
        debugLog('worker-guard: rejected direct input in reviewer session', {
          sessionId: preStepSessionId,
          taskId: reviewInfo?.taskId ?? null,
        })
        return dropDirectMessages(effectiveDecision)
      }

      if (boundTaskId !== undefined) {
        const adopted = runtime.coordinator.adoptDirectWorkerInput({
          taskId: boundTaskId,
          sessionId: preStepSessionId,
          text: joined,
          hasNonTextParts,
        })
        if (adopted.outcome === 'admitted') {
          debugLog('worker-guard: adopted direct worker input', {
            sessionId: preStepSessionId,
            taskId: boundTaskId,
            inputId: adopted.inputId,
          })
          notifyRouterBestEffort(
            adopted.routerSessionId,
            `[直连 Worker 同步] 用户在 Worker 会话中直接向 ${boundTaskId} 追加了消息（已自动纳管运行，请勿重复派发或 attach）：${preview || NON_TEXT_PLACEHOLDER}`,
          )
          return effectiveDecision
        }
        if (adopted.outcome === 'queued') {
          debugLog('worker-guard: queued direct worker input behind full slots', {
            sessionId: preStepSessionId,
            taskId: boundTaskId,
            inputId: adopted.inputId,
          })
          notifyRouterBestEffort(
            adopted.routerSessionId,
            `[直连 Worker 同步] 用户在 Worker 会话中直接向 ${boundTaskId} 追加了消息（当前并发槽位已满，已自动排队等待执行，请勿重复派发或 attach）：${preview}`,
          )
          return dropDirectMessages(effectiveDecision)
        }
        debugLog('worker-guard: rejected direct input on bound worker', {
          sessionId: preStepSessionId,
          taskId: boundTaskId,
          reason: adopted.reason,
        })
        notifyRouterBestEffort(adopted.routerSessionId, DIRECT_REJECT_NOTICE[adopted.reason](boundTaskId))
        return dropDirectMessages(effectiveDecision)
      }

      debugLog('worker-guard: rejected direct input in unbound worker session', { sessionId: preStepSessionId })
      const routerId = await resolveRouterForUnboundWorker(p?.agent, preStepSessionId)
      notifyRouterBestEffort(
        routerId,
        `[系统拦截] 检测到在未绑定任务的「dsh-agent-orchestrator 执行器」会话（${preStepSessionId}）中直接输入，已拦截执行。执行器预设仅供编排器自动拉起，请直接在本主 Session 发送需求。`,
      )
      return dropDirectMessages(effectiveDecision)
    } catch (error) {
      debugLog('worker-guard: threw (falling back to decision)', {
        sessionId: preStepSessionId,
        message: String(error),
      })
      recordError(error)
      return decision
    }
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
  // Startup recovery lives in `host/recovery.ts`: relink sessions the restart
  // orphaned, then block anything still `running` that cannot be confirmed.
  await recoverOnStartup({
    ctx,
    store,
    bridge,
    reviewManager: runtime.reviewManager,
    onError: recordError,
  })

  const scriptTriggers = startScriptTriggers({
    ctx,
    scripts: cfg.triggers?.scripts ?? [],
    router: runtime.triggerRouter,
    onError: recordError,
    scheduleInterval: (fn, ms) => {
      const intervalFn = (ctx as unknown as { setInterval?: (f: () => void, delay: number) => () => void }).setInterval
      if (typeof intervalFn === 'function') return intervalFn.call(ctx, fn, ms)
      const handle = setInterval(fn, ms)
      return () => clearInterval(handle)
    },
  })
  scriptsActive = scriptTriggers.active
  const disposeWebhook = cfg.triggers?.webhook?.enabled === true
    ? registerWebhookRoute(ctx, { config: cfg.triggers.webhook, router: runtime.triggerRouter })
    : () => {}

  // Release the relay's pending deliveries when the plugin unloads. The timers
  // belong to this fiber and die with it, but the QUEUE would otherwise keep
  // entries (and their closures) alive across a reload.
  ctx.effect(() => () => {
    for (const r of slowPathRetries.values()) {
      try { r.cancel() } catch { /* ignore */ }
    }
    slowPathRetries.clear()
    scriptTriggers.dispose()
    disposeWebhook()
    runtime.digestBuffer.dispose()
    runtime.relay.dispose()
    runtime.reviewManager.dispose()
    runtime.evolver.dispose()
    // Module-level health/header caches survive a plugin reload otherwise.
    forgetAllSessionHealth()
    forgetRememberedSessionHeaders()
  })
}

/** Re-exported so the entry's tests and later tasks share one call site. */
export { handleFastPath, openStore, restoreStore }
