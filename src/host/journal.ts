/**
 * Exclusive-file Markdown journal sink (v1.4).
 *
 * Writes concise single-line Markdown bullets for terminal outcomes, user
 * follow-up decisions on `waiting` tasks, and settled tool approvals into a
 * plugin-owned daily file (default `dsh-orchestrator-YYYY-MM-DD.md`) under
 * `cfg.journal.dir`.
 *
 * Design invariants:
 * - Exclusive files only: never touches user-authored daily notes, avoiding
 *   concurrent overwrite races with Obsidian/editors.
 * - Serialized non-blocking queue: `mkdir` + `appendFile` run sequentially
 *   off the hot path; disk errors are logged and never block TaskState.
 * - `progress` reports are never recorded.
 * - Single-line safe: newlines and HTML comments (`<!--` / `-->`) are escaped.
 * - Bounded in-memory LRU deduplication by `eventKey`.
 */
import { appendFile, mkdir } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import type { JournalConfig, JournalEventKind } from '../config.ts'
import type { Report, Task } from '../types.ts'
import { shortTitle, SHORT_TITLE_MAX } from '../core/short-title.ts'
import { debugLog } from '../core/debug.ts'

export const DEFAULT_JOURNAL_FILE_PATTERN = 'dsh-orchestrator-YYYY-MM-DD.md'
const DEFAULT_RECORD_EVENTS: readonly JournalEventKind[] = ['terminal', 'decision']
const SEEN_LIMIT = 1024

export interface JournalTerminalInput {
  task: Task
  kind: 'ready' | 'blocked' | 'failed' | 'stopped'
  report?: Report
  at?: number
}

export interface JournalDecisionInput {
  taskId: string
  inputId: string
  content: string
  at?: number
}

export interface JournalApprovalInput {
  approvalId: string
  taskId: string
  toolName: string
  outcome: string
  summary?: string
  at?: number
}

export interface JournalSinkLike {
  recordTerminal: (input: JournalTerminalInput) => void
  recordDecision: (input: JournalDecisionInput) => void
  recordApproval: (input: JournalApprovalInput) => void
  flush: () => Promise<void>
}

/**
 * Collapse newlines/whitespace, escape HTML (`&`, `<`, `>`), and neutralize
 * backticks and Markdown link/image brackets for safe single-line Obsidian bullets.
 */
