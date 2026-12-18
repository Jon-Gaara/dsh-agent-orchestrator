/**
 * Router-side tools and Fast Path delivery.
 *
 * Tools are built against real DSH `ToolDefinition` contracts (required
 * `parameters`, `output.schema`, `output.render`). They are registered globally
 * by the plugin entry and scoped structurally in `src/index.ts`: every Router
 * and Worker agent gets a `tools.restrict({ deny })` mask on its own `agent.ctx`
 * inside an `agent/created` listener, so schema presentation, lookup and
 * execution all agree (dsh-doc practices.md; the installed runtime confirms the
 * mask rejects unknown names and requires a scoped context).
 *
 * Route results are correlated by `refused`/`reason`, never by `kind` shape:
 * `routeDecision` fabricates `kind:'ignore'`/`sourceRef:''` for a non-object
 * item, and one refused item never aborts the batch.
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { TaskStore } from '../core/store.ts'
import { toLosslessJson } from '../core/json.ts'
import {
  routeDecision,
  recordFanOut,
  decideFastPath,
  handbackOrigin,
  parseReference,
} from '../core/routing.ts'
import type { RouteItem } from '../core/routing.ts'
import type { WorkerSlots } from '../core/slots.ts'
import type { PluginConfig } from '../config.ts'
import type { SessionBridge } from './session-bridge.ts'
import type { WorkerManager } from './worker-manager.ts'
import type { ReportRelay } from './report-relay.ts'
import type { Report } from '../types.ts'
import { anyObject, jsonOutput, parse, renderJson } from './tool-kit.ts'

export interface ToolDeps {
  ctx?: unknown
  store: TaskStore
  slots: WorkerSlots
  bridge: SessionBridge
  relay: ReportRelay
  workerManager: WorkerManager
  /**
   * The Router session id, or a reader returning it.
   *
   * The Router session is learned at `agent/created` time — AFTER these deps
   * are built — so a frozen string would always be `''` and every reply would
   * inject into nothing. A reader keeps that late binding in one place (the
   * same shape `ReportRelay` already accepts), while a plain string keeps any
   * other caller working.
   */
  routerSessionId: string | (() => string)
  /**
   * Present only when the caller binds a session itself.
   *
   * The plugin entry does NOT set it: the deps are built once, globally, so a
   * static value could never identify the calling Worker. The acting task is
   * resolved from the tool run context instead — see
   * {@link resolveActingTaskId}.
   */
  actingTaskId?: string
  config: PluginConfig
  /**
   * The coordinator, when the entry wired one.
   *
   * `attach` and `stop` then go through the single writer (which also clears the
   * terminal de-duplication keys, the give-up counter, queued retries and the
   * panel selection). Optional so the tool-level tests can drive the tools alone.
   */
  /**
   * The live Router set.
   *
   * Tool authorisation must ask "is this session a Router", not "is it THE
   * Router": with two Routers open, comparing against the single compatibility id
   * denied the first one as soon as the second registered.
   */
  routerRegistry?: { isRouter: (sessionId: string) => boolean }
  coordinator?: {
    attach: (params: {
      taskId: string; content: string; sourceRef: string; via: 'fast-path' | 'slow-path'; routerSessionId?: string
    }) => Promise<{ attached: boolean; reason?: string; delivery?: 'delivered' | 'queued' }>
    stop: (taskId: string, by: 'human' | 'router') => void
    report: (taskId: string, report: Report, by?: 'worker' | 'watchdog' | 'turn-watch') => Promise<void>
    handback: (taskId: string, inputId: string, reason: string) => { requeue: boolean; originTaskId?: string }
  }
  onSlowPath?: (content: string, sourceRef: string) => void
  onError?: (error: unknown) => void
}


/**
 * The item shape the model is TOLD to produce.
 *
 * `items: { type: 'object' }` was the original declaration, and it let the
 * model omit `sourceRef` on every call: the tool then built results carrying
 * `sourceRef: undefined`, which DSH's lossless-JSON check rejected wholesale —
 * the model saw only "invalid output" and the task list stayed empty no matter
 * what it sent. A tool's parameter schema is the only place the model learns
 * field names, so the required keys are declared explicitly here.
 */
