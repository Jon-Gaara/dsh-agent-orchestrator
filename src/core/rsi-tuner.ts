/**
 * Pure L2 statistical tuner for SuperAgent RSI (v1.7).
 *
 * Zero LLM tokens: inspects rolling `(taskType, modelTier)` outcome statistics
 * against configured `modelTiers` and `review.autoForTypes` (plus applied
 * runtime overrides) and generates explainable tuning proposals.
 */
import type { PluginConfig } from '../config.ts'
import { makeProposalId } from '../ids.ts'
import type { TuningOverrides, TuningProposal, TypeTierStats } from '../types.ts'

const LIGHT_TIER_HINTS = ['fast', 'light', 'cheap', 'mini', 'flash', 'small']
const STRONG_TIER_HINTS = ['strong', 'pro', 'reason', 'deep', 'heavy', 'large', 'best']

const tierRank = (name: string): number => {
  const lower = name.toLowerCase()
  if (LIGHT_TIER_HINTS.some((h) => lower.includes(h))) return 1
  if (STRONG_TIER_HINTS.some((h) => lower.includes(h))) return 3
  return 2
}

const pickUpgradeTier = (
  currentTier: string,
  currentPassRate: number,
  configuredTiers: string[],
  statsByTier: Map<string, TypeTierStats>,
): string | undefined => {
  const others = configuredTiers.filter((t) => t !== currentTier)
  if (others.length === 0) return undefined
  const currentRank = tierRank(currentTier)
  const ranked = others
    .map((tier) => ({
      tier,
      rank: tierRank(tier),
      stats: statsByTier.get(tier),
    }))
    // Strictly require higher rank, and when the candidate already has enough
    // observed samples (>= 3), require a strictly better first-pass rate.
    .filter((entry) => {
      if (entry.rank <= currentRank) return false
      if (entry.stats !== undefined && entry.stats.samples >= 3) {
        return entry.stats.firstPassRate > currentPassRate
      }
      return true
    })
    .sort((a, b) => {
      const rateA = a.stats && a.stats.samples >= 3 ? a.stats.firstPassRate : 0
      const rateB = b.stats && b.stats.samples >= 3 ? b.stats.firstPassRate : 0
      if (rateB !== rateA) return rateB - rateA
      return b.rank - a.rank
    })
  return ranked[0]?.tier
}

const pickDowngradeTier = (currentTier: string, configuredTiers: string[]): string | undefined => {
  const currentRank = tierRank(currentTier)
  const lighter = configuredTiers
    .filter((t) => t !== currentTier && tierRank(t) < currentRank)
    .sort((a, b) => tierRank(a) - tierRank(b))
  return lighter[0]
}

export interface TunerInput {
  stats: TypeTierStats[]
  cfg: PluginConfig
  overrides: TuningOverrides
  existingProposals: readonly TuningProposal[]
  now?: number
  minUpgradeSamples?: number
  minDowngradeSamples?: number
}

/**
 * Generate new non-duplicate L2 tuning proposals from observed outcome stats.
 */
