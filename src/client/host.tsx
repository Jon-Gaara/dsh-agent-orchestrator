/**
 * The reactive panel CONTAINER.
 *
 * `Panel` (panel.tsx) is deliberately PURE — a function of its props — so it
 * is testable without a running DSH. This module is the STATE HOLDER around
 * it: it owns the snapshot in React state, pulls it from the Host, and
 * re-renders when it arrives.
 *
 * The review's CRITICAL finding was that the earlier version kept the
 * snapshot in a plain closure variable: the first render showed the empty
 * fallback and NOTHING re-rendered when the promise resolved, so the panel
 * showed "no tasks" forever. The snapshot now lives in `useState`, and the
 * async pull calls the state setter — so a resolved snapshot always lands on
 * screen.
 */
import { react } from './react.ts'
import { notificationStatus, setNotificationsEnabled } from './notify.ts'
import { Panel, type PanelActions, type PanelTaskLike , type TaskFilter } from './panel.tsx'
import type { PanelKey } from './locale.ts'
import type { EvolutionNotice } from './evolution-view.tsx'
import type {
  ApprovalPreviewDetail,
  EvolutionSnapshot,
  EvolutionTriggerResult,
  PanelSnapshot,
  PolicyAction,
  TuningAction,
} from '../types.ts'
import type { ReactElement } from 'react'
import { getTaskFeedState, refreshTaskFeed, setTaskFeedLoader, subscribeTaskFeed } from './task-feed.ts'
import type { TaskFeedState } from './task-feed.ts'

/** The honest empty snapshot — what the panel shows before the Host answers. */
export const EMPTY_SNAPSHOT: PanelSnapshot = {
  running: 0,
  maxWorkers: 0,
  queued: 0,
  needsHuman: 0,
  tasks: [],
}

/** The three actions the Host exposes directly. */
export type HostActions = Pick<PanelActions, 'openWorker' | 'selectTarget' | 'stopTask'>

/** The original requests fetched so far, keyed by task id. */
export type SourceMap = Record<string, string>

export interface PanelContainerProps {
  /** Pull the current snapshot from the Host; `null` when unreachable. */
  load: () => Promise<PanelSnapshot | null>
  /** Read the original request behind a task; `null` when unreachable. */
  loadSource: (taskId: string) => Promise<string | null>
  /**
   * Read the FULL (untruncated) report summary of a task; `null` when
   * unreachable. The truncated-summary affordance calls this (IMPORTANT #11).
   */
  loadReport?: (taskId: string) => Promise<string | null>
  /** Read the full redacted parameter preview for one open approval. */
  loadApprovalPreview?: (taskId: string, approvalId: string) => Promise<ApprovalPreviewDetail | null>
  /** The Host-backed actions. */
  actions: HostActions
  /** The translate function. */
  t?: (key: PanelKey) => string
  /** Refresh cadence in ms; 0 disables polling (tests use 0). */
  pollMs?: number
  /**
   * Navigate the Client to a Worker session's transcript.
   *
   * Optional so the pure panel tests need no navigation service; when absent
   * the row action falls back to the Host call (a no-op today) instead of
   * silently doing nothing in production.
   */
  openWorkerSession?: (sessionId: string) => void
  /** Remove one finished task (history cleanup); returns whether it happened. */
  deleteTask?: (taskId: string) => Promise<boolean> | boolean
  /** Remove every finished task whose Worker session cannot be opened. */
  pruneUnopenable?: () => Promise<number | null> | number | null
  /** Mark a Worker session that renders blank, so the row stops offering it. */
  /**
   * REQUIRED, not optional: the action is offered by `Panel`, so the container
   * must be given a way to perform it. Making it optional is what let
   * `client.ts` forget to pass it — `props.markSessionBroken?.()` then silently
   * did nothing and the button looked dead.
   */
  markSessionBroken: (taskId: string, broken?: boolean) => void | Promise<void>
  /** Decide a pending approval for a task. */
  answerApproval?: (taskId: string, decision: 'allow' | 'deny', approvalId?: string) => void | Promise<void>
  /** Trigger an independent read-only final review for a ready task. */
  startReview?: (taskId: string) => boolean | void | Promise<boolean | void>
  /** Toggle Focus / Quiet mode on Host. */
  onToggleQuiet?: (enabled: boolean) => unknown
  /** Push buffered P1 digests to active Routers immediately. */
  onFlushDigest?: () => unknown
  /** Load full RSI evolution snapshot when the user opens the Evolution tab. */
  loadEvolution?: () => Promise<EvolutionSnapshot | null>
  /** Trigger an async RSI reflection & L2 tuning pass. */
  onTriggerEvolution?: () => Promise<EvolutionTriggerResult | null | unknown>
  /** Apply human decision on an L1 policy. */
  onPolicyAction?: (policyId: string, action: PolicyAction) => Promise<boolean | unknown>
  /** Apply human decision on an L2 tuning proposal. */
  onTuningAction?: (proposalId: string, action: TuningAction) => Promise<boolean | unknown>
}

