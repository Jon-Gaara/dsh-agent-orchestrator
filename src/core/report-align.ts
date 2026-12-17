/**
 * Deterministic normalization, truncation, and `needsHuman` classification
 * for structured `worker_report` `headline` and `align` fields.
 */
import type { PendingApprovalSummary, ReportActionNeeded, ReportAlign, Task } from '../types.ts'

export const HEADLINE_MAX = 120
export const ALIGN_GOAL_MAX = 120
export const ALIGN_STATUS_MAX = 200
export const ALIGN_APPROACH_ITEMS_MAX = 3
export const ALIGN_APPROACH_ITEM_MAX = 120
export const ALIGN_VERIFICATION_MAX = 200
export const ALIGN_ACTION_TEXT_MAX = 200

const clampText = (
  raw: string,
  max: number,
  field: string,
  trimmed: string[],
): string => {
  if (raw.length <= max) return raw
  if (!trimmed.includes(field)) trimmed.push(field)
  return raw.slice(0, max)
}

export interface NormalizedAlignResult {
  headline?: string
  align?: ReportAlign
  trimmedFields: string[]
}

/**
 * Normalize and deterministically truncate `headline` and `align` fields.
 * Never throws on over-length/over-count inputs; records truncated field names
 * in `trimmedFields` instead.
 */
export function normalizeReportAlign(input: {
  headline?: string
  align?: ReportAlign
}): NormalizedAlignResult {
  const trimmedFields: string[] = []

  let headline: string | undefined
  if (input.headline !== undefined) {
    const clean = input.headline.trim()
    if (clean.length > 0) {
      headline = clampText(clean, HEADLINE_MAX, 'headline', trimmedFields)
    }
  }

  let align: ReportAlign | undefined
  if (input.align !== undefined) {
    const next: ReportAlign = {}
    if (input.align.goal !== undefined) {
      next.goal = clampText(input.align.goal.trim(), ALIGN_GOAL_MAX, 'align.goal', trimmedFields)
    }
    if (input.align.status !== undefined) {
      next.status = clampText(input.align.status.trim(), ALIGN_STATUS_MAX, 'align.status', trimmedFields)
    }
    if (input.align.approach !== undefined) {
      let items = input.align.approach.map((item) => item.trim()).filter((item) => item.length > 0)
      if (items.length > ALIGN_APPROACH_ITEMS_MAX) {
        trimmedFields.push('align.approach')
        items = items.slice(0, ALIGN_APPROACH_ITEMS_MAX)
      }
      next.approach = items.map((item) =>
        clampText(item, ALIGN_APPROACH_ITEM_MAX, 'align.approach', trimmedFields),
      )
    }
    if (input.align.verification !== undefined) {
      next.verification = clampText(
        input.align.verification.trim(),
        ALIGN_VERIFICATION_MAX,
        'align.verification',
        trimmedFields,
      )
    }
    if (input.align.actionNeeded !== undefined) {
      const an: ReportActionNeeded = { required: input.align.actionNeeded.required }
      if (input.align.actionNeeded.text !== undefined) {
        const cleanText = input.align.actionNeeded.text.trim()
        if (cleanText.length > 0) {
          an.text = clampText(
            cleanText,
            ALIGN_ACTION_TEXT_MAX,
            'align.actionNeeded.text',
            trimmedFields,
          )
        }
      }
      next.actionNeeded = an
    }
    align = next
  }

  return {
    ...(headline !== undefined ? { headline } : {}),
    ...(align !== undefined ? { align } : {}),
    trimmedFields,
  }
}

/**
 * Single authoritative `needsHuman` formula shared between Host projection
 * and tests (v1.3.0 §1.2.1).
 */
export function isTaskNeedingHuman(
  task: Pick<Task, 'state' | 'latestReport'>,
  pendingApprovals?: readonly PendingApprovalSummary[] | boolean,
): boolean {
  if (task.state === 'stopped') return false
  const hasApproval = typeof pendingApprovals === 'boolean'
    ? pendingApprovals
    : (pendingApprovals?.length ?? 0) > 0
  return (
    task.state === 'waiting'
    || task.state === 'blocked'
    || task.state === 'failed'
    || task.latestReport?.attention !== undefined
    || task.latestReport?.align?.actionNeeded?.required === true
    || hasApproval
  )
}