const routeItemSchema: JsonSchemaNode = {
  type: 'object',
  properties: {
    sourceRef: { type: 'string', description: 'Idempotency key of the source message; required and non-empty.' },
    kind: {
      type: 'string',
      enum: ['accept', 'attach', 'stop', 'ignore'],
      description: 'accept creates a Task; attach revives one; stop stops one; ignore drops the message.',
    },
    request: { type: 'string', description: 'The ORIGINAL request text, verbatim (required for accept).' },
    title: { type: 'string', description: 'Alias of request for accept, used only when request is absent.' },
    type: { type: 'string', description: 'Worker role for accept; defaults to general.' },
    targetTaskId: { type: 'string', description: 'Target task for attach/stop.' },
    routingNote: { type: 'string', description: 'Routing background only, at most 30 words.' },
    reason: { type: 'string', description: 'Short machine-facing reason for the decision.' },
  },
  required: ['sourceRef', 'kind'],
}

/**
 * Wrap a tool so its RESULT is lossless JSON.
 *
 * DSH rejects a whole tool result that contains `undefined` (or any other
 * non-JSON value) at any depth, and the model then sees only "invalid output"
 * instead of the real answer. Tool results here routinely carry optional
 * members — `router_read` returns `{ report: task.latestReport }` and a Task
 * has optional fields — so normalization belongs at this single boundary
 * rather than at every construction site. Thrown refusals are untouched: they
 * keep their own error path.
 */
export function losslessTool(def: ToolDefinition): ToolDefinition {
  const execute = def.execute
  if (typeof execute !== 'function') return def
  return {
    ...def,
    async execute(...params: Parameters<typeof execute>) {
      return toLosslessJson(await execute(...params)) as never
    },
  }
}

const routeArgsSchema = z.object({ items: z.array(z.unknown()).min(1).max(20) })
const readArgsSchema = z.object({
  resource: z.enum(['tasks', 'task', 'report', 'source']),
  id: z.string().optional(),
})
const replyArgsSchema = z.object({
  /**
   * The Task this reply is about (spec §9.1).
   *
   * Optional for compatibility with replies that are not about one Task, but
   * REQUIRED for `attention`: a question nobody can attach to a Task cannot be
   * acted on from the panel.
   */
  taskId: z.string().min(1).optional(),
  purpose: z.enum(['acknowledgement', 'answer', 'result', 'attention']),
  text: z.string().min(1),
  humanAction: z.record(z.string(), z.unknown()).optional(),
})


/** Resolve the Router session id from a value or a late-bound reader. */
export const resolveRouterSessionId = (value: string | (() => string)): string =>
  (typeof value === 'function' ? value() : value) ?? ''

/**
 * The Task the CALLING session may act on, derived from the tool run context.
 *
 * `ToolRunContext.agent` is the Agent the call runs on behalf of, so
 * `agent.session.id` is the calling session id. The Worker session id is
 * recorded on the Task's assignment, so the reverse lookup identifies the one
 * Task this Worker owns. This is what makes the worker scoping check FIRE:
 * a static dep could never identify the caller (the plugin's deps are built
 * once, globally).
 *
 * `deps.actingTaskId` remains as an explicit override for callers that bind a
 * session themselves (and for the tests that exercise the refusal path).
 */
/**
 * Whether the caller is the Router session itself.
 *
 * Needed because `resolveActingTaskId` returns undefined BOTH for the Router
 * (which serves no Task) and for an unidentified caller (e.g. a Worker whose
 * Task was removed). Treating those alike is what let an orphaned Worker read
 * every task.
 *
 * @param deps - the tool deps carrying the Router session id.
 * @param exec - the tool run context.
 * @returns true only when the calling session IS the Router.
 */
export const isRouterCaller = (deps: ToolDeps, exec?: unknown): boolean => {
  const sessionId = (exec as { agent?: { session?: { id?: unknown } } } | undefined)?.agent?.session?.id
  if (typeof sessionId !== 'string' || sessionId.length === 0) return false
  // ANY live Router counts. Comparing against the single compatibility id denied
  // Router A the moment Router B registered.
  if (deps.routerRegistry !== undefined) return deps.routerRegistry.isRouter(sessionId)
  const router = resolveRouterSessionId(deps.routerSessionId)
  return router.length > 0 && sessionId === router
}
export const resolveActingTaskId = (
  deps: ToolDeps,
  exec?: unknown,
): string | undefined => {
  const sessionId = (exec as { agent?: { session?: { id?: unknown } } } | undefined)?.agent?.session?.id
  if (typeof sessionId === 'string' && sessionId.length > 0) {
    // A live Worker session identifies exactly one Task.
    return deps.store.findByWorkerSession(sessionId)
  }
  return deps.actingTaskId
}

