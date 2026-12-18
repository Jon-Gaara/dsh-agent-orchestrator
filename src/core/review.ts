/**
 * Pure normalization and heterogeneity helpers for independent read-only reviews (v1.4).
 */
import type { ReviewFinding, ReviewFindingSeverity, ReviewModelInfo } from '../types.ts'

export const REVIEW_SUMMARY_MAX = 600
export const REVIEW_FINDINGS_MAX = 20
export const REVIEW_FINDING_FILE_MAX = 260
export const REVIEW_FINDING_SUMMARY_MAX = 200
export const REVIEW_FINDING_EVIDENCE_MAX = 400

export interface RawReviewFinding {
  severity: ReviewFindingSeverity
  file?: string
  line?: number
  summary: string
  evidence?: string
}

export interface NormalizedReviewSubmission {
  verdict: 'passed' | 'issues'
  summary: string
  findings: ReviewFinding[]
  trimmedFields: string[]
}

const trimLimit = (
  value: string,
  max: number,
  fieldName: string,
  trimmed: Set<string>,
): string => {
  const clean = value.trim()
  if (clean.length <= max) return clean
  trimmed.add(fieldName)
  return `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

/**
 * Truncate over-length review fields deterministically without throwing,
 * recording trimmed field names in `trimmedFields`.
 */
export function normalizeReviewSubmission(input: {
  verdict: 'passed' | 'issues'
  summary: string
  findings?: readonly RawReviewFinding[]
}): NormalizedReviewSubmission {
  const trimmed = new Set<string>()
  const summary = trimLimit(input.summary, REVIEW_SUMMARY_MAX, 'summary', trimmed)
  const rawFindings = Array.isArray(input.findings) ? input.findings : []
  if (rawFindings.length > REVIEW_FINDINGS_MAX) {
    trimmed.add('findings')
  }
  const findings: ReviewFinding[] = []
  for (const item of rawFindings.slice(0, REVIEW_FINDINGS_MAX)) {
    const file = typeof item.file === 'string' && item.file.trim().length > 0
      ? trimLimit(item.file, REVIEW_FINDING_FILE_MAX, 'findings.file', trimmed)
      : undefined
    const line = typeof item.line === 'number' && Number.isInteger(item.line) && item.line > 0
      ? item.line
      : undefined
    const itemSummary = trimLimit(item.summary, REVIEW_FINDING_SUMMARY_MAX, 'findings.summary', trimmed)
    const evidence = typeof item.evidence === 'string' && item.evidence.trim().length > 0
      ? trimLimit(item.evidence, REVIEW_FINDING_EVIDENCE_MAX, 'findings.evidence', trimmed)
      : undefined
    findings.push({
      severity: item.severity,
      ...(file !== undefined ? { file } : {}),
      ...(line !== undefined ? { line } : {}),
      summary: itemSummary,
      ...(evidence !== undefined ? { evidence } : {}),
    })
  }
  return {
    verdict: input.verdict,
    summary,
    findings,
    trimmedFields: [...trimmed],
  }
}

/** Extract a valid `{ provider, model }` pair or return `undefined`. */
export function normalizeModelInfo(raw: unknown): ReviewModelInfo | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const record = raw as { provider?: unknown; model?: unknown }
  const provider = typeof record.provider === 'string' ? record.provider.trim() : ''
  const model = typeof record.model === 'string' ? record.model.trim() : ''
  if (provider.length === 0 || model.length === 0) return undefined
  return { provider, model }
}

/**
 * Compare main Worker and Reviewer models.
 * Returns `true` only when both models are known and differ in provider or model id.
 */
export function computeHeterogeneity(
  workerModel?: ReviewModelInfo,
  reviewerModel?: ReviewModelInfo,
): boolean {
  const w = normalizeModelInfo(workerModel)
  const r = normalizeModelInfo(reviewerModel)
  if (w === undefined || r === undefined) return false
  return w.provider.toLowerCase() !== r.provider.toLowerCase()
    || w.model.toLowerCase() !== r.model.toLowerCase()
}
