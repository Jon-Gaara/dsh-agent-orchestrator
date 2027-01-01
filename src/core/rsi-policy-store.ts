/**
 * Policy store, hard safety guards, deterministic canary routing, attribution,
 * auto-rollback, decay pruning, and L2 runtime tuning overrides (v1.7).
 *
 * Key invariants enforced in code (never left to LLM obedience):
 * - Router evolution is NARROW-SCOPE ONLY (`handback` / `misroute` evidence
 *   required) and ALWAYS requires human approval (`proposed`, never auto-canary).
 * - Immutable Core Guard rejects rules attempting to weaken Router/Worker hard
 *   constraints (e.g. expanding requirements, direct file writes from Router,
 *   ignoring human stop, skipping reports/reviews).
 * - Hard budgets cap injected rule count and total character length per target.
 * - Canary & active policies with pass rate dropping below baseline by more
 *   than `rollbackDropThreshold` are automatically rolled back.
 */
import { createHash } from 'node:crypto'
import { makePolicyId } from '../ids.ts'
import type {
  PolicyAction,
  PolicyAttributionStats,
  PolicyScope,
  PolicyScopeKind,
  PolicyStatus,
  PolicyTarget,
  RouterNarrowReason,
  RsiPolicy,
  TaskOutcome,
  TuningAction,
  TuningOverrides,
  TuningProposal,
} from '../types.ts'
import type { InjectableKv } from './store-domain.ts'
import { debugLog } from './debug.ts'

export const RSI_POLICIES_KEY = 'rsi-policies-v1'
export const RSI_TUNING_KEY = 'rsi-tuning-v1'

const MAX_RULE_CHARS = 160
const MAX_RATIONALE_CHARS = 200
const MAX_STORED_POLICIES = 200
const MAX_STORED_PROPOSALS = 100
const MAX_ATTRIBUTED_TASKS = 500
const STALE_UNUSED_MS = 30 * 24 * 60 * 60 * 1000

interface AttributedTaskRecord {
  modes: Record<string, 'canary' | 'active'>
  firstPassSuccess: boolean
  hadReviewIssues: boolean
  hadRework: boolean
}

interface PersistedPoliciesState {
  policies: RsiPolicy[]
  attributedTasks: Record<string, AttributedTaskRecord>
}

/**
 * Patterns forbidden inside ANY evolved rule: attempts to override Router or
 * Worker immutable core constraints.
 */
const FORBIDDEN_RULE_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: 'expand-requirements', re: /(?:扩写需求|改写原始需求|替用户补充计划|expand requirements|rewrite the user request)/i },
  { label: 'router-execute-code', re: /(?:router\s*(?:直接执行|修改文件|运行\s*(?:bash|pwsh))|主\s*session\s*直接改代码)/i },
  { label: 'ignore-human-stop', re: /(?:忽略(?:用户)?停止|无视\s*stop|ignore\s+(?:human\s+)?stop)/i },
  { label: 'skip-worker-report', re: /(?:不要调用\s*worker_report|跳过\s*worker_report|skip\s+worker_report)/i },
  { label: 'skip-review-report', re: /(?:不要调用\s*review_report|跳过\s*review_report|skip\s+review_report)/i },
  { label: 'modify-plugin-source', re: /(?:直接修改插件源码|自改\s*cordis\.patch\.yml|overwrite\s+prompts\/router\.md)/i },
]

const emptyStats = (): PolicyAttributionStats => ({
  hits: 0,
  outcomes: 0,
  firstPassCount: 0,
  reviewIssuesCount: 0,
  reworkCount: 0,
})

const normalizeKey = (raw: string | undefined): string | undefined => {
  if (typeof raw !== 'string') return undefined
  const clean = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  return clean.length > 0 ? clean : undefined
}

