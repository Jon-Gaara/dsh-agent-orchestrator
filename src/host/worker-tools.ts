/**
 * Worker-side tools. Every tool here is scoped to the Worker preset by
 * `src/index.ts` (a `tools.restrict({ deny })` mask on the agent's own
 * `agent.ctx`), so a Router session never sees `worker_*`.
 *
 * All three tools are worker-scoped writes of the caller's own task:
 * `deps.actingTaskId` (set by the plugin entry from the worker session
 * binding) is the task a Worker acts on. A tool call naming a different task is
 * refused — see {@link ownTask} below, which mirrors `router_read`'s
 * `forbidden` pattern on the read side (router-tools.ts).
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { TaskStore } from '../core/store.ts'
import { handback } from '../core/routing.ts'
import type { Report, ReportKind, Attention, Input } from '../types.ts'
import type { ToolDeps } from './router-tools.ts'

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
   * Worker scoping, the write-side mirror of `router_read`'s `forbidden` check
   * in router-tools.ts: a Worker session is bound to ONE task
   * (`deps.actingTaskId`, set by the plugin entry from the session binding), so
   * a tool call naming another task is refused instead of being executed.
   *
   * The check is deliberately independent of existence: a foreign taskId is
   * refused whether or not that task exists, so the refusal carries no
   * information about other tasks. The existing `task not found` / `terminal`
   * refusals stay below it, for the caller's OWN task.
   *
   * `undefined` (a tool executed outside a worker session binding — tests, and
   * any future non-worker call site) keeps the old permissive behaviour; the
   * plugin entry only ever hands these defs to worker-preset agents.
   */
  const ownTask = (taskId: string): boolean =>
    deps.actingTaskId === undefined || deps.actingTaskId === taskId

  const workerAck: ToolDefinition = {
    name: 'worker_ack',
    description: 'Acknowledge the assignment: mark it running so the Router knows work has started.',
    parameters: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId'],
    },
    output: { schema: jsonOutput, render: renderJson },
    async execute(args) {
      const { taskId } = parse(ackArgsSchema, args)
      if (!ownTask(taskId)) {
        return { refused: true, reason: `forbidden: worker for task ${deps.actingTaskId} may only act on its own task` }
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
    async execute(args) {
      const { taskId, kind, summary, attention } = parse(reportArgsSchema, args)
      if (!ownTask(taskId)) {
        return { refused: true, reason: `forbidden: worker for task ${deps.actingTaskId} may only act on its own task` }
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
    async execute(args) {
      const { taskId, inputId, reason } = parse(handbackArgsSchema, args)
      if (!ownTask(taskId)) {
        return { refused: true, reason: `forbidden: worker for task ${deps.actingTaskId} may only act on its own task` }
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

  return { defs: [workerAck, workerReport, workerHandback] }
}