export function sanitizeJournalText(
  value: string,
  maxLen = 240,
  opts: { codeSpan?: boolean } = {},
): string {
  const collapsed = value
    .replace(/\r?\n|\r/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const truncated = collapsed.length <= maxLen
    ? collapsed
    : `${collapsed.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`
  if (opts.codeSpan === true) {
    // Inside Markdown inline code (`...`), HTML entities are NOT decoded, so
    // replacing backticks prevents breaking out of the span while keeping text readable.
    return truncated.replace(/`/g, '\'')
  }
  return truncated
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`/g, '&#96;')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
}

const formatTimeHHMM = (at: number): string => {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const formatFileName = (pattern: string, at: number): string => {
  const d = new Date(at)
  const yyyy = String(d.getFullYear())
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const raw = pattern
    .replace(/YYYY/g, yyyy)
    .replace(/MM/g, mm)
    .replace(/DD/g, dd)
  const safe = basename(raw.replace(/[\\/]+/g, '/')).trim()
  if (safe.length === 0 || safe === '.' || safe === '..') {
    return formatFileName(DEFAULT_JOURNAL_FILE_PATTERN, at)
  }
  return safe
}

const resolveSafePath = (dir: string, fileName: string): string => {
  const resolvedDir = resolve(dir)
  const candidate = resolve(resolvedDir, fileName)
  const rel = relative(resolvedDir, candidate)
  if (rel.startsWith('..') || isAbsolute(rel) || rel.length === 0) {
    return join(resolvedDir, basename(fileName))
  }
  return candidate
}

export class JournalSink implements JournalSinkLike {
  private readonly enabled: boolean
  private readonly dir: string
  private readonly filePattern: string
  private readonly events: ReadonlySet<JournalEventKind>
  private readonly seenKeys = new Set<string>()
  private readonly onError?: (error: unknown) => void
  private queue: Promise<void> = Promise.resolve()
  private recordedCount = 0
  private lastError: string | undefined

  constructor(opts: { config?: JournalConfig; onError?: (error: unknown) => void } = {}) {
    this.onError = opts.onError
    const cfg = opts.config
    const dir = typeof cfg?.dir === 'string' ? cfg.dir.trim() : ''
    if (cfg?.enabled === true && dir.length === 0) {
      console.warn('[dsh-agent-orchestrator] journal.enabled is true but journal.dir is empty; journal disabled.')
      this.enabled = false
      this.lastError = 'journal.dir is empty'
    } else {
      this.enabled = cfg?.enabled === true && dir.length > 0
    }
    this.dir = dir
    this.filePattern = typeof cfg?.filePattern === 'string' && cfg.filePattern.trim().length > 0
      ? cfg.filePattern.trim()
      : DEFAULT_JOURNAL_FILE_PATTERN
    const configuredEvents = Array.isArray(cfg?.recordEvents) && cfg.recordEvents.length > 0
      ? cfg.recordEvents
      : DEFAULT_RECORD_EVENTS
    this.events = new Set<JournalEventKind>(configuredEvents)
  }

  private rememberKey(key: string): boolean {
    if (this.seenKeys.has(key)) {
      // Refresh LRU order.
      this.seenKeys.delete(key)
      this.seenKeys.add(key)
      return false
    }
    this.seenKeys.add(key)
    while (this.seenKeys.size > SEEN_LIMIT) {
      const oldest = this.seenKeys.values().next().value
      if (oldest === undefined) break
      this.seenKeys.delete(oldest)
    }
    return true
  }

  private enqueue(at: number, line: string): void {
    const fileName = formatFileName(this.filePattern, at)
    const targetPath = resolveSafePath(this.dir, fileName)
    this.queue = this.queue.then(async () => {
      try {
        await mkdir(this.dir, { recursive: true })
        await appendFile(targetPath, `${line}\n`, 'utf-8')
        this.recordedCount++
        this.lastError = undefined
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error)
        debugLog('journal: append failed (non-fatal)', { targetPath, message: String(error) })
        this.onError?.(error)
      }
    })
  }

  recordTerminal(input: JournalTerminalInput): void {
    if (!this.enabled || !this.events.has('terminal')) return
    if (input.report?.kind === 'progress') return
    const at = input.at ?? input.report?.producedAt ?? input.task.ended?.at ?? Date.now()
    const key = input.kind === 'stopped'
      ? `terminal:${input.task.id}:stopped:${at}`
      : `terminal:${input.task.id}:${at}`
    if (!this.rememberKey(key)) return

    const hhmm = formatTimeHHMM(at)
    const safeKind = sanitizeJournalText(input.kind, 32, { codeSpan: true })
    const safeTaskId = sanitizeJournalText(input.task.id, 64, { codeSpan: true })
    const title = sanitizeJournalText(shortTitle(input.task.source.text, SHORT_TITLE_MAX, safeTaskId), SHORT_TITLE_MAX)
    const rawDetail = input.kind === 'stopped'
      ? (input.task.stoppedByHuman ? '人工停止' : (input.task.ended?.reason || '已停止'))
      : (input.report?.headline || input.report?.align?.status || input.report?.summary || input.kind)
    const detail = sanitizeJournalText(rawDetail, 200)
    const line = `- **${hhmm}** \`[${safeKind}]\` ${title}（\`${safeTaskId}\`）— ${detail}（产物：\`tasks/${safeTaskId}/\`）`
    this.enqueue(at, line)
  }

  recordDecision(input: JournalDecisionInput): void {
    if (!this.enabled || !this.events.has('decision')) return
    const at = input.at ?? Date.now()
    const key = `decision:${input.taskId}:${input.inputId}`
    if (!this.rememberKey(key)) return

    const hhmm = formatTimeHHMM(at)
    const safeTaskId = sanitizeJournalText(input.taskId, 64, { codeSpan: true })
    const reply = sanitizeJournalText(input.content, 240)
    const line = `- **${hhmm}** \`[decision]\` \`${safeTaskId}\` 回复追问：${reply}`
    this.enqueue(at, line)
  }

  recordApproval(input: JournalApprovalInput): void {
    if (!this.enabled || !this.events.has('approval')) return
    const at = input.at ?? Date.now()
    const key = `approval:${input.approvalId}`
    if (!this.rememberKey(key)) return

    const hhmm = formatTimeHHMM(at)
    const tool = sanitizeJournalText(input.toolName, 64, { codeSpan: true })
    const summary = typeof input.summary === 'string'
      ? sanitizeJournalText(input.summary, 160, { codeSpan: true })
      : ''
    const suffix = summary.length > 0 ? `（\`${summary}\`）` : ''
    const line = `- **${hhmm}** \`[approval]\` \`${sanitizeJournalText(input.taskId, 64, { codeSpan: true })}\` \`${sanitizeJournalText(input.outcome, 32, { codeSpan: true })}\` \`${tool}\`${suffix}`
    this.enqueue(at, line)
  }

  flush(): Promise<void> {
    return this.queue
  }

  /** Snapshot for the panel observability status strip. */
  getStatus(): { enabled: boolean; dir?: string; recordedCount: number; lastError?: string } {
    return {
      enabled: this.enabled,
      ...(this.dir.length > 0 ? { dir: basename(resolve(this.dir)) || this.dir } : {}),
      recordedCount: this.recordedCount,
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
    }
  }
}