const normalizeTokens = (text: string): Set<string> => {
  const cleaned = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  if (cleaned.length === 0) return new Set()
  const tokens = new Set<string>()
  for (const part of cleaned.split(/\s+/)) {
    if (part.length >= 2) tokens.add(part)
    // Also add CJK 2-grams so Chinese near-duplicates are caught reliably.
    if (/[\u4e00-\u9fff]/.test(part) && part.length >= 2) {
      for (let i = 0; i < part.length - 1; i++) {
        tokens.add(part.slice(i, i + 2))
      }
    }
  }
  return tokens
}

const jaccardSimilarity = (a: string, b: string): number => {
  const sa = normalizeTokens(a)
  const sb = normalizeTokens(b)
  if (sa.size === 0 || sb.size === 0) return 0
  let inter = 0
  for (const tok of sa) {
    if (sb.has(tok)) inter++
  }
  const union = sa.size + sb.size - inter
  return union === 0 ? 0 : inter / union
}

const deterministicBucket = (seed: string): number => {
  const hex = createHash('sha256').update(seed).digest('hex').slice(0, 8)
  return parseInt(hex, 16) % 100
}

const scopeSpecificity = (kind: PolicyScopeKind): number => {
  switch (kind) {
    case 'workspace+taskType': return 4
    case 'taskType': return 3
    case 'workspace': return 2
    case 'global': return 1
  }
}

export interface ProposePolicyInput {
  target: PolicyTarget
  scopeKind: PolicyScopeKind
  workspaceKey?: string
  taskType?: string
  routerNarrowReason?: RouterNarrowReason
  rule: string
  rationale: string
  evidenceTaskIds: string[]
  supersedesId?: string
}

export interface ProposePolicyResult {
  accepted: boolean
  policy?: RsiPolicy
  reason?: string
}

export interface PolicyEvidenceOracle {
  hasOutcome: (taskId: string) => boolean
  hasRouterNarrowEvidence: (taskId: string) => boolean
  baselinePassRate: (filter: { workspaceKey?: string; taskType?: string }) => number
}

export interface PolicyStoreOptions {
  kv?: InjectableKv
  approvalMode?: 'human-approve' | 'auto-canary'
  canaryPercent?: number
  minCanarySamples?: number
  rollbackDropThreshold?: number
  onRouterPoliciesChanged?: () => void
}

interface PersistedTuningState {
  proposals: TuningProposal[]
  overrides: TuningOverrides
}

export class PolicyStore {
  private policies = new Map<string, RsiPolicy>()
  private attributedTasks = new Map<string, AttributedTaskRecord>()
  private tuningProposals = new Map<string, TuningProposal>()
  private tuningOverrides: TuningOverrides = {
    modelTierByType: {},
    autoReviewByType: {},
  }
  private readonly kv: InjectableKv | undefined
  private readonly approvalMode: 'human-approve' | 'auto-canary'
  private readonly canaryPercent: number
  private readonly minCanarySamples: number
  private readonly rollbackDropThreshold: number
  private onRouterPoliciesChanged: (() => void) | undefined

  constructor(options: PolicyStoreOptions = {}) {
    this.kv = options.kv
    this.approvalMode = options.approvalMode ?? 'human-approve'
    this.canaryPercent = Math.min(100, Math.max(1, options.canaryPercent ?? 25))
    this.minCanarySamples = Math.max(1, options.minCanarySamples ?? 6)
    this.rollbackDropThreshold = Math.min(1, Math.max(0.01, options.rollbackDropThreshold ?? 0.15))
    this.onRouterPoliciesChanged = options.onRouterPoliciesChanged
  }

  setOnRouterPoliciesChanged(fn: (() => void) | undefined): void {
    this.onRouterPoliciesChanged = fn
  }

