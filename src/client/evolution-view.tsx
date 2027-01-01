/**
 * Pure RSI Evolution view rendered inside the SuperAgent panel (v1.7).
 *
 * Uses `react().createElement` (no JSX runtime) matching `panel.tsx`.
 */
import type { ReactElement } from 'react'
import { react } from './react.ts'
import type { PanelKey } from './locale.ts'
import type {
  EvolutionSnapshot,
  PolicyAction,
  PolicyStatus,
  RsiPolicy,
  TuningAction,
  TuningProposal,
} from '../types.ts'

export interface EvolutionNotice {
  kind: 'info' | 'error'
  text: string
}

export interface EvolutionViewProps {
  data: EvolutionSnapshot | null
  t: (key: PanelKey) => string
  triggering?: boolean
  notice?: EvolutionNotice
  busyPolicyIds?: ReadonlySet<string>
  busyProposalIds?: ReadonlySet<string>
  onTrigger?: () => void
  onPolicyAction?: (policyId: string, action: PolicyAction) => void
  onTuningAction?: (proposalId: string, action: TuningAction) => void
}

interface PolicyActionSpec {
  labelKey: PanelKey
  action: PolicyAction
  extraClass?: string
}

const POLICY_ACTIONS_BY_STATUS: Record<PolicyStatus, readonly PolicyActionSpec[]> = {
  proposed: [
    { labelKey: 'evo.approveCanary', action: 'canary' },
    { labelKey: 'evo.activate', action: 'activate', extraClass: 'dsrw-action-on' },
    { labelKey: 'evo.reject', action: 'reject' },
  ],
  canary: [
    { labelKey: 'evo.activate', action: 'activate', extraClass: 'dsrw-action-on' },
    { labelKey: 'evo.rollback', action: 'rollback' },
  ],
  active: [
    { labelKey: 'evo.rollback', action: 'rollback' },
    { labelKey: 'evo.retire', action: 'retire' },
  ],
  rolled_back: [
    { labelKey: 'evo.activate', action: 'activate' },
  ],
  retired: [
    { labelKey: 'evo.activate', action: 'activate' },
  ],
  rejected: [
    { labelKey: 'evo.activate', action: 'activate' },
  ],
}

const formatPassRate = (p: RsiPolicy, t: (key: PanelKey) => string): string => {
  const stats = p.status === 'canary' ? p.canaryStats : p.activeStats
  if (stats.outcomes === 0) return `${t('evo.hitsLabel')} ${stats.hits}`
  const pct = Math.round((stats.firstPassCount / stats.outcomes) * 100)
  const base = p.baselinePassRate !== undefined
    ? ` / ${t('evo.baseLabel')} ${Math.round(p.baselinePassRate * 100)}%`
    : ''
  return `${pct}% (${stats.firstPassCount}/${stats.outcomes}${base})`
}

const scopeBadge = (p: RsiPolicy): string => {
  const parts: string[] = [p.target]
  if (p.scope.taskType) parts.push(p.scope.taskType)
  if (p.scope.workspaceKey) {
    const seg = p.scope.workspaceKey.split('/').filter(Boolean).pop() ?? p.scope.workspaceKey
    parts.push(seg)
  }
  if (p.routerNarrowReason) parts.push(p.routerNarrowReason)
  return parts.join(' · ')
}

