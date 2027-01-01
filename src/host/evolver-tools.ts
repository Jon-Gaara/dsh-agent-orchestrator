/**
 * Read-only Evolver tool (`evolve_propose`).
 *
 * Registered ONLY on the Evolver session's own scoped `agent.ctx.tools` (never
 * globally, so neither Router, Workers, nor Reviewers inherit it).
 *
 * Host enforces all safety invariants (`>= 2` real evidence task IDs, immutable
 * core guard, narrow-scope Router evidence gate, rule length & dedup caps).
 */
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { losslessTool } from './router-tools.ts'
import { jsonOutput, parse, renderJson } from './tool-kit.ts'
import type { EvolverManager, EvolverProposalInput } from './evolver-manager.ts'

const TARGETS = ['worker', 'reviewer', 'router'] as const
const SCOPE_KINDS = ['global', 'workspace', 'taskType', 'workspace+taskType'] as const
const NARROW_REASONS = ['handback', 'misroute'] as const

const addOrUpdateSchema = z.object({
  target: z.enum(TARGETS),
  scopeKind: z.enum(SCOPE_KINDS),
  workspaceKey: z.string().optional(),
  taskType: z.string().optional(),
  routerNarrowReason: z.enum(NARROW_REASONS).optional(),
  rule: z.string().trim().min(1),
  rationale: z.string().trim().min(1),
  evidenceTaskIds: z.array(z.string().trim().min(1)).min(1),
  supersedesId: z.string().trim().min(1).optional(),
})

const retireSchema = z.object({
  policyId: z.string().trim().min(1),
  reason: z.string().trim().min(1),
})

const evolveProposeArgsSchema = z.object({
  summary: z.string().trim().min(1),
  addOrUpdate: z.array(addOrUpdateSchema).max(3).optional(),
  retire: z.array(retireSchema).max(3).optional(),
})

export function makeEvolveProposeTool(evolverManager: Pick<EvolverManager, 'submitProposal'>): ToolDefinition {
  const def: ToolDefinition = {
    name: 'evolve_propose',
    description:
      'Submit structured RSI policy proposals (at most 3 addOrUpdate and 3 retire). ' +
      'Prefer worker/reviewer pitfall rules; router rules require handback or misroute evidence.',
    parameters: {
      type: 'object',
      properties: {
        summary: {
          type: 'string',
          description: 'Concise reflection summary (<= 400 chars).',
        },
        addOrUpdate: {
          type: 'array',
          description: 'Up to 3 new or superseding policy proposals.',
          items: {
            type: 'object',
            properties: {
              target: { type: 'string', enum: [...TARGETS] },
              scopeKind: {
                type: 'string',
                enum: [...SCOPE_KINDS],
                description: 'When target is "router", ONLY "workspace" or "workspace+taskType" is allowed ("global" is rejected).',
              },
              workspaceKey: { type: 'string', description: 'Required (non-empty path) for workspace / workspace+taskType scope.' },
              taskType: { type: 'string', description: 'Required for taskType / workspace+taskType scope.' },
              routerNarrowReason: {
                type: 'string',
                enum: [...NARROW_REASONS],
                description: 'Required when target is "router" (handback or misroute only; must pair with workspace / workspace+taskType scope and valid workspaceKey).',
              },
              rule: { type: 'string', description: 'Actionable rule (condition + concrete action, <= 160 chars).' },
              rationale: { type: 'string', description: 'Why this rule addresses repeated failures (<= 200 chars).' },
              evidenceTaskIds: {
                type: 'array',
                items: { type: 'string' },
                description: 'At least 2 distinct real taskIds observed in the reflection brief.',
              },
              supersedesId: { type: 'string', description: 'Existing policyId when revising/merging an older rule.' },
            },
            required: ['target', 'scopeKind', 'rule', 'rationale', 'evidenceTaskIds'],
          },
        },
        retire: {
          type: 'array',
          description: 'Up to 3 existing policyIds to retire as stale or unhelpful.',
          items: {
            type: 'object',
            properties: {
              policyId: { type: 'string' },
              reason: { type: 'string' },
            },
            required: ['policyId', 'reason'],
          },
        },
      },
      required: ['summary'],
    },
    output: { schema: jsonOutput, render: renderJson },
    async execute(args: unknown, exec: ToolRunContext) {
      const parsed = parse(evolveProposeArgsSchema, args) as EvolverProposalInput
      const sessionId = String((exec as { agent?: { session?: { id?: unknown } } })?.agent?.session?.id ?? '')
      if (sessionId.length === 0) {
        return { refused: true, reason: 'cannot resolve evolver session id' }
      }
      return evolverManager.submitProposal(sessionId, parsed)
    },
  }
  return losslessTool(def)
}