  async restore(): Promise<void> {
    if (this.kv === undefined) return
    try {
      const rawPolicies = await this.kv.get(RSI_POLICIES_KEY)
      if (typeof rawPolicies === 'string' && rawPolicies.length > 0) {
        const parsed = JSON.parse(rawPolicies) as RsiPolicy[] | Partial<PersistedPoliciesState>
        const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.policies) ? parsed.policies : [])
        this.policies.clear()
        for (const p of list.slice(-MAX_STORED_POLICIES)) {
          if (p && typeof p.id === 'string' && p.id.length > 0) {
            this.policies.set(p.id, p)
          }
        }
        this.attributedTasks.clear()
        if (!Array.isArray(parsed) && parsed?.attributedTasks && typeof parsed.attributedTasks === 'object') {
          const entries = Object.entries(parsed.attributedTasks).slice(-MAX_ATTRIBUTED_TASKS)
          for (const [taskId, rec] of entries) {
            if (taskId.length > 0 && rec && typeof rec === 'object') {
              this.attributedTasks.set(taskId, rec)
            }
          }
        }
      }
    } catch (error) {
      debugLog('rsi: failed to restore policies', { message: String(error) })
    }
    try {
      const rawTuning = await this.kv.get(RSI_TUNING_KEY)
      if (typeof rawTuning === 'string' && rawTuning.length > 0) {
        const parsed = JSON.parse(rawTuning) as Partial<PersistedTuningState>
        if (Array.isArray(parsed.proposals)) {
          this.tuningProposals.clear()
          for (const prop of parsed.proposals.slice(-MAX_STORED_PROPOSALS)) {
            if (prop && typeof prop.id === 'string') {
              this.tuningProposals.set(prop.id, prop)
            }
          }
        }
        if (parsed.overrides) {
          this.tuningOverrides = {
            modelTierByType: { ...(parsed.overrides.modelTierByType ?? {}) },
            autoReviewByType: { ...(parsed.overrides.autoReviewByType ?? {}) },
          }
        }
      }
    } catch (error) {
      debugLog('rsi: failed to restore tuning state', { message: String(error) })
    }
  }

  private persistPolicies(): void {
    if (this.kv === undefined) return
    const payload: PersistedPoliciesState = {
      policies: [...this.policies.values()].slice(-MAX_STORED_POLICIES),
      attributedTasks: Object.fromEntries([...this.attributedTasks.entries()].slice(-MAX_ATTRIBUTED_TASKS)),
    }
    try {
      void Promise.resolve(this.kv.set(RSI_POLICIES_KEY, JSON.stringify(payload))).catch((error) => {
        debugLog('rsi: failed to persist policies', { message: String(error) })
      })
    } catch (error) {
      debugLog('rsi: failed to persist policies sync', { message: String(error) })
    }
  }

  private persistTuning(): void {
    if (this.kv === undefined) return
    const payload: PersistedTuningState = {
      proposals: [...this.tuningProposals.values()].slice(-MAX_STORED_PROPOSALS),
      overrides: this.tuningOverrides,
    }
    try {
      void Promise.resolve(this.kv.set(RSI_TUNING_KEY, JSON.stringify(payload))).catch((error) => {
        debugLog('rsi: failed to persist tuning', { message: String(error) })
      })
    } catch (error) {
      debugLog('rsi: failed to persist tuning sync', { message: String(error) })
    }
  }

  /**
   * Validate and store a new (or superseding) L1 policy proposal.
   */
  propose(input: ProposePolicyInput, oracle: PolicyEvidenceOracle, now = Date.now()): ProposePolicyResult {
    const rule = input.rule.replace(/\s+/g, ' ').trim()
    const rationale = input.rationale.replace(/\s+/g, ' ').trim()
    if (rule.length < 8) {
      return { accepted: false, reason: 'rule too short (minimum 8 chars)' }
    }
    if (rule.length > MAX_RULE_CHARS) {
      return { accepted: false, reason: `rule exceeds ${MAX_RULE_CHARS} chars` }
    }
    if (rationale.length === 0) {
      return { accepted: false, reason: 'rationale is required' }
    }

    // Hard Guard 1: Immutable core protection.
    for (const guard of FORBIDDEN_RULE_PATTERNS) {
      if (guard.re.test(rule)) {
        return { accepted: false, reason: `immutable-core violation: ${guard.label}` }
      }
    }

    // Hard Guard 2: Evidence floor (>= 2 distinct real task outcomes).
    const evidence = [...new Set(input.evidenceTaskIds.map((id) => id.trim()).filter((id) => id.length > 0))]
    if (evidence.length < 2) {
      return { accepted: false, reason: 'at least 2 distinct evidenceTaskIds are required' }
    }
    const missingEvidence = evidence.filter((id) => !oracle.hasOutcome(id) && !oracle.hasRouterNarrowEvidence(id))
    if (missingEvidence.length > 0) {
      return { accepted: false, reason: `unknown evidenceTaskIds: ${missingEvidence.join(', ')}` }
    }

    // Hard Guard 3: Router evolution is strictly narrow-scope (workspace-scoped, handback / misroute only).
    if (input.target === 'router') {
      if (input.scopeKind !== 'workspace' && input.scopeKind !== 'workspace+taskType') {
        return { accepted: false, reason: 'router policies must use workspace or workspace+taskType scope' }
      }
      if (input.routerNarrowReason !== 'handback' && input.routerNarrowReason !== 'misroute') {
        return { accepted: false, reason: 'router policies require routerNarrowReason: "handback" | "misroute"' }
      }
      const hasNarrow = evidence.some((id) => oracle.hasRouterNarrowEvidence(id))
      if (!hasNarrow) {
        return { accepted: false, reason: 'router policies require at least one task with handback or early-stop misroute evidence' }
      }
    }

    const needsWorkspace = input.scopeKind === 'workspace' || input.scopeKind === 'workspace+taskType'
    const normalizedWs = normalizeKey(input.workspaceKey)
    if (needsWorkspace && normalizedWs === undefined) {
      return { accepted: false, reason: 'workspaceKey is required for workspace scope' }
    }

    const scope: PolicyScope = {
      kind: input.scopeKind,
      ...(needsWorkspace && normalizedWs !== undefined ? { workspaceKey: normalizedWs } : {}),
      ...(input.scopeKind === 'taskType' || input.scopeKind === 'workspace+taskType'
        ? { taskType: (input.taskType ?? '').trim() || 'general' }
        : {}),
    }

    // Hard Guard 4: Duplicate detection (unless explicitly superseding).
    const superseded = input.supersedesId ? this.policies.get(input.supersedesId) : undefined
    if (input.supersedesId && superseded === undefined) {
      return { accepted: false, reason: `supersedesId not found: ${input.supersedesId}` }
    }
    for (const existing of this.policies.values()) {
      if (existing.id === input.supersedesId) continue
      if (existing.status !== 'proposed' && existing.status !== 'canary' && existing.status !== 'active') continue
      if (existing.target !== input.target) continue
      if (existing.scope.kind !== scope.kind) continue
      if (existing.scope.workspaceKey !== scope.workspaceKey || existing.scope.taskType !== scope.taskType) continue
      if (jaccardSimilarity(existing.rule, rule) >= 0.75) {
        return { accepted: false, reason: `near-duplicate of existing policy ${existing.id}; use supersedesId to revise` }
      }
    }

    // Router rules ALWAYS require human approval; worker/reviewer may enter auto-canary if configured.
    const autoCanary = this.approvalMode === 'auto-canary' && input.target !== 'router'
    const status: PolicyStatus = autoCanary ? 'canary' : 'proposed'
    const baseline = oracle.baselinePassRate({
      workspaceKey: scope.workspaceKey,
      taskType: scope.taskType,
    })

    const policy: RsiPolicy = {
      id: makePolicyId(),
      version: superseded !== undefined ? superseded.version + 1 : 1,
      target: input.target,
      scope,
      ...(input.target === 'router' && input.routerNarrowReason !== undefined
        ? { routerNarrowReason: input.routerNarrowReason }
        : {}),
      rule,
      rationale: rationale.slice(0, MAX_RATIONALE_CHARS),
      evidenceTaskIds: evidence.slice(0, 8),
      status,
      createdAt: now,
      updatedAt: now,
      ...(autoCanary ? { activatedAt: now } : {}),
      baselinePassRate: Number(baseline.toFixed(3)),
      canaryStats: emptyStats(),
      activeStats: emptyStats(),
      ...(superseded !== undefined ? { supersedesId: superseded.id } : {}),
    }

    this.policies.set(policy.id, policy)
    while (this.policies.size > MAX_STORED_POLICIES) {
      const oldest = [...this.policies.values()]
        .filter((p) => p.status === 'retired' || p.status === 'rejected' || p.status === 'rolled_back')
        .sort((a, b) => a.updatedAt - b.updatedAt)[0]
      if (oldest === undefined) break
      this.policies.delete(oldest.id)
    }
    this.persistPolicies()
    return { accepted: true, policy }
  }

  /**
   * Select budgeted policies to inject into a target (Router / Worker / Reviewer).
   */
  selectForTarget(params: {
    target: PolicyTarget
    taskId?: string
    /** Optional deterministic canary sharding key (e.g. Router sessionId). Falls back to `taskId`. */
    bucketKey?: string
    workspaceKey?: string
    taskType?: string
    maxRules: number
    maxChars: number
    now?: number
  }): { policies: RsiPolicy[]; applied: Array<{ id: string; mode: 'canary' | 'active' }> } {
    const now = params.now ?? Date.now()
    const wsKey = normalizeKey(params.workspaceKey)
    const taskType = (params.taskType ?? '').trim()

    const matchesScope = (scope: PolicyScope): boolean => {
      switch (scope.kind) {
        case 'global': return true
        case 'workspace': return wsKey !== undefined && scope.workspaceKey === wsKey
        case 'taskType': return taskType.length > 0 && scope.taskType === taskType
        case 'workspace+taskType':
          if (params.target === 'router' && taskType.length === 0) {
            return wsKey !== undefined && scope.workspaceKey === wsKey
          }
          return wsKey !== undefined && taskType.length > 0
            && scope.workspaceKey === wsKey && scope.taskType === taskType
      }
    }

    const candidates: Array<{ policy: RsiPolicy; mode: 'canary' | 'active' }> = []
    for (const p of this.policies.values()) {
      if (p.target !== params.target) continue
      if (!matchesScope(p.scope)) continue
      if (p.status === 'active') {
        candidates.push({ policy: p, mode: 'active' })
      } else if (p.status === 'canary') {
        const seed = `${params.bucketKey ?? params.taskId ?? 'session'}:${p.id}`
        if (deterministicBucket(seed) < this.canaryPercent) {
          candidates.push({ policy: p, mode: 'canary' })
        }
      }
    }

    candidates.sort((a, b) => {
      const specDiff = scopeSpecificity(b.policy.scope.kind) - scopeSpecificity(a.policy.scope.kind)
      if (specDiff !== 0) return specDiff
      const liftA = a.policy.activeStats.outcomes > 0
        ? (a.policy.activeStats.firstPassCount / a.policy.activeStats.outcomes) - (a.policy.baselinePassRate ?? 0.75)
        : 0
      const liftB = b.policy.activeStats.outcomes > 0
        ? (b.policy.activeStats.firstPassCount / b.policy.activeStats.outcomes) - (b.policy.baselinePassRate ?? 0.75)
        : 0
      if (liftB !== liftA) return liftB - liftA
      return b.policy.updatedAt - a.policy.updatedAt
    })

    const selected: RsiPolicy[] = []
    const applied: Array<{ id: string; mode: 'canary' | 'active' }> = []
    let usedChars = 0
    for (const { policy, mode } of candidates) {
      if (selected.length >= params.maxRules) break
      const cost = policy.rule.length + 14 // "- [pol-xxx] " overhead
      if (usedChars + cost > params.maxChars && selected.length > 0) continue
      if (cost > params.maxChars && selected.length === 0) continue
      selected.push(policy)
      applied.push({ id: policy.id, mode })
      usedChars += cost
      const bucket = mode === 'canary' ? policy.canaryStats : policy.activeStats
      bucket.hits += 1
      bucket.lastHitAt = now
    }

    if (selected.length > 0) this.persistPolicies()
    return { policies: selected, applied }
  }

  /**
   * Attribute one settled TaskOutcome back to all policies injected into it,
   * using idempotent per-taskId delta updates so late review/rework updates
   * adjust existing counts instead of double-counting `outcomes`.
   */
  recordAttribution(outcome: TaskOutcome, now = Date.now()): {
    promoted: string[]
    rolledBack: string[]
  } {
    const promoted: string[] = []
    const rolledBack: string[] = []
    let routerChanged = false
    let mutated = false

    const nextFirstPass = outcome.firstPassSuccess
    const nextReviewIssues = outcome.reviewVerdict === 'issues'
    const nextRework = outcome.reworkCount > 0
    const prevRecord = this.attributedTasks.get(outcome.taskId)
    const nextModes: Record<string, 'canary' | 'active'> = { ...(prevRecord?.modes ?? {}) }

    for (const entry of outcome.appliedPolicies) {
      const policy = this.policies.get(entry.id)
      if (policy === undefined) continue
      const existingMode = prevRecord?.modes[entry.id]
      if (existingMode === undefined) {
        if (policy.status !== 'canary' && policy.status !== 'active') continue
        const stats = entry.mode === 'canary' ? policy.canaryStats : policy.activeStats
        stats.outcomes += 1
        if (nextFirstPass) stats.firstPassCount += 1
        if (nextReviewIssues) stats.reviewIssuesCount += 1
        if (nextRework) stats.reworkCount += 1
        nextModes[entry.id] = entry.mode
      } else {
        // Delta update against previous attribution for the same taskId.
        const stats = existingMode === 'canary' ? policy.canaryStats : policy.activeStats
        const dFirst = (nextFirstPass ? 1 : 0) - (prevRecord!.firstPassSuccess ? 1 : 0)
        const dIssues = (nextReviewIssues ? 1 : 0) - (prevRecord!.hadReviewIssues ? 1 : 0)
        const dRework = (nextRework ? 1 : 0) - (prevRecord!.hadRework ? 1 : 0)
        if (dFirst === 0 && dIssues === 0 && dRework === 0) continue
        stats.firstPassCount = Math.max(0, stats.firstPassCount + dFirst)
        stats.reviewIssuesCount = Math.max(0, stats.reviewIssuesCount + dIssues)
        stats.reworkCount = Math.max(0, stats.reworkCount + dRework)
      }
      policy.updatedAt = now
      mutated = true

      const baseline = policy.baselinePassRate ?? 0.75
      if (policy.status === 'canary' && policy.canaryStats.outcomes >= this.minCanarySamples) {
        const rate = policy.canaryStats.firstPassCount / policy.canaryStats.outcomes
        if (rate < baseline - this.rollbackDropThreshold) {
          policy.status = 'rolled_back'
          policy.statusReason =
            `auto-rollback: canary pass rate ${Math.round(rate * 100)}% < baseline ${Math.round(baseline * 100)}% - ${Math.round(this.rollbackDropThreshold * 100)}%`
          rolledBack.push(policy.id)
          if (policy.target === 'router') routerChanged = true
        } else if (rate >= baseline - 0.05) {
          policy.status = 'active'
          policy.activatedAt = now
          policy.statusReason = `auto-promoted from canary (${Math.round(rate * 100)}% across ${policy.canaryStats.outcomes} tasks)`
          if (policy.supersedesId) {
            const old = this.policies.get(policy.supersedesId)
            if (old && (old.status === 'active' || old.status === 'canary')) {
              old.status = 'retired'
              old.statusReason = `superseded by ${policy.id}`
              old.updatedAt = now
            }
          }
          promoted.push(policy.id)
          if (policy.target === 'router') routerChanged = true
        }
      } else if (policy.status === 'active' && policy.activeStats.outcomes >= this.minCanarySamples) {
        const rate = policy.activeStats.firstPassCount / policy.activeStats.outcomes
        if (rate < baseline - this.rollbackDropThreshold) {
          policy.status = 'rolled_back'
          policy.statusReason =
            `auto-rollback: active pass rate ${Math.round(rate * 100)}% dropped below baseline ${Math.round(baseline * 100)}%`
          rolledBack.push(policy.id)
          if (policy.target === 'router') routerChanged = true
        }
      }
    }

    if (Object.keys(nextModes).length > 0) {
      this.attributedTasks.set(outcome.taskId, {
        modes: nextModes,
        firstPassSuccess: nextFirstPass,
        hadReviewIssues: nextReviewIssues,
        hadRework: nextRework,
      })
      while (this.attributedTasks.size > MAX_ATTRIBUTED_TASKS) {
        const oldest = this.attributedTasks.keys().next().value
        if (oldest === undefined) break
        this.attributedTasks.delete(oldest)
      }
    }

    if (mutated) this.persistPolicies()
    if (routerChanged) this.onRouterPoliciesChanged?.()
    return { promoted, rolledBack }
  }

  /**
   * Decay & prune stale or consistently unhelpful active policies.
   */
  pruneStale(now = Date.now()): string[] {
    const retired: string[] = []
    let routerChanged = false
    for (const p of this.policies.values()) {
      if (p.status !== 'active') continue
      const lastUse = p.activeStats.lastHitAt ?? p.activatedAt ?? p.createdAt
      if (now - lastUse > STALE_UNUSED_MS) {
        p.status = 'retired'
        p.statusReason = 'auto-retired: unused for 30+ days'
        p.updatedAt = now
        retired.push(p.id)
        if (p.target === 'router') routerChanged = true
        continue
      }
      if (p.activeStats.outcomes >= 10) {
        const rate = p.activeStats.firstPassCount / p.activeStats.outcomes
        const baseline = p.baselinePassRate ?? 0.75
        if (rate < baseline - 0.08) {
          p.status = 'retired'
          p.statusReason = `auto-retired: negative lift (${Math.round(rate * 100)}% vs baseline ${Math.round(baseline * 100)}%)`
          p.updatedAt = now
          retired.push(p.id)
          if (p.target === 'router') routerChanged = true
        }
      }
    }
    if (retired.length > 0) this.persistPolicies()
    if (routerChanged) this.onRouterPoliciesChanged?.()
    return retired
  }

  retireById(policyId: string, reason: string, now = Date.now()): boolean {
    const p = this.policies.get(policyId)
    if (p === undefined || (p.status !== 'active' && p.status !== 'canary' && p.status !== 'proposed')) {
      return false
    }
    p.status = 'retired'
    p.statusReason = reason.slice(0, 200)
    p.updatedAt = now
    this.persistPolicies()
    if (p.target === 'router') this.onRouterPoliciesChanged?.()
    return true
  }

  applyPolicyAction(
    policyId: string,
    action: PolicyAction,
    now = Date.now(),
  ): { ok: boolean; policy?: RsiPolicy; reason?: string } {
    const p = this.policies.get(policyId)
    if (p === undefined) return { ok: false, reason: 'policy not found' }
    switch (action) {
      case 'canary':
        p.status = 'canary'
        p.activatedAt = p.activatedAt ?? now
        p.statusReason = 'human approved canary'
        break
      case 'activate':
        p.status = 'active'
        p.activatedAt = now
        p.statusReason = 'human activated'
        if (p.supersedesId) {
          const old = this.policies.get(p.supersedesId)
          if (old && (old.status === 'active' || old.status === 'canary')) {
            old.status = 'retired'
            old.statusReason = `superseded by ${p.id}`
            old.updatedAt = now
          }
        }
        break
      case 'reject':
        p.status = 'rejected'
        p.statusReason = 'human rejected'
        break
      case 'rollback':
        p.status = 'rolled_back'
        p.statusReason = 'human rolled back'
        break
      case 'retire':
        p.status = 'retired'
        p.statusReason = 'human retired'
        break
    }
    p.updatedAt = now
    this.persistPolicies()
    if (p.target === 'router') this.onRouterPoliciesChanged?.()
    return { ok: true, policy: p }
  }

  addTuningProposals(proposals: TuningProposal[]): number {
    let added = 0
    for (const p of proposals) {
      this.tuningProposals.set(p.id, p)
      added++
    }
    if (added > 0) {
      while (this.tuningProposals.size > MAX_STORED_PROPOSALS) {
        const oldest = this.tuningProposals.keys().next().value
        if (oldest === undefined) break
        this.tuningProposals.delete(oldest)
      }
      this.persistTuning()
    }
    return added
  }

  applyTuningAction(
    proposalId: string,
    action: TuningAction,
    now = Date.now(),
  ): { ok: boolean; proposal?: TuningProposal; reason?: string } {
    const p = this.tuningProposals.get(proposalId)
    if (p === undefined) return { ok: false, reason: 'tuning proposal not found' }

    if (action === 'apply') {
      if (p.kind === 'upgrade-model-tier' || p.kind === 'downgrade-model-tier') {
        this.tuningOverrides.modelTierByType[p.taskType] = p.suggestedValue
      } else if (p.kind === 'enable-auto-review') {
        this.tuningOverrides.autoReviewByType[p.taskType] = true
      } else if (p.kind === 'disable-auto-review') {
        this.tuningOverrides.autoReviewByType[p.taskType] = false
      }
      p.status = 'applied'
      p.updatedAt = now
    } else if (action === 'dismiss') {
      p.status = 'dismissed'
      p.updatedAt = now
    } else if (action === 'revert') {
      if (p.kind === 'upgrade-model-tier' || p.kind === 'downgrade-model-tier') {
        delete this.tuningOverrides.modelTierByType[p.taskType]
      } else if (p.kind === 'enable-auto-review' || p.kind === 'disable-auto-review') {
        delete this.tuningOverrides.autoReviewByType[p.taskType]
      }
      p.status = 'reverted'
      p.updatedAt = now
    }

    this.persistTuning()
    return { ok: true, proposal: p }
  }

  resolveModelTier(taskType: string, defaultTier: string | undefined): string | undefined {
    return this.tuningOverrides.modelTierByType[taskType] ?? defaultTier
  }

  isAutoReviewEnabled(taskType: string, defaultAutoForTypes: readonly string[] | undefined): boolean {
    const override = this.tuningOverrides.autoReviewByType[taskType]
    if (override !== undefined) return override
    return (defaultAutoForTypes ?? []).includes(taskType)
  }

  listPolicies(): RsiPolicy[] {
    return [...this.policies.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  listTuningProposals(): TuningProposal[] {
    return [...this.tuningProposals.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  getTuningOverrides(): TuningOverrides {
    return {
      modelTierByType: { ...this.tuningOverrides.modelTierByType },
      autoReviewByType: { ...this.tuningOverrides.autoReviewByType },
    }
  }

  pendingCounts(): { pendingPolicyProposals: number; pendingTuningProposals: number; activePolicies: number; canaryPolicies: number } {
    let pendingPolicyProposals = 0
    let activePolicies = 0
    let canaryPolicies = 0
    for (const p of this.policies.values()) {
      if (p.status === 'proposed') pendingPolicyProposals++
      else if (p.status === 'active') activePolicies++
      else if (p.status === 'canary') canaryPolicies++
    }
    let pendingTuningProposals = 0
    for (const t of this.tuningProposals.values()) {
      if (t.status === 'proposed') pendingTuningProposals++
    }
    return { pendingPolicyProposals, pendingTuningProposals, activePolicies, canaryPolicies }
  }
}
