/**
 * Pure P0/P1 interruption tier helpers shared between Host and Client.
 * Deliberately free of Node built-in or debug-file imports so browser bundles
 * never pull server modules transitively.
 */
import type { PanelTask, Report } from '../types.ts'

export type InterruptionTier = 'P0' | 'P1' | 'none'

/** Strict P0/P1 classification for a Worker Report. */
export function classifyReportTier(report: Pick<Report, 'kind' | 'align' | 'attention'>): InterruptionTier {
  if (report.kind === 'progress') return 'none'
  if (report.kind === 'waiting' || report.kind === 'blocked' || report.kind === 'failed') return 'P0'
  if (report.kind === 'ready') {
    if (report.align?.actionNeeded?.required === true) return 'P0'
    if (typeof report.attention?.question === 'string' && report.attention.question.trim().length > 0) return 'P0'
    return 'P1'
  }
  return 'none'
}

/** Matching client-side P0 check for PanelTask snapshots (keeps Host & Client unified). */
export function isPanelTaskP0(
  task: Pick<PanelTask, 'state' | 'pendingApprovalTool' | 'pendingApprovals' | 'actionNeeded' | 'align' | 'attentionQuestion'>,
): boolean {
  if (task.state === 'stopped') return false
  if (task.pendingApprovalTool !== undefined || (task.pendingApprovals?.length ?? 0) > 0) return true
  if (task.state === 'waiting' || task.state === 'blocked' || task.state === 'failed') return true
  if (task.state === 'ready') {
    if (task.actionNeeded?.required === true || task.align?.actionNeeded?.required === true) return true
    if (typeof task.attentionQuestion === 'string' && task.attentionQuestion.trim().length > 0) return true
  }
  return false
}