/**
 * Post-accept/attach worker activation. `routeDecision('attach')` revives a
 * ready/failed task to `running` and adds the Input but deliberately starts no
 * Worker, so the tool layer must close that gap or the input is left
 * unconsumed (spec §8 表「attach 已结束任务」). `launch` is a no-op for a task
 * that already has a live session, so calling it for both accept and attach is
 * safe. `launch` rethrows on a real failure: observe the rejection through the
 * error recorder instead of leaving an unhandled rejection (the task has
 * already been marked `failed` by the manager).
 */
const launchAfterDecision = (taskId: string | undefined, deps: ToolDeps): void => {
  if (!taskId) return
  void deps.workerManager.launch(taskId).catch((error: unknown) => deps.onError?.(error))
}

/**
 * Deliver a follow-up to a Task that already has a live Worker, else launch one.
 *
 * `launch` is a no-op when the Task already owns a session (`sessionOf` returns
 * it), so an `attach` to a running or revived Task dispatched NOTHING: the Input
 * row was written and the Worker never saw the message. Fast Path was unaffected
 * because it delivers directly, which is why this only showed up on the Slow
 * Path.
 *
 * @param taskId - the Task the message belongs to.
 * @param content - the message (never empty; the caller refuses that case).
 * @param deps - tool dependencies.
 */
const deliverOrLaunch = (taskId: string | undefined, content: string, deps: ToolDeps): void => {
  if (!taskId) return
  void deps.workerManager
    .deliver(taskId, content)
    // No live session (a revived Task still waiting for a slot, or one that was
    // never launched): start it, and the queued Input is what it picks up.
    .catch(() => launchAfterDecision(taskId, deps))
    .catch((error: unknown) => deps.onError?.(error))
}

