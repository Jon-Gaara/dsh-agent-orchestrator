/**
 * Worker-side tools. Every tool here is scoped to the Worker preset by
 * `src/index.ts` (a `tools.restrict({ deny })` mask on the agent's own
 * `agent.ctx`), so a Router session never sees `worker_*`.
 *
 * All three tools are worker-scoped writes of the caller's own task. The task
 * a Worker acts on is derived from the TOOL RUN CONTEXT (the calling agent's
 * session → the Task whose assignment holds that session id), never from a
 * static dep: the plugin's deps are built once, globally, so a static
 * `actingTaskId` could never identify the caller. See {@link actingTask}.
 */
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { TaskStore } from '../core/store.ts'
import { handback } from '../core/routing.ts'
import type { Report, ReportKind, Attention, Input } from '../types.ts'
import type { ToolDeps } from './router-tools.ts'
import { resolveActingTaskId, losslessTool } from './router-tools.ts'

export type { ToolDeps } from './router-tools.ts'

const anyObject: JsonSchemaNode = { type: 'object' }
const jsonOutput: JsonSchemaNode = {}
const renderJson = (_args: unknown, value: unknown) => [
  { type: 'text' as const, text: JSON.stringify(value) },
]

const REPORT_KINDS = ['progress', 'waiting', 'ready', 'blocked', 'failed'] as const

const ackArgsSchema = z.object({ taskId: z.string() })
const reportArgsSchema = z.object({
  taskId: z.string(),
  kind: z.enum(REPORT_KINDS),
  summary: z.string(),
  attention: z.object({ question: z.string() }).loose().optional(),
})
const handbackArgsSchema = z.object({ taskId: z.string(), inputId: z.string(), reason: z.string() })

const parse = <S extends z.ZodType>(schema: S, args: unknown): z.infer<S> =>
  schema.parse(args) as z.infer<S>

export function makeWorkerTools(deps: ToolDeps): { defs: ToolDefinition[] } {
  const { store } = deps

  /**
   * Worker scoping, resolved from the TOOL RUN CONTEXT: the calling session is
   * `exec.agent.session.id`, and the Task it may act on is the one whose
   * assignment records that session id (`store.findByWorkerSession`). A tool
   * call naming another task is refused instead of being executed.
   *
   * The check is deliberately independent of existence: a foreign taskId is
   * refused whether or not that task exists, so the refusal carries no
   * information about other tasks. The existing `task not found` / `terminal`
   * refusals stay below it, for the caller's OWN task.
   *
   * When the context cannot identify the calling session (a direct call in
   * tests, or `actingTaskId` set explicitly), `deps.actingTaskId` is the
   * fallback; `undefined` keeps the old permissive behaviour.
   */
  const ownTask = (taskId: string, exec?: ToolRunContext): boolean => {
    const acting = resolveActingTaskId(deps, exec)
    // FAIL CLOSED. An unidentifiable caller used to be allowed through, which
    // meant that removing a Task (the panel does exactly that) unlinked its
    // Worker session — and that still-running Worker could then submit reports
    // for ANY taskId, rewriting other tasks. If we cannot tell which Task the
    // caller serves, it may serve none.
    return acting !== undefined && acting === taskId
  }

  const forbid = (taskId: string, exec?: ToolRunContext) => ({
    refused: true as const,
    reason: `forbidden: worker for task ${resolveActingTaskId(deps, exec) ?? '(unbound)'} may only act on its own task`,
  })

  const workerAck: ToolDefinition = {
    name: 'worker_ack',
    description: 'Acknowledge the assignment: mark it running so the Router knows work has started.',
    parameters: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId'],
    },
    output: { schema: jsonOutput, render: renderJson },
    async execute(args, exec) {
      const { taskId } = parse(ackArgsSchema, args)
      if (!ownTask(taskId, exec)) {
        return forbid(taskId, exec)
      }
      const task = store.getTask(taskId)
      if (!task) return { refused: true, reason: 'task not found' }
      const assignment = task.assignments[0]
      if (assignment) {
        assignment.state = 'running'
        assignment.startedAt ??= Date.now()
      }
      if (task.state === 'pending') store.transition(taskId, 'running', 'worker')
      return { acknowledged: true, taskId }
    },
  }

  const workerReport: ToolDefinition = {
    name: 'worker_report',
    description:
      'Submit a structured report to the Router. kind waiting REQUIRES attention with a question. ' +
      'Reports on a terminal (stopped) task are refused.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        kind: { type: 'string', enum: [...REPORT_KINDS] },
        summary: { type: 'string' },
        attention: anyObject,
      },
      required: ['taskId', 'kind', 'summary'],
    },
    output: { schema: jsonOutput, render: renderJson },
    async execute(args, exec) {
      const { taskId, kind, summary, attention } = parse(reportArgsSchema, args)
      if (!ownTask(taskId, exec)) {
        return forbid(taskId, exec)
      }
      const task = store.getTask(taskId)
      if (!task || store.isTerminal(taskId)) {
        throw new Error(`terminal: task ${taskId} is terminal or missing; reports are refused`)
      }
      if (kind === 'waiting' && !attention) {
        throw new Error('attention required: a waiting report must carry attention.question')
      }
      const report: Report = {
        kind: kind as ReportKind,
        summary,
        producedAt: Date.now(),
        ...(attention ? { attention: attention as Attention } : {}),
      }
      // ReportRelay.submit writes the report, injects ONE message into the
      // Router inbox, dedups terminal notifications, and calls
      // workerManager.complete() — the sole slot-release owner.
      await deps.relay.submit(taskId, report)
      return { submitted: true, taskId, kind }
    },
  }

  const workerHandback: ToolDefinition = {
    name: 'worker_handback',
    description:
      'Hand an input back to the Slow Path. The message is requeued under its own sourceRef and ' +
      'must never be attached back to this task.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        inputId: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['taskId', 'inputId', 'reason'],
    },
    output: { schema: jsonOutput, render: renderJson },
    async execute(args, exec) {
      const { taskId, inputId, reason } = parse(handbackArgsSchema, args)
      if (!ownTask(taskId, exec)) {
        return forbid(taskId, exec)
      }
      const result = handback(taskId, inputId, reason, store)
      if (result.requeue) {
        // The requeued message goes back to the Slow Path. It must NOT be
        // attached back to the origin task: router_route refuses that with the
        // handbackOrigin marker, which is the primitive's own answer.
        const input = store.getTask(taskId)?.inputs.find((i: Input) => i.id === inputId)
        deps.onSlowPath?.(input?.content ?? '', inputId)
      }
      return result
    },
  }

  // Same lossless-result boundary as the Router tools: a report or Task field
  // that happens to be `undefined` would otherwise void the whole result.
  return { defs: [workerAck, workerReport, workerHandback].map(losslessTool) }
}