/**
 * The panel container: holds the snapshot in React state and renders `Panel`.
 * @param props - the loaders, the actions and the translate function.
 * @returns the React element tree.
 */
export function PanelContainer(props: PanelContainerProps): ReactElement {
  const R = react()
  const h = R.createElement
  const [snapshot, setSnapshot] = R.useState<PanelSnapshot>(EMPTY_SNAPSHOT)
  const [sources, setSources] = R.useState<SourceMap>({})
  // Which drawers are OPEN, kept apart from the fetched text: closing one must
  // not discard what was fetched, and reopening must not pay for it twice.
  const [openSources, setOpenSources] = R.useState<string[]>([])
  const [openReports, setOpenReports] = R.useState<string[]>([])
  const [reports, setReports] = R.useState<SourceMap>({})
  const [openApprovalPreviews, setOpenApprovalPreviews] = R.useState<string[]>([])
  const [approvalPreviews, setApprovalPreviews] = R.useState<Record<string, ApprovalPreviewDetail>>({})
  // Whether the last pull FAILED. A panel that cannot reach the Host must say
  // so; showing "no tasks yet" for a broken transport hides the real problem.
  const [offline, setOffline] = R.useState(false)
  // The follow-up target the user picked. Mirrored locally so the panel can
  // show WHICH task the next message will reach — the Host only stores it.
  const [selectedTaskId, setSelectedTaskId] = R.useState<string | undefined>(undefined)

  // A decision is remembered locally until the Host drops the banner: the panel
  // polls, so without this the buttons stay live for a snapshot after the click.
  const [deciding, setDeciding] = R.useState<string[]>([])

  // Which tab is showing. View state: it describes what this person wants to see,
  // so it must never enter the snapshot (two panels would overwrite each other)
  // and it resets on reload.
  const [filter, setFilter] = R.useState<TaskFilter>('all')
  const [flushingDigest, setFlushingDigest] = R.useState(false)
  const [evolutionOpen, setEvolutionOpen] = R.useState(false)
  const [evolutionData, setEvolutionData] = R.useState<EvolutionSnapshot | null>(null)
  const [triggeringEvolution, setTriggeringEvolution] = R.useState(false)
  const [evolutionNotice, setEvolutionNotice] = R.useState<EvolutionNotice | undefined>(undefined)
  const [busyPolicyIds, setBusyPolicyIds] = R.useState<string[]>([])
  const [busyProposalIds, setBusyProposalIds] = R.useState<string[]>([])
  const inFlightPoliciesRef = R.useRef<Set<string>>(new Set())
  const inFlightProposalsRef = R.useRef<Set<string>>(new Set())
  // The id just copied, held long enough for the button to say so. A timer rather
  // than a poll: nothing on the Host side changes when the clipboard does.
  const [copiedId, setCopiedId] = R.useState<string | undefined>(undefined)

  // The HOST is authoritative: sending a message consumes the selection.
  // The local state stays for the optimistic highlight between the click and
  // the next poll, but every snapshot value wins.
  //
  // This used to be `useEffect(..., [snapshot.selectedTaskId])`, which misses the
  // exact case that matters: the Host consumes the selection between the click
  // and the next poll, so the value is `undefined` before AND after — the
  // dependency never changes, the effect never runs, and the optimistic
  // highlight stays stuck forever. Assigning on every snapshot is unconditional
  // and therefore correct.
  // Keyed on the WHOLE snapshot, not on `snapshot.selectedTaskId`.
  //
  // The value-keyed version missed the exact case that matters: the Host
  // consumes the selection between the click and the next poll, so the value is
  // `undefined` before AND after — the dependency never changes, the effect
  // never runs, and the optimistic highlight stays stuck forever. Every poll
  // produces a new snapshot object, so this runs on every answer without
  // looping (assigning state during render would, which is why this is an
  // effect and not an assignment).
  R.useEffect(() => { setSelectedTaskId(snapshot.selectedTaskId) }, [snapshot])

  R.useEffect(() => {
    // ONE POLLER FOR THE WHOLE CLIENT.
    //
    // This container used to run its own `setInterval` on top of `task-feed`, so
    // the sidebar badges and the panel asked the same endpoint on two independent
    // cadences: two timers, two requests, two latencies for one snapshot. The feed
    // already owns the request, the in-flight guard and the "newest answer wins"
    // rule; the panel is just another subscriber.
    const applySnapshot = (next: PanelSnapshot): void => {
      setSnapshot(next)
      const activeApprovalKeys = new Set<string>()
      for (const t of next.tasks) {
        for (const apr of t.pendingApprovals ?? []) {
          if (apr.id.length > 0) activeApprovalKeys.add(`${t.id}:${apr.id}`)
        }
      }
      setOpenApprovalPreviews((prev) => {
        if (prev.length === 0) return prev
        const kept = prev.filter((k) => activeApprovalKeys.has(k))
        return kept.length === prev.length ? prev : kept
      })
      setApprovalPreviews((prev) => {
        const keys = Object.keys(prev)
        if (keys.length === 0) return prev
        let changed = false
        const nextMap: Record<string, ApprovalPreviewDetail> = {}
        for (const k of keys) {
          if (activeApprovalKeys.has(k)) {
            nextMap[k] = prev[k]!
          } else {
            changed = true
          }
        }
        return changed ? nextMap : prev
      })
      // Forget decided ids whose banner the Host has dropped: keeping them would
      // leak the set for the life of the page, and a Task can be approved twice in
      // one session when its Worker asks again.
      setDeciding((prev) => {
        if (prev.length === 0) return prev
        const pending = new Set<string>()
        for (const t of next.tasks) {
          if (t.pendingApprovalTool !== undefined) pending.add(t.id)
          for (const apr of t.pendingApprovals ?? []) {
            pending.add(`${t.id}:${apr.id}`)
          }
        }
        const kept = prev.filter((id) => pending.has(id))
        return kept.length === prev.length ? prev : kept
      })
    }
    const apply = (state: TaskFeedState): void => {
      setOffline(state.offline)
      // Initial loading is NOT offline: `settled` distinguishes "no answer yet"
      // from "the Host failed", so the first paint no longer flashes offline.
      if (state.offline) {
        // Keep the offline state visible: the panel renders it only when the
        // list is empty, so a stale snapshot would hide the problem.
        setSnapshot(EMPTY_SNAPSHOT)
        return
      }
      if (state.snapshot !== null) applySnapshot(state.snapshot)
    }
    // The container's loader becomes the feed's source, so the prop still works
    // (a test injects a snapshot here) without starting a second poller.
    setTaskFeedLoader(props.load, props.pollMs)
    // Paint the last known answer immediately, then follow the feed.
    apply(getTaskFeedState())
    return subscribeTaskFeed(() => { apply(getTaskFeedState()) })
  }, [])

  /** Refresh the shared feed as soon as a mutating action settles. */
  const refreshAfter = (result: unknown): void => {
    if (result === undefined) {
      refreshTaskFeed()
      return
    }
    // Swallow the rejection here (the action itself owns reporting) while still
    // refreshing either way.
    void Promise.resolve(result).then(
      () => { refreshTaskFeed() },
      () => { refreshTaskFeed() },
    )
  }

  const actions: PanelActions = {
    ...props.actions,
    // Opening a Worker transcript is Client navigation: use the Session id the
    // row carries, and only fall back to the Host when no navigator exists.
    openWorker: (taskId: string, workerSessionId?: string) => {
      if (workerSessionId !== undefined && props.openWorkerSession !== undefined) {
        props.openWorkerSession(workerSessionId)
        return
      }
      props.actions.openWorker(taskId, workerSessionId)
    },
    // The click must visibly take effect: the Host only stores the target, so
    // the panel mirrors it to highlight the card and relabel the button.
    selectTarget: (taskId: string | undefined) => {
      // The Host owns the arm/clear decision (it knows which Router holds the
      // Task). The local mirror only needs to show the result of a click: clear it
      // when the clicked row was already the armed one.
      setSelectedTaskId((prev) => (prev === taskId ? undefined : taskId))
      refreshAfter(props.actions.selectTarget(taskId))
    },
    stopTask: (taskId: string) => {
      refreshAfter(props.actions.stopTask(taskId))
    },
    deleteTask: (taskId: string) => {
      // Clear the local target marker if it pointed at the removed row, then
      // ask the Host; a refusal (still in flight) changes nothing locally.
      if (selectedTaskId === taskId) setSelectedTaskId(undefined)
      if (props.deleteTask !== undefined) refreshAfter(props.deleteTask(taskId))
    },
    pruneUnopenable: () => {
      if (props.pruneUnopenable !== undefined) refreshAfter(props.pruneUnopenable())
    },
    markSessionBroken: (taskId: string, broken?: boolean) => {
      // The person reports it; the Host records it and the next snapshot
      // stops offering the button.
      refreshAfter(props.markSessionBroken(taskId, broken))
    },
    answerApproval: (taskId: string, decision: 'allow' | 'deny', approvalId?: string) => {
      if (props.answerApproval !== undefined) refreshAfter(props.answerApproval(taskId, decision, approvalId))
    },
    ...(props.startReview !== undefined
      ? {
          startReview: (taskId: string) => {
            refreshAfter(props.startReview?.(taskId))
          },
        }
      : {}),
    viewApprovalPreview: (taskId: string, approvalId: string) => {
      if (props.loadApprovalPreview === undefined || approvalId.length === 0) return
      const key = `${taskId}:${approvalId}`
      if (openApprovalPreviews.includes(key)) {
        setOpenApprovalPreviews((prev) => prev.filter((item) => item !== key))
        return
      }
      setOpenApprovalPreviews((prev) => [...prev, key])
      if (approvalPreviews[key] === undefined) {
        void props.loadApprovalPreview(taskId, approvalId).then((detail) => {
          if (detail !== null) {
            setApprovalPreviews((previous) => ({ ...previous, [key]: detail }))
          }
        }).catch(() => {})
      }
    },
    // The original request is READ-ONLY: it is fetched, never aliased to a
    // mutating action (the review's IMPORTANT #2).
    // Toggle. The old version could only OPEN: nothing removed the entry, so a
    // fetched source stayed on screen for the rest of the session.
    viewSource: (taskId: string) => {
      if (openSources.includes(taskId)) {
        setOpenSources((prev) => prev.filter((id) => id !== taskId))
        return
      }
      setOpenSources((prev) => [...prev, taskId])
      if (sources[taskId] === undefined) {
        void props.loadSource(taskId).then((text) => {
          if (text !== null) {
            setSources((previous: SourceMap) => ({ ...previous, [taskId]: text }))
          }
        }).catch(() => {})
      }
    },
    // IMPORTANT #11: the truncated summary's "more" button shows the FULL
    // REPORT SUMMARY (loadReport), never the original request.
    viewReport: (taskId: string) => {
      if (props.loadReport === undefined) return
      if (openReports.includes(taskId)) {
        setOpenReports((prev) => prev.filter((id) => id !== taskId))
        return
      }
      setOpenReports((prev) => [...prev, taskId])
      if (reports[taskId] === undefined) {
        void props.loadReport(taskId).then((text) => {
          if (text !== null) {
            setReports((previous: SourceMap) => ({ ...previous, [taskId]: text }))
          }
        }).catch(() => {})
      }
    },
  }

  // Notifications are opt-in and remembered across reloads; the container owns
  // the state because Panel is a pure component.
  const [notify, setNotify] = R.useState(notificationStatus())
  const toggleNotify = (on: boolean): void => {
    void setNotificationsEnabled(on).then(setNotify).catch(() => {})
  }

  const refreshEvolution = (): void => {
    if (props.loadEvolution === undefined) return
    void props.loadEvolution().then((data) => {
      if (data !== null) setEvolutionData(data)
    }).catch(() => {})
  }

  return h(Panel, {
    snapshot,
    actions,
    sources,
    reports,
    approvalPreviews,
    offline,
    selectedTaskId,
    notify,
    onToggleNotify: toggleNotify,
    ...(props.loadEvolution !== undefined
      ? {
          evolutionOpen,
          evolutionData,
          triggeringEvolution,
          ...(evolutionNotice !== undefined ? { evolutionNotice } : {}),
          busyPolicyIds: new Set(busyPolicyIds),
          busyProposalIds: new Set(busyProposalIds),
          onToggleEvolution: () => {
            const next = !evolutionOpen
            setEvolutionOpen(next)
            setEvolutionNotice(undefined)
            if (next) refreshEvolution()
          },
          onTriggerEvolution: () => {
            if (triggeringEvolution || props.onTriggerEvolution === undefined) return
            setTriggeringEvolution(true)
            setEvolutionNotice(undefined)
            const failMsg = props.t?.('evo.actionFailed') ?? 'Action failed'
            let pending: Promise<unknown>
            try {
              pending = Promise.resolve(props.onTriggerEvolution())
            } catch (error) {
              pending = Promise.reject(error)
            }
            void pending
              .then((res) => {
                if (res === null || res === undefined) {
                  setEvolutionNotice({ kind: 'error', text: failMsg })
                  return
                }
                const r = res as Partial<EvolutionTriggerResult>
                if (r.started === false) {
                  const text = typeof r.reason === 'string' && r.reason.length > 0 ? r.reason : failMsg
                  setEvolutionNotice({ kind: r.queued === true ? 'info' : 'error', text })
                }
              })
              .catch(() => {
                setEvolutionNotice({ kind: 'error', text: failMsg })
              })
              .finally(() => {
                setTriggeringEvolution(false)
                refreshEvolution()
                refreshTaskFeed()
              })
          },
          onPolicyAction: (policyId: string, action: PolicyAction) => {
            if (inFlightPoliciesRef.current.has(policyId) || props.onPolicyAction === undefined) return
            inFlightPoliciesRef.current.add(policyId)
            setBusyPolicyIds([...inFlightPoliciesRef.current])
            setEvolutionNotice(undefined)
            const failMsg = props.t?.('evo.actionFailed') ?? 'Action failed'
            let pending: Promise<unknown>
            try {
              pending = Promise.resolve(props.onPolicyAction(policyId, action))
            } catch (error) {
              pending = Promise.reject(error)
            }
            void pending
              .then((res) => {
                if (res === false) setEvolutionNotice({ kind: 'error', text: failMsg })
              })
              .catch(() => {
                setEvolutionNotice({ kind: 'error', text: failMsg })
              })
              .finally(() => {
                inFlightPoliciesRef.current.delete(policyId)
                setBusyPolicyIds([...inFlightPoliciesRef.current])
                refreshEvolution()
                refreshTaskFeed()
              })
          },
          onTuningAction: (proposalId: string, action: TuningAction) => {
            if (inFlightProposalsRef.current.has(proposalId) || props.onTuningAction === undefined) return
            inFlightProposalsRef.current.add(proposalId)
            setBusyProposalIds([...inFlightProposalsRef.current])
            setEvolutionNotice(undefined)
            const failMsg = props.t?.('evo.actionFailed') ?? 'Action failed'
            let pending: Promise<unknown>
            try {
              pending = Promise.resolve(props.onTuningAction(proposalId, action))
            } catch (error) {
              pending = Promise.reject(error)
            }
            void pending
              .then((res) => {
                if (res === false) setEvolutionNotice({ kind: 'error', text: failMsg })
              })
              .catch(() => {
                setEvolutionNotice({ kind: 'error', text: failMsg })
              })
              .finally(() => {
                inFlightProposalsRef.current.delete(proposalId)
                setBusyProposalIds([...inFlightProposalsRef.current])
                refreshEvolution()
                refreshTaskFeed()
              })
          },
        }
      : {}),
    ...(props.onToggleQuiet !== undefined
      ? { onToggleQuiet: (on: boolean) => { refreshAfter(props.onToggleQuiet?.(on)) } }
      : {}),
    ...(props.onFlushDigest !== undefined
      ? {
          flushingDigest,
          onFlushDigest: () => {
            if (flushingDigest) return
            setFlushingDigest(true)
            void Promise.resolve()
              .then(() => props.onFlushDigest?.())
              .catch(() => {})
              .finally(() => {
                setFlushingDigest(false)
                refreshTaskFeed()
              })
          },
        }
      : {}),
    copiedTaskId: copiedId,
    filter,
    onFilterChange: (next: TaskFilter) => { setFilter(next) },
    decidingIds: new Set(deciding),
    openSources: new Set(openSources),
    openReports: new Set(openReports),
    openApprovalPreviews: new Set(openApprovalPreviews),
    onDeciding: (key: string) => { setDeciding((prev) => prev.includes(key) ? prev : [...prev, key]) },
    // The id is copied by the container: the panel is pure and has no clipboard.
    onCopyId: (taskId: string) => {
      try {
        void navigator?.clipboard?.writeText(taskId)?.catch(() => {})
      } catch {
        // No clipboard API, or a denied permission: nothing to report.
      }
      setCopiedId(taskId)
      setTimeout(() => {
        setCopiedId((prev) => (prev === taskId ? undefined : prev))
      }, 1400)
    },
    ...(props.t !== undefined ? { t: props.t } : {}),
  }) as ReactElement
}

/** Re-export for the container's consumers. */
export type { PanelTaskLike }
