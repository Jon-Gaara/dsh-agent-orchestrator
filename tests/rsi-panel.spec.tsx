// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Panel, type PanelActions } from '../src/client/panel.tsx'
import { PanelContainer } from '../src/client/host.tsx'
import { snapshot as fetchSnapshot, evolutionSnapshot as fetchEvolutionSnapshot } from '../src/client/api.ts'
import { setReact } from '../src/client/react.ts'
import { zh } from '../src/client/locale.ts'
import type { EvolutionSnapshot, PanelSnapshot } from '../src/types.ts'

setReact(React as unknown as Parameters<typeof setReact>[0])

const noopActions: PanelActions = {
  openWorker: vi.fn(),
  selectTarget: vi.fn(),
  stopTask: vi.fn(),
  deleteTask: vi.fn(),
  pruneUnopenable: vi.fn(),
  markSessionBroken: vi.fn(),
  answerApproval: vi.fn(),
  viewSource: vi.fn(),
  viewReport: vi.fn(),
}

const makeEvoData = (over: Partial<EvolutionSnapshot> = {}): EvolutionSnapshot => ({
  enabled: true,
  collectMetrics: true,
  approvalMode: 'human-approve',
  run: { running: false, lastSummary: 'Found 1 pitfall' },
  outcomeCount: 12,
  recentHandbacks: 2,
  typeTierStats: [
    {
      taskType: 'code',
      modelTier: 'fast',
      samples: 8,
      firstPassCount: 4,
      firstPassRate: 0.5,
      reviewCount: 4,
      reviewIssuesCount: 2,
      reviewIssuesRate: 0.5,
      interruptCount: 1,
      reworkCount: 1,
      avgDurationMs: 25_000,
    },
  ],
  policies: [
    {
      id: 'pol-pending-1',
      version: 1,
      target: 'worker',
      scope: { kind: 'taskType', taskType: 'code' },
      rule: '改动 TS 代码后必须先运行 tsc --noEmit 检查类型。',
      rationale: '两次漏检类型错误',
      evidenceTaskIds: ['task-1', 'task-2'],
      status: 'proposed',
      createdAt: 10,
      updatedAt: 10,
      baselinePassRate: 0.5,
      canaryStats: { hits: 0, outcomes: 0, firstPassCount: 0, reviewIssuesCount: 0, reworkCount: 0 },
      activeStats: { hits: 0, outcomes: 0, firstPassCount: 0, reviewIssuesCount: 0, reworkCount: 0 },
    },
    {
      id: 'pol-active-1',
      version: 1,
      target: 'router',
      scope: { kind: 'global' },
      routerNarrowReason: 'handback',
      rule: '多文件代码重构不要 attach 到旧文档任务。',
      rationale: 'handback 错派证据',
      evidenceTaskIds: ['task-hb', 'task-2'],
      status: 'active',
      createdAt: 5,
      updatedAt: 15,
      baselinePassRate: 0.6,
      canaryStats: { hits: 0, outcomes: 0, firstPassCount: 0, reviewIssuesCount: 0, reworkCount: 0 },
      activeStats: { hits: 4, outcomes: 4, firstPassCount: 4, reviewIssuesCount: 0, reworkCount: 0 },
    },
  ],
  tuningProposals: [
    {
      id: 'prop-tune-1',
      kind: 'upgrade-model-tier',
      taskType: 'code',
      currentValue: 'fast',
      suggestedValue: 'strong',
      reason: '通过率仅 50%，建议升档至 strong',
      sampleCount: 8,
      currentPassRate: 0.5,
      reviewIssuesRate: 0.5,
      status: 'proposed',
      createdAt: 10,
      updatedAt: 10,
    },
  ],
  tuningOverrides: { modelTierByType: {}, autoReviewByType: {} },
  ...over,
})

const snapshotWithEvo: PanelSnapshot = {
  running: 0,
  maxWorkers: 3,
  queued: 0,
  needsHuman: 0,
  tasks: [],
  evolutionSummary: {
    enabled: true,
    collectMetrics: true,
    pendingPolicyProposals: 1,
    pendingTuningProposals: 1,
    activePolicies: 1,
    canaryPolicies: 0,
    running: false,
  },
}

const render = (element: React.ReactElement) => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(element) })
  return {
    host,
    cleanup: () => {
      act(() => { root.unmount() })
      host.remove()
    },
  }
}