export function makeRouterTools(deps: ToolDeps): { defs: ToolDefinition[] } {
  const { store } = deps

  const routerRoute: ToolDefinition = {
    name: 'router_route',
    description:
      'Apply routing decisions for 1..20 source messages. accept creates and launches a Task; ' +
      'attach revives a finished task; stop stops a task; ignore drops the message. ' +
      'Every item MUST carry a non-empty sourceRef (the idempotency key). An accept MUST also ' +
      'carry the ORIGINAL REQUEST as `request` (or `title`) — never the router\'s own summary or reason. ' +
      'Never expand a request into a plan; routingNote is routing background only, at most 30 words.',
    parameters: {
      type: 'object',
      properties: { items: { type: 'array', items: routeItemSchema, minItems: 1, maxItems: 20 } },
      required: ['items'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { results: { type: 'array', items: anyObject } },
        required: ['results'],
      },
      render: renderJson,
    },
    async execute(args, exec) {
      const { items } = parse(routeArgsSchema, args)
      // The Router that is CALLING, resolved from the run context. Using the
      // global compatibility id meant Router A's Tasks were filed under Router B
      // whenever B had registered more recently.
      const callerSessionId = (exec as { agent?: { session?: { id?: unknown } } } | undefined)
        ?.agent?.session?.id
      const ownerId = typeof callerSessionId === 'string' && callerSessionId.length > 0
        ? callerSessionId
        : resolveRouterSessionId(deps.routerSessionId)
      const results: unknown[] = []
      for (const raw of items) {
        // Handback origin as a hard refusal: a handed-back message may re-enter
        // the Slow Path under its own sourceRef but must never be attached back
        // to the origin Task. Checked BEFORE routeDecision, so no Input is
        // recorded and no state is revived on the origin.
        if (raw && typeof raw === 'object') {
          const item = raw as RouteItem
          if (item.kind === 'attach' && item.sourceRef) {
            const origin = handbackOrigin(item.sourceRef, store)
            if (origin && item.targetTaskId === origin) {
              results.push({
                sourceRef: item.sourceRef,
                kind: item.kind,
                reason: 'handback origin: a handed-back message cannot be re-attached to its origin task',
                refused: true,
              })
              continue
            }
          }
        }
        const routed = raw as RouteItem | undefined
        // ATTACH GOES THROUGH THE COORDINATOR, and NOT through routeDecision.
        //
        // routeDecision records the Input itself (`store.addInput`), and the
        // coordinator does too, so calling both wrote TWO Inputs for one message
        // — exactly the invariant IMPORTANT #6 exists to protect: a handback
        // then returns one row and leaves its twin behind.
        if (deps.coordinator !== undefined && routed?.kind === 'attach') {
          // Bypassing routeDecision also bypasses its sourceRef validation; an empty
          // idempotency key would collapse distinct messages into one Task.
          if (typeof routed.sourceRef !== 'string' || routed.sourceRef.trim().length === 0) {
            results.push({ sourceRef: routed.sourceRef ?? '', kind: routed.kind, refused: true, reason: 'sourceRef is required for routing' })
            continue
          }
          try {
            const attached = await deps.coordinator.attach({
              taskId: routed.targetTaskId ?? '',
              content: routed.request ?? routed.title ?? '',
              sourceRef: routed.sourceRef,
              via: 'slow-path',
              routerSessionId: ownerId,
            })
            results.push(attached.attached
              ? { sourceRef: routed.sourceRef, kind: routed.kind, decision: 'attached', taskId: routed.targetTaskId, delivery: attached.delivery }
              : { sourceRef: routed.sourceRef, kind: routed.kind, refused: true, reason: attached.reason ?? 'attach failed' })
          } catch (error) {
            deps.onError?.(error)
            results.push({ sourceRef: routed.sourceRef, kind: routed.kind, refused: true, reason: String(error) })
          }
          continue
        }
        // routeDecision never throws on a bad item; a single refused item does
        // not abort the batch. Results preserve input order and carry
        // sourceRef/kind per item (fabricated by the primitive for non-objects).
        // The Router session that accepted it: the sidebar badges count a
        // session's own Tasks, which needs this direction of the relation.
        const result = routeDecision(raw as RouteItem, store, ownerId)
        if (!result.refused && result.kind === 'accept') {
          launchAfterDecision(result.taskId, deps)
        }
        if (!result.refused && result.kind === 'attach' && result.taskId !== undefined) {
          // Only reachable WITHOUT a coordinator (the intercept above handles
          // the wired case): keep the legacy path, which is correct on its own.
          const legacy = raw as RouteItem | undefined
          const content = legacy?.request ?? legacy?.title ?? ''
          deps.relay.forgetTask(result.taskId)
          deliverOrLaunch(result.taskId, content, deps)
        }
        // A Router stop must actually STOP: transition alone left the Worker
        // session running (still burning tokens, still writing files) and its
        // slot held forever, so a few stops emptied the pool. Stopping is
        // idempotent and cancels, releases the slot and drains the queue.
        if (!result.refused && result.decision === 'stopped' && result.taskId !== undefined) {
          try {
            // The coordinator also clears the watcher counter, queued retries and
            // the panel selection; `workerManager.stop` alone leaves them behind.
            if (deps.coordinator !== undefined) deps.coordinator.stop(result.taskId, 'router')
            else deps.workerManager.stop(result.taskId, 'router')
          } catch (error) {
            deps.onError?.(error)
          }
        }
        results.push(result)
      }
      // Normalize before returning: a refused item can carry `undefined`
      // members (a missing sourceRef), and DSH rejects the WHOLE result as
      // "not lossless JSON" instead of showing the refusal.
      return toLosslessJson({ results }) as { results: unknown[] }
    },
  }

  const routerRead: ToolDefinition = {
    name: 'router_read',
    description: 'Read tasks, one task, its latest report, or its source. A Worker may only read its own task.',
    parameters: {
      type: 'object',
      properties: {
        resource: { type: 'string', enum: ['tasks', 'task', 'report', 'source'] },
        id: { type: 'string' },
      },
      required: ['resource'],
    },
    output: { schema: jsonOutput, render: renderJson },
    async execute(args, exec) {
      const { resource, id } = parse(readArgsSchema, args)
      // Worker scoping: anything other than its OWN task is a structured
      // refusal, never an exception leaking as an opaque crash. The acting
      // task comes from the run context (the calling session), not from a
      // static dep.
      const acting = resolveActingTaskId(deps, exec)
      // FAIL CLOSED for anything that is neither the Router nor a known Worker:
      // an unidentified caller used to see the whole task list.
      if (!isRouterCaller(deps, exec)) {
        if (acting === undefined) {
          throw new Error('forbidden: caller is not the Router and serves no task')
        }
        if (resource !== 'task' || id !== acting) {
          throw new Error(`forbidden: worker for task ${acting} may only read its own task`)
        }
      }
      if (resource === 'tasks') return { tasks: store.listTasks() }
      const task = id ? store.getTask(id) : undefined
      if (!task) return { refused: true, reason: 'task not found' }
      if (resource === 'task') return { task }
      if (resource === 'report') return { report: task.latestReport }
      return { source: task.source }
    },
  }

  const routerReply: ToolDefinition = {
    name: 'router_reply',
    description:
      'Produce a reply inside the Router session (there is no GitHub/飞书 channel in v1). ' +
      'humanAction carries the structured question for attention purposes.',
    parameters: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'The task this reply is about; required for purpose=attention.',
        },
        purpose: { type: 'string', enum: ['acknowledgement', 'answer', 'result', 'attention'] },
        text: { type: 'string' },
        humanAction: anyObject,
      },
      required: ['purpose', 'text'],
    },
    output: { schema: jsonOutput, render: renderJson },
    async execute(args) {
      const { taskId, purpose, text, humanAction } = parse(replyArgsSchema, args)
      // An `attention` reply IS a question about one Task, and the panel acts
      // on it per Task. Without the anchor the user sees a question they cannot
      // connect to a row, so the call is refused rather than delivered blind.
      if (purpose === 'attention' && taskId === undefined) {
        return {
          replied: false,
          refused: true,
          reason: 'purpose=attention requires taskId: a question must name the task it is about',
          purpose,
        }
      }
      if (taskId !== undefined && store.getTask(taskId) === undefined) {
        return { replied: false, refused: true, reason: `task ${taskId} not found`, purpose }
      }
      // The Router session is learned at `agent/created` time; before it is
      // identified there is nowhere to reply to. Refuse cleanly (a structured
      // refusal, not a throw into the model) instead of injecting into `''`.
      const routerSessionId = resolveRouterSessionId(deps.routerSessionId)
      if (!routerSessionId.trim()) {
        return {
          replied: false,
          refused: true,
          reason: 'router session is not identified yet; the reply was not delivered',
          purpose,
        }
      }
      // NO injection. The reply's content is already in this tool result, which
      // the calling model reads; injecting an envelope as well only produced a
      // SECOND turn in which the Router answered its own message (a live session
      // showed the user a `{type:'router-reply',…}` blob followed by
      // "done in 5s, nothing further needed"). `routerSessionId` is still
      // resolved above so an unidentified Router is reported instead of the
      // reply vanishing silently.
      void routerSessionId
      return {
        replied: true,
        purpose,
        ...(taskId === undefined ? {} : { taskId }),
        ...(humanAction ? { humanAction } : {}),
      }
    },
  }

  return { defs: [routerRoute, routerRead, routerReply].map(losslessTool) }
}

