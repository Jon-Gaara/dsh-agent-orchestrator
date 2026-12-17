/**
 * Read-only Reviewer tool (`review_report`).
 *
 * Registered ONLY on the Review session's own scoped `agent.ctx.tools` (never
 * globally, so neither Router nor normal Workers inherit it).
 *
 * Does NOT accept `runId`, `model`, or `heterogeneous` from the model:
 * Host derives `{ taskId, runId }` from `reviewSessions.get(exec.agent.session.id)`
 * and fills `model` / `heterogeneous` from real session records.
 */
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { losslessTool } from './router-tools.ts'
import { jsonOutput, parse, renderJson } from './tool-kit.ts'
import type { ReviewManager } from './review-manager.ts'

const SEVERITIES = ['critical', 'major', 'minor', 'nit'] as const
const VERDICTS = ['passed', 'issues'] as const

const findingSchema = z.object({
  severity: z.enum(SEVERITIES),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  summary: z.string().trim().min(1),
  evidence: z.string().optional(),
})

const reviewReportArgsSchema = z.object({
  verdict: z.enum(VERDICTS),
  summary: z.string().trim().min(1),
  findings: z.array(findingSchema).optional(),
})

export function makeReviewReportTool(reviewManager: Pick<ReviewManager, 'submitReport'>): ToolDefinition {
  const def: ToolDefinition = {
    name: 'review_report',
    description:
      'Submit the independent read-only final review report for the assigned task. ' +
      'Do not supply runId or model metadata; the Host resolves them from your review session.',
    parameters: {
      type: 'object',
      properties: {
        verdict: {
          type: 'string',
          enum: [...VERDICTS],
          description: 'passed when no material defect remains; issues when defects or gaps were found.',
        },
        summary: {
          type: 'string',
          description: 'Concise overall review conclusion (<= 600 chars).',
        },
        findings: {
          type: 'array',
          description: 'Structured review findings (at most 20 items).',
          items: {
            type: 'object',
            properties: {
              severity: { type: 'string', enum: [...SEVERITIES] },
              file: { type: 'string', description: 'Relevant file path (<= 260 chars).' },
              line: { type: 'integer', description: '1-based line number if applicable.' },
              summary: { type: 'string', description: 'Finding summary (<= 200 chars).' },
              evidence: { type: 'string', description: 'Concrete evidence observed (<= 400 chars).' },
            },
            required: ['severity', 'summary'],
          },
        },
      },
      required: ['verdict', 'summary'],
    },
    output: { schema: jsonOutput, render: renderJson },
    async execute(args, exec?: ToolRunContext) {
      const parsed = parse(reviewReportArgsSchema, args)
      const sessionId = (exec as { agent?: { session?: { id?: unknown } } } | undefined)?.agent?.session?.id
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return {
          refused: true,
          reason: 'forbidden: review_report requires an identified review session',
        }
      }
      try {
        return await reviewManager.submitReport(sessionId, parsed, exec?.agent)
      } catch (error) {
        return {
          refused: true,
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }
  return losslessTool(def)
}