export function evaluateTuningProposals(input: TunerInput): TuningProposal[] {
  const now = input.now ?? Date.now()
  const minUpgrade = input.minUpgradeSamples ?? 6
  const minDowngrade = input.minDowngradeSamples ?? 12
  const configuredTiers = Object.keys(input.cfg.modelTiers ?? {})
  const defaultAutoReview = new Set(input.cfg.review?.autoForTypes ?? [])

  const isAutoReviewEffective = (taskType: string): boolean => {
    const override = input.overrides.autoReviewByType[taskType]
    if (override !== undefined) return override
    return defaultAutoReview.has(taskType)
  }

  const effectiveTierFor = (taskType: string): string =>
    input.overrides.modelTierByType[taskType] ?? input.cfg.roleMap[taskType]?.modelTier ?? 'default'

  const alreadyKnown = (
    kind: TuningProposal['kind'],
    taskType: string,
    suggestedValue: string,
    currentSamples: number,
  ): boolean =>
    input.existingProposals.some((p) => {
      if (p.kind !== kind || p.taskType !== taskType || p.suggestedValue !== suggestedValue) return false
      if (p.status === 'proposed' || p.status === 'applied' || p.status === 'dismissed') return true
      // Suppress immediate regeneration after a manual revert until meaningfully more samples accrue.
      if (p.status === 'reverted') return currentSamples < p.sampleCount + minUpgrade
      return false
    })

  // Group stats by taskType to compare across tiers.
  const byType = new Map<string, Map<string, TypeTierStats>>()
  for (const s of input.stats) {
    let map = byType.get(s.taskType)
    if (map === undefined) {
      map = new Map()
      byType.set(s.taskType, map)
    }
    map.set(s.modelTier, s)
  }

  const created: TuningProposal[] = []

  for (const [taskType, tierMap] of byType) {
    const currentTier = effectiveTierFor(taskType)
    const stat = tierMap.get(currentTier)
    if (stat === undefined) continue

    const lowQuality =
      stat.samples >= minUpgrade
      && (stat.firstPassRate < 0.6 || (stat.reviewCount >= 3 && stat.reviewIssuesRate >= 0.35))

    const highQuality =
      stat.samples >= minDowngrade
      && stat.firstPassRate >= 0.92
      && stat.reviewIssuesRate <= 0.05
      && stat.interruptCount === 0
      && stat.reworkCount === 0

    if (lowQuality) {
      const upgradeTo = pickUpgradeTier(currentTier, stat.firstPassRate, configuredTiers, tierMap)
      if (upgradeTo !== undefined && !alreadyKnown('upgrade-model-tier', taskType, upgradeTo, stat.samples)) {
        created.push({
          id: makeProposalId(),
          kind: 'upgrade-model-tier',
          taskType,
          currentValue: currentTier,
          suggestedValue: upgradeTo,
          reason:
            `类型 "${taskType}" 在档位 "${currentTier}" 下近 ${stat.samples} 次一次通过率仅 ` +
            `${Math.round(stat.firstPassRate * 100)}%（终审打回率 ${Math.round(stat.reviewIssuesRate * 100)}%），` +
            `建议升级到 "${upgradeTo}" 档位。`,
          sampleCount: stat.samples,
          currentPassRate: stat.firstPassRate,
          reviewIssuesRate: stat.reviewIssuesRate,
          status: 'proposed',
          createdAt: now,
          updatedAt: now,
        })
      }

      if (!isAutoReviewEffective(taskType) && !alreadyKnown('enable-auto-review', taskType, 'true', stat.samples)) {
        created.push({
          id: makeProposalId(),
          kind: 'enable-auto-review',
          taskType,
          currentValue: 'false',
          suggestedValue: 'true',
          reason:
            `类型 "${taskType}" 近 ${stat.samples} 次一次通过率为 ${Math.round(stat.firstPassRate * 100)}%，` +
            `建议开启独立终审提前拦截缺陷。`,
          sampleCount: stat.samples,
          currentPassRate: stat.firstPassRate,
          reviewIssuesRate: stat.reviewIssuesRate,
          status: 'proposed',
          createdAt: now,
          updatedAt: now,
        })
      }
    } else if (highQuality) {
      if (isAutoReviewEffective(taskType) && !alreadyKnown('disable-auto-review', taskType, 'false', stat.samples)) {
        created.push({
          id: makeProposalId(),
          kind: 'disable-auto-review',
          taskType,
          currentValue: 'true',
          suggestedValue: 'false',
          reason:
            `类型 "${taskType}" 连续 ${stat.samples} 次样本一次通过率达 ${Math.round(stat.firstPassRate * 100)}% ` +
            `且终审打回率 <= 5%，可关闭自动终审以节省耗时与成本。`,
          sampleCount: stat.samples,
          currentPassRate: stat.firstPassRate,
          reviewIssuesRate: stat.reviewIssuesRate,
          status: 'proposed',
          createdAt: now,
          updatedAt: now,
        })
      }

      const downgradeTo = pickDowngradeTier(currentTier, configuredTiers)
      if (downgradeTo !== undefined && !alreadyKnown('downgrade-model-tier', taskType, downgradeTo, stat.samples)) {
        created.push({
          id: makeProposalId(),
          kind: 'downgrade-model-tier',
          taskType,
          currentValue: currentTier,
          suggestedValue: downgradeTo,
          reason:
            `类型 "${taskType}" 在档位 "${currentTier}" 下 ${stat.samples} 次一次通过率达 ` +
            `${Math.round(stat.firstPassRate * 100)}%，可尝试降档至 "${downgradeTo}" 提速降本。`,
          sampleCount: stat.samples,
          currentPassRate: stat.firstPassRate,
          reviewIssuesRate: stat.reviewIssuesRate,
          status: 'proposed',
          createdAt: now,
          updatedAt: now,
        })
      }
    }
  }

  return created
}
