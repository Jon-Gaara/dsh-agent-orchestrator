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
import { normalizeReportAlign } from '../core/report-align.ts'
import type { Report, ReportKind, Attention, Input, ReportAlign } from '../types.ts'
import type { ToolDeps } from './router-tools.ts'
import { resolveActingTaskId, losslessTool } from './router-tools.ts'
import { anyObject, jsonOutput, parse, renderJson } from './tool-kit.ts'
import { readModelFromAgent } from './workspace-root.ts'

export type { ToolDeps } from './router-tools.ts'


const REPORT_KINDS = ['progress', 'waiting', 'ready', 'blocked', 'failed'] as const

const actionNeededSchema = z.object({
  required: z.boolean(),
  text: z.string().optional(),
}).superRefine((val, ctx) => {
  if (val.required && (typeof val.text !== 'string' || val.text.trim().length === 0)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['text'],
      message: 'actionNeeded.text must be non-empty when actionNeeded.required is true',
    })
  }
})

const alignArgsSchema = z.object({
  goal: z.string().optional(),
  status: z.string().optional(),
  approach: z.array(z.string()).optional(),
  verification: z.string().optional(),
  actionNeeded: actionNeededSchema.optional(),
}).loose()

const ackArgsSchema = z.object({ taskId: z.string() })
const reportArgsSchema = z.object({
  taskId: z.string(),
  kind: z.enum(REPORT_KINDS),
  summary: z.string(),
  headline: z.string().optional(),
  align: alignArgsSchema.optional(),
  attention: z.object({ question: z.string() }).loose().optional(),
})
const handbackArgsSchema = z.object({ taskId: z.string(), inputId: z.string(), reason: z.string() })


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
      if (store.isTerminal(taskId)) {
        return { refused: true, reason: `terminal: task ${taskId} is ${task.state}` }
      }
      if (!store.markAssignmentRunning(taskId)) {
        return { refused: true, reason: 'assignment is ended or missing' }
      }
      if (task.state === 'pending') store.transition(taskId, 'running', 'worker')
      return { acknowledged: true, taskId }
    },
  }

  const workerReport: ToolDefinition = {
    name: 'worker_report',
    description:
      'Submit a structured report to the Router. kind waiting REQUIRES attention with a question. ' +
      'Prefer concise headline (<= 120 chars) and align (5-item summary: goal, status, approach <= 3, verification, actionNeeded). ' +
      'Over-length headline/align fields are truncated automatically with trimmedFields reported. ' +
      'Reports on a terminal (stopped) task are refused.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        kind: { type: 'string', enum: [...REPORT_KINDS] },
        summary: { type: 'string' },
        headline: {
          type: 'string',
          description: 'One-line conclusion headline (<= 120 chars).',
        },
        align: {
          type: 'object',
          description: 'Structured 5-item concise conclusion for human/Router alignment.',
          properties: {
            goal: { type: 'string', description: 'One-sentence goal (<= 120 chars).' },
            status: { type: 'string', description: 'Current conclusion/status (<= 200 chars).' },
            approach: {
              type: 'array',
              description: 'Key approach bullet points (at most 3 items, each <= 120 chars).',
              items: { type: 'string' },
            },
            verification: { type: 'string', description: 'Verification result and evidence (<= 200 chars).' },
            actionNeeded: {
              type: 'object',
              description: 'Whether human action or decision is required.',
              properties: {
                required: { type: 'boolean', description: 'True when human decision/action is required.' },
                text: { type: 'string', description: 'Required non-empty action description when required=true (<= 200 chars).' },
              },
              required: ['required'],
            },
          },
        },
        attention: anyObject,
      },
      required: ['taskId', 'kind', 'summary'],
    },
    output: { schema: jsonOutput, render: renderJson },
    async execute(args, exec) {
      const { taskId, kind, summary, headline, align, attention } = parse(reportArgsSchema, args)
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
      const normalized = normalizeReportAlign({
        ...(headline !== undefined ? { headline } : {}),
        ...(align !== undefined ? { align: align as ReportAlign } : {}),
      })
      const report: Report = {
        kind: kind as ReportKind,
        summary,
        producedAt: Date.now(),
        ...(normalized.headline !== undefined ? { headline: normalized.headline } : {}),
        ...(normalized.align !== undefined ? { align: normalized.align } : {}),
        ...(normalized.trimmedFields.length > 0 ? { trimmedFields: normalized.trimmedFields } : {}),
        ...(attention ? { attention: attention as Attention } : {}),
      }
      const workerModel = readModelFromAgent(deps.ctx, exec?.agent)
      if (workerModel !== undefined) {
        store.setWorkerModel(taskId, workerModel)
      }
      // The coordinator is the single writer: record, release the slot, notify.
      // `relay.submit` remains the fallback for a deployment (or a tool-level
      // test) that did not wire one, and does the same three things itself.
      if (deps.coordinator !== undefined) await deps.coordinator.report(taskId, report)
      else await deps.relay.submit(taskId, report)
      return {
        submitted: true,
        taskId,
        kind,
        ...(normalized.trimmedFields.length > 0 ? { trimmedFields: normalized.trimmedFields } : {}),
      }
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
      const result = deps.coordinator !== undefined
        ? deps.coordinator.handback(taskId, inputId, reason)
        : handback(taskId, inputId, reason, store)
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