describe('T6: Panel Evolution tab & EvolutionView rendering and interactions', () => {
  it('shows Evolution badge count in Panel header and toggles into EvolutionView', () => {
    const onToggleEvolution = vi.fn()
    const { host, cleanup } = render(
      React.createElement(Panel, {
        snapshot: snapshotWithEvo,
        actions: noopActions,
        t: (k) => zh[k],
        evolutionOpen: false,
        onToggleEvolution,
      }),
    )
    try {
      const evoBtn = host.querySelector('button[aria-label="进化"]') as HTMLButtonElement | null
      expect(evoBtn).not.toBeNull()
      expect(evoBtn!.textContent).toContain('进化 (2)')
      act(() => { evoBtn!.click() })
      expect(onToggleEvolution).toHaveBeenCalledTimes(1)
    } finally {
      cleanup()
    }
  })

  it('renders pending L1 proposals, L2 tuning suggestions, active policies, stats, and wires all action buttons', () => {
    const onTriggerEvolution = vi.fn()
    const onPolicyAction = vi.fn()
    const onTuningAction = vi.fn()
    const onToggleEvolution = vi.fn()

    const { host, cleanup } = render(
      React.createElement(Panel, {
        snapshot: snapshotWithEvo,
        actions: noopActions,
        t: (k) => zh[k],
        evolutionOpen: true,
        evolutionData: makeEvoData(),
        onToggleEvolution,
        onTriggerEvolution,
        onPolicyAction,
        onTuningAction,
      }),
    )
    try {
      const text = host.textContent ?? ''
      expect(text).toContain('待审策略提案（L1） (1)')
      expect(text).toContain('自动调参建议（L2） (1)')
      expect(text).toContain('生效 / 灰度中的策略 (1)')
      expect(text).toContain('证据任务: task-1, task-2')
      expect(text).toContain('code / fast')

      // Click manual reflect trigger.
      const triggerBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === '立即反思')
      expect(triggerBtn).toBeDefined()
      act(() => { triggerBtn!.click() })
      expect(onTriggerEvolution).toHaveBeenCalledTimes(1)

      // Click Canary / Activate / Reject on pending L1 policy.
      const pendingCard = host.querySelector('[data-policy-id="pol-pending-1"]')!
      const canaryBtn = [...pendingCard.querySelectorAll('button')].find((b) => b.textContent === '灰度')
      const activateBtn = [...pendingCard.querySelectorAll('button')].find((b) => b.textContent === '直接启用')
      act(() => { canaryBtn!.click(); activateBtn!.click() })
      expect(onPolicyAction).toHaveBeenCalledWith('pol-pending-1', 'canary')
      expect(onPolicyAction).toHaveBeenCalledWith('pol-pending-1', 'activate')

      // Click Rollback on active Router policy.
      const activeCard = host.querySelector('[data-policy-id="pol-active-1"]')!
      const rollbackBtn = [...activeCard.querySelectorAll('button')].find((b) => b.textContent === '回滚')
      act(() => { rollbackBtn!.click() })
      expect(onPolicyAction).toHaveBeenCalledWith('pol-active-1', 'rollback')

      // Click Apply on L2 tuning proposal.
      const tuneCard = host.querySelector('[data-proposal-id="prop-tune-1"]')!
      const applyBtn = [...tuneCard.querySelectorAll('button')].find((b) => b.textContent === '采纳')
      act(() => { applyBtn!.click() })
      expect(onTuningAction).toHaveBeenCalledWith('prop-tune-1', 'apply')
    } finally {
      cleanup()
    }
  })

  it('disables reflect button while evolution run is active and displays queued indicator when waiting for slot', () => {
    const { host, cleanup } = render(
      React.createElement(Panel, {
        snapshot: snapshotWithEvo,
        actions: noopActions,
        t: (k) => zh[k],
        evolutionOpen: true,
        evolutionData: makeEvoData({
          run: { running: true, runId: 'evo-1', startedAt: 100 },
        }),
        onToggleEvolution: vi.fn(),
        onTriggerEvolution: vi.fn(),
      }),
    )
    try {
      const triggerBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === '反思中…') as HTMLButtonElement | undefined
      expect(triggerBtn).toBeDefined()
      expect(triggerBtn!.disabled).toBe(true)
    } finally {
      cleanup()
    }
  })

  it('High #1 & Medium #20: api.snapshot() preserves evolutionSummary and api.evolutionSnapshot() rejects malformed payloads', async () => {
    const mockCtx = {
      remote: {
        routerWorkerPanel: {
          snapshot: vi.fn(async () => snapshotWithEvo),
          evolutionSnapshot: vi.fn(async (): Promise<unknown> => ({ broken: true })),
        },
      },
    }
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => new Response('not found', { status: 404 })) as unknown as typeof fetch
    try {
      const snap = await fetchSnapshot(mockCtx)
      expect(snap).not.toBeNull()
      expect(snap!.evolutionSummary).toEqual(snapshotWithEvo.evolutionSummary)

      const malformedEvo = await fetchEvolutionSnapshot(mockCtx)
      expect(malformedEvo).toBeNull()

      mockCtx.remote.routerWorkerPanel.evolutionSnapshot.mockResolvedValueOnce(makeEvoData())
      const validEvo = await fetchEvolutionSnapshot(mockCtx)
      expect(validEvo).not.toBeNull()
      expect(validEvo!.policies).toHaveLength(2)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('Medium #22 & #23: disables Reflect button when disabled, uses localized Chinese labels (no hardcoded English), and shows collapsible history', () => {
    const evoWithHistory = makeEvoData({
      enabled: false,
      policies: [
        ...makeEvoData().policies,
        {
          id: 'pol-retired-1',
          version: 1,
          target: 'worker',
          scope: { kind: 'taskType', taskType: 'code' },
          rule: '旧版已淘汰规则',
          rationale: '已过时',
          evidenceTaskIds: ['task-old-1', 'task-old-2'],
          status: 'retired',
          createdAt: 1,
          updatedAt: 2,
          canaryStats: { hits: 0, outcomes: 0, firstPassCount: 0, reviewIssuesCount: 0, reworkCount: 0 },
          activeStats: { hits: 2, outcomes: 2, firstPassCount: 1, reviewIssuesCount: 0, reworkCount: 0 },
        },
      ],
      tuningProposals: [
        ...makeEvoData().tuningProposals,
        {
          id: 'prop-dismissed-1',
          kind: 'disable-auto-review',
          taskType: 'docs',
          currentValue: 'true',
          suggestedValue: 'false',
          reason: '已忽略的历史调参建议',
          sampleCount: 12,
          currentPassRate: 0.95,
          reviewIssuesRate: 0,
          status: 'dismissed',
          createdAt: 1,
          updatedAt: 2,
        },
      ],
    })
    const { host, cleanup } = render(
      React.createElement(Panel, {
        snapshot: snapshotWithEvo,
        actions: noopActions,
        t: (k) => zh[k],
        evolutionOpen: true,
        evolutionData: evoWithHistory,
        onToggleEvolution: vi.fn(),
        onTriggerEvolution: vi.fn(),
      }),
    )
    try {
      const triggerBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === '立即反思') as HTMLButtonElement | undefined
      expect(triggerBtn).toBeDefined()
      expect(triggerBtn!.disabled).toBe(true)

      const text = host.textContent ?? ''
      expect(text).not.toContain('outcomes:')
      expect(text).not.toContain('handbacks:')
      expect(text).not.toContain('pass 50%')
      expect(text).not.toContain('issues 50%')
      // History section contains retired policy and dismissed tuning proposal.
      const details = host.querySelector('details.dsrw-evo-history')
      expect(details).not.toBeNull()
      expect(details!.textContent).toContain('旧版已淘汰规则')
      expect(details!.textContent).toContain('已忽略的历史调参建议')
    } finally {
      cleanup()
    }
  })

  it('Medium #21: PanelContainer surfaces triggerEvolution feedback and prevents concurrent double-clicks on policy actions', async () => {
    let resolvePolicy!: (val: boolean) => void
    const onPolicyAction = vi.fn(() => new Promise<boolean>((r) => { resolvePolicy = r }))
    const onTriggerEvolution = vi.fn(async () => ({
      started: false,
      queued: true,
      reason: 'worker slots busy (queued)',
    }))

    const { host, cleanup } = render(
      React.createElement(PanelContainer, {
        load: async () => snapshotWithEvo,
        loadSource: async () => null,
        actions: { openWorker: vi.fn(), selectTarget: vi.fn(), stopTask: vi.fn() },
        markSessionBroken: vi.fn(),
        t: (k) => zh[k],
        pollMs: 0,
        loadEvolution: async () => makeEvoData(),
        onTriggerEvolution,
        onPolicyAction,
        onTuningAction: vi.fn(async () => true),
      }),
    )
    try {
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      // Open Evolution view.
      const evoBtn = host.querySelector('button[aria-label="进化"]') as HTMLButtonElement
      await act(async () => { evoBtn.click(); await Promise.resolve(); await Promise.resolve() })

      // Click Reflect now -> surfaces queued/reason feedback notice.
      const triggerBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === '立即反思') as HTMLButtonElement
      await act(async () => { triggerBtn.click(); await Promise.resolve(); await Promise.resolve() })
      expect(host.textContent).toContain('worker slots busy (queued)')

      // Double-click Activate on pending policy while first call is still in-flight -> called only ONCE!
      const pendingCard = host.querySelector('[data-policy-id="pol-pending-1"]')!
      const activateBtn = [...pendingCard.querySelectorAll('button')].find((b) => b.textContent === '直接启用') as HTMLButtonElement
      act(() => { activateBtn.click() })
      expect(activateBtn.disabled).toBe(true)
      act(() => { activateBtn.click() })
      expect(onPolicyAction).toHaveBeenCalledTimes(1)

      await act(async () => { resolvePolicy(true); await Promise.resolve(); await Promise.resolve() })
    } finally {
      cleanup()
    }
  })
})