/**
 * Fast Path delivery (spec §8). An explicit `@task-<hex>` reference or a panel
 * selection resolves a target. On `fan-out` the message is delivered to the
 * task's Worker session AND recorded via `recordFanOut` (Input + `fan-out`
 * Disposition) — the router model's routing path is never invoked for it.
 *
 * The Disposition row carries a taskId, so a later `accept` for the same
 * sourceRef is idempotent: `createTask` returns the fan-out target instead of
 * creating a duplicate Task. That is intentional, not a bug.
 *
 * Delivery order matters: a task with no live Worker session yet (a revived
 * ready/failed task, or one still waiting for a slot) is launched first, so the
 * message has somewhere to land. When the pool is full `launch` only QUEUES the
 * task and no session exists, so the message is queued as a wake instead of
 * being dropped — `WorkerManager.drainQueue` starts it as soon as a slot frees,
 * and the recorded Input keeps it durable either way. `stopped` targets are
 * never delivered to; `slow` falls through to normal routing.
 */
export async function handleFastPath(
  text: string,
  selectedTaskId: string | undefined,
  deps: ToolDeps,
  /** The Router that received the message (for report routing). */
  routerSessionId?: string,
): Promise<'fan-out' | 'slow' | 'stopped'> {
  const decision = decideFastPath(text, selectedTaskId, deps.store)
  if (decision.kind !== 'fan-out' || !decision.taskId) return decision.kind
  const { taskId } = decision

  // WITH A COORDINATOR, this is the same path as a Slow Path attach.
  //
  // The old code below borrowed the +1 human slot, delivered, and released it in
  // `finally` — so a revived Worker ran WITHOUT holding a slot (the review's
  // "bypasses maxWorkers"), and the strict `deliverRevived` accounting only ever
  // applied to Slow Path. The coordinator borrows and KEEPS the slot until the
  // Task reports again.
  if (deps.coordinator !== undefined) {
    const sourceRef = parseReference(text) ?? taskId
    try {
      const attached = await deps.coordinator.attach({
        taskId, content: text, sourceRef, via: 'fast-path',
        ...(routerSessionId === undefined ? {} : { routerSessionId }),
      })
      // The Disposition is what makes a later `accept` for the same sourceRef
      // idempotent; the coordinator already wrote the Input.
      if (attached.attached) deps.store.upsertDisposition(sourceRef, 'fan-out', taskId)
      return attached.attached ? 'fan-out' : 'stopped'
    } catch (error) {
      deps.onError?.(error)
      return 'slow'
    }
  }
  const hasLiveSession = (): boolean => {
    const task = deps.store.getTask(taskId)
    return task?.assignments.some(a => a.workerSessionId !== undefined && a.state !== 'ended') ?? false
  }
  if (!hasLiveSession()) {
    // `launch` rethrows on a real failure; the caller already knows the task is
    // `failed` from the manager, so record the cause instead of swallowing it.
    await deps.workerManager.launch(taskId).catch((error: unknown) => deps.onError?.(error))
  }
  if (hasLiveSession()) {
    // A human-routed message (explicit @reference or panel selection) borrows a
    // `human` slot for the duration of the delivery — the extra-slot rule
    // (spec §7 槽位满: a human message may take ONE slot past maxWorkers), so
    // it is never starved behind a full pool. The borrow is TYPED: taking a
    // normal slot and releasing "extra first" is what left the pool one short.
    const borrowed = deps.slots.tryAcquire('human')
    try {
      // `deliver` injects ONLY — it must not record a second Input (IMPORTANT #6).
      await deps.workerManager.deliver(taskId, text)
    } finally {
      // Return the SAME pool that was taken.
      if (borrowed) deps.slots.release(borrowed)
    }
  } else {
    // Still no session (slot-full queue): the message must not be lost. Queue a
    // wake so the task is started ahead of fresh accepts when a slot frees.
    deps.slots.enqueueWake(taskId)
  }
  // The source message's ref is the explicit reference when present, else the
  // panel selection is the routing source. recordFanOut writes the ONE Input
  // and the fan-out Disposition, keeping the accept-idempotency invariant.
  const sourceRef = parseReference(text) ?? taskId
  recordFanOut(sourceRef, taskId, text, deps.store)
  // A revived Task must go back to `running`. `recordFanOut` only records the
  // Input, and `worker_ack` only promotes `pending`, so a `ready`/`blocked` Task
  // that just received work kept its finished state: the Watchdog scans running
  // work only, so nothing would ever notice it stalling (observed live: a
  // follow-up delivered at 15:04, state still `ready`, silently stuck).
  const revived = deps.store.getTask(taskId)
  if (revived !== undefined && revived.state !== 'running' && !deps.store.isTerminal(taskId)) {
    try {
      deps.store.transition(taskId, 'running', 'router')
      // A revived Task will finish AGAIN, and its terminal key was consumed by
      // the previous run: without this the second `ready` was stored and never
      // announced, so the follow-up looked like it vanished.
      deps.relay.forgetTask(taskId)
    } catch (error) {
      deps.onError?.(error)
    }
  }
  return 'fan-out'
}