export function EvolutionView(props: EvolutionViewProps): ReactElement {
  const R = react()
  const h = R.createElement
  const { data, t } = props

  if (data === null) {
    return h('div', { className: 'dsrw-evo' }, h('p', { className: 'dsrw-empty' }, t('evo.emptyPolicies'))) as ReactElement
  }

  const pendingPolicies = data.policies.filter((p) => p.status === 'proposed')
  const livePolicies = data.policies.filter(
    (p) => p.status === 'active' || p.status === 'canary' || p.status === 'rolled_back',
  )
  const historyPolicies = data.policies.filter(
    (p) => p.status === 'retired' || p.status === 'rejected',
  )
  const tuningList = data.tuningProposals.filter((p) => p.status === 'proposed' || p.status === 'applied')
  const historyTuning = data.tuningProposals.filter((p) => p.status === 'dismissed' || p.status === 'reverted')
  const historyTotal = historyPolicies.length + historyTuning.length

  const btn = (labelKey: PanelKey, onClick: () => void, disabled: boolean, extra?: string) =>
    h(
      'button',
      {
        key: labelKey,
        type: 'button',
        className: extra ? `dsrw-action ${extra}` : 'dsrw-action',
        disabled,
        onClick,
      },
      t(labelKey),
    )

  const renderPolicyCard = (p: RsiPolicy) => {
    const busy = props.busyPolicyIds?.has(p.id) === true
    const specs = POLICY_ACTIONS_BY_STATUS[p.status] ?? []
    return h(
      'li',
      { key: p.id, className: 'dsrw-evo-card', 'data-policy-id': p.id },
      h(
        'div',
        { key: 'meta', className: 'dsrw-evo-card-head' },
        h('span', { key: 'scope', className: 'dsrw-evo-tag' }, scopeBadge(p)),
        h('span', { key: 'status', className: `dsrw-evo-status dsrw-evo-status-${p.status}` }, p.status),
        h('span', { key: 'stat', className: 'dsrw-evo-stat' }, formatPassRate(p, t)),
      ),
      h('p', { key: 'rule', className: 'dsrw-evo-rule' }, p.rule),
      h('p', { key: 'why', className: 'dsrw-evo-why' }, p.rationale),
      p.evidenceTaskIds.length > 0
        ? h(
            'p',
            { key: 'ev', className: 'dsrw-evo-ev' },
            `${t('evo.evidence')}: ${p.evidenceTaskIds.join(', ')}`,
          )
        : null,
      p.statusReason
        ? h('p', { key: 'sr', className: 'dsrw-evo-ev' }, p.statusReason)
        : null,
      h(
        'div',
        { key: 'act', className: 'dsrw-evo-actions' },
        ...specs.map((spec) =>
          btn(
            spec.labelKey,
            () => {
              if (!busy) props.onPolicyAction?.(p.id, spec.action)
            },
            busy,
            spec.extraClass,
          ),
        ),
      ),
    )
  }

  const renderTuningCard = (tp: TuningProposal) => {
    const busy = props.busyProposalIds?.has(tp.id) === true
    const actions = tp.status === 'proposed'
      ? [
          btn('evo.apply', () => { if (!busy) props.onTuningAction?.(tp.id, 'apply') }, busy, 'dsrw-action-on'),
          btn('evo.dismiss', () => { if (!busy) props.onTuningAction?.(tp.id, 'dismiss') }, busy),
        ]
      : tp.status === 'applied'
        ? [
            btn('evo.revert', () => { if (!busy) props.onTuningAction?.(tp.id, 'revert') }, busy),
          ]
        : [
            btn('evo.apply', () => { if (!busy) props.onTuningAction?.(tp.id, 'apply') }, busy),
          ]
    return h(
      'li',
      { key: tp.id, className: 'dsrw-evo-card', 'data-proposal-id': tp.id },
      h(
        'div',
        { key: 'head', className: 'dsrw-evo-card-head' },
        h('span', { key: 'k', className: 'dsrw-evo-tag' }, `${tp.taskType} · ${tp.kind}`),
        h('span', { key: 'st', className: `dsrw-evo-status dsrw-evo-status-${tp.status}` }, tp.status),
        h('span', { key: 'val', className: 'dsrw-evo-stat' }, `${tp.currentValue} → ${tp.suggestedValue}`),
      ),
      h('p', { key: 'reason', className: 'dsrw-evo-rule' }, tp.reason),
      h('div', { key: 'act', className: 'dsrw-evo-actions' }, ...actions),
    )
  }

  const triggerLabel = data.run.running || props.triggering === true
    ? t('evo.running')
    : data.run.queued === true
      ? t('evo.queued')
      : t('evo.triggerNow')

  return h(
    'div',
    { className: 'dsrw-evo' },
    h(
      'div',
      { key: 'bar', className: 'dsrw-evo-bar' },
      h(
        'span',
        { key: 'info', className: 'dsrw-evo-stat' },
        `${t('evo.outcomesLabel')}: ${data.outcomeCount} · ${t('evo.handbacksLabel')}: ${data.recentHandbacks}` +
          (data.run.lastSummary ? ` · ${data.run.lastSummary}` : ''),
      ),
      h(
        'button',
        {
          key: 'trigger',
          type: 'button',
          className: 'dsrw-action',
          disabled: props.triggering === true || data.run.running || !data.enabled,
          onClick: () => { props.onTrigger?.() },
        },
        triggerLabel,
      ),
    ),
    !data.enabled
      ? h('p', { key: 'disabled', className: 'dsrw-evo-hint' }, t('evo.disabledHint'))
      : null,
    props.notice !== undefined
      ? h(
          'p',
          {
            key: 'notice',
            className: props.notice.kind === 'error' ? 'dsrw-evo-err' : 'dsrw-evo-notice',
          },
          props.notice.text,
        )
      : null,
    data.run.lastError
      ? h('p', { key: 'err', className: 'dsrw-evo-err' }, data.run.lastError)
      : null,
    h(
      'div',
      { key: 'sec-pending', className: 'dsrw-evo-section' },
      h('h3', { key: 'h', className: 'dsrw-evo-heading' }, `${t('evo.pendingProposals')} (${pendingPolicies.length})`),
      pendingPolicies.length === 0
        ? h('p', { key: 'e', className: 'dsrw-evo-empty' }, t('evo.emptyPolicies'))
        : h('ul', { key: 'l', className: 'dsrw-evo-list' }, ...pendingPolicies.map(renderPolicyCard)),
    ),
    h(
      'div',
      { key: 'sec-tuning', className: 'dsrw-evo-section' },
      h('h3', { key: 'h', className: 'dsrw-evo-heading' }, `${t('evo.tuningProposals')} (${tuningList.length})`),
      tuningList.length === 0
        ? h('p', { key: 'e', className: 'dsrw-evo-empty' }, t('evo.emptyTuning'))
        : h('ul', { key: 'l', className: 'dsrw-evo-list' }, ...tuningList.map(renderTuningCard)),
    ),
    h(
      'div',
      { key: 'sec-live', className: 'dsrw-evo-section' },
      h('h3', { key: 'h', className: 'dsrw-evo-heading' }, `${t('evo.activePolicies')} (${livePolicies.length})`),
      livePolicies.length === 0
        ? h('p', { key: 'e', className: 'dsrw-evo-empty' }, t('evo.emptyPolicies'))
        : h('ul', { key: 'l', className: 'dsrw-evo-list' }, ...livePolicies.map(renderPolicyCard)),
    ),
    data.typeTierStats.length > 0
      ? h(
          'div',
          { key: 'sec-stats', className: 'dsrw-evo-section' },
          h('h3', { key: 'h', className: 'dsrw-evo-heading' }, t('evo.typeStats')),
          h(
            'ul',
            { key: 'l', className: 'dsrw-evo-list' },
            ...data.typeTierStats.map((s) =>
              h(
                'li',
                { key: `${s.taskType}:${s.modelTier}`, className: 'dsrw-evo-stat-row' },
                h('span', { key: 'k', className: 'dsrw-evo-tag' }, `${s.taskType} / ${s.modelTier}`),
                h(
                  'span',
                  { key: 'v', className: 'dsrw-evo-stat' },
                  `${t('evo.samplesLabel')} ${s.samples} · ${t('evo.passLabel')} ${Math.round(s.firstPassRate * 100)}% · ${t('evo.issuesLabel')} ${Math.round(s.reviewIssuesRate * 100)}%`,
                ),
              ),
            ),
          ),
        )
      : null,
    historyTotal > 0
      ? h(
          'details',
          { key: 'sec-history', className: 'dsrw-evo-history' },
          h('summary', { key: 'sum', className: 'dsrw-evo-heading' }, `${t('evo.history')} (${historyTotal})`),
          h(
            'ul',
            { key: 'l', className: 'dsrw-evo-list' },
            ...historyPolicies.map(renderPolicyCard),
            ...historyTuning.map(renderTuningCard),
          ),
        )
      : null,
  ) as ReactElement
}
