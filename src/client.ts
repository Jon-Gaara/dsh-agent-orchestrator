/**
 * The Client half of the dsh-agent-orchestrator bundle.
 *
 * Shape (evidence: `research/api-contract.md` §文档确认 ③, the shipped
 * `node_modules/@deepseek-ai/dsh-client-ui-sidebar/lib/client.js`, and the
 * working installed bundles `dsh-context` / `dsh-guizang-design`):
 *
 * ```js
 * window.__ModuleLoader__.load({
 *   id: '<package name>',
 *   factory(require) {
 *     const React = require('react')
 *     return { inject: ['slots'], apply(ctx) { ... } }
 *   },
 * })
 * ```
 *
 * The `id` MUST equal the PACKAGE NAME (`dsh-agent-orchestrator`) — that is the
 * name the loader resolves the module by — NOT an export subpath.
 * The DSH host finds this script via `package.json` `dsh.client` (browser
 * half) + `exports["./client"]` (a plain string path); the ModuleLoader id
 * is the package name, exactly like `dsh-context`'s `load({ id: "dsh-context" })`.
 *
 * React comes from the browser module table through the factory's `require`;
 * it is NEVER installed twice, and no Harness Client package is `require()`d
 * at runtime (`practices.md`: "dsh.client.inject entries only order activation
 * and stay allowed"). The only runtime `require` is `react`.
 *
 * Registered surfaces:
 * - `sidebar.panellist` — the navigation seat (a LIST registration whose id
 *   addresses the matching `main` key);
 * - `main` — the panel (a KEYED registration under key `super-agent`).
 *
 * `main` and `sidebar.panellist` are declared by the shipped layout/sidebar
 * packages; this module registers INTO them and never declares them itself
 * (declaring a slot is claiming it).
 *
 * This module deliberately exports nothing at the top level: the browser
 * loader consumes the `window.__ModuleLoader__.load(...)` registration, and a
 * stray ESM export would make the built file differ in shape from the shipped
 * Client modules.
 */
import { PanelContainer, type HostActions } from './client/host.tsx'
import { setReact } from './client/panel.tsx'
import { LOCALE_NS, en, zh, type PanelKey } from './client/locale.ts'
import {
  deleteTask,
  openWorker,
  pruneUnopenable,
  markSessionBroken,
  answerApproval,
  selectTarget,
  snapshot,
  startReview,
  setQuietMode,
  flushDigest,
  evolutionSnapshot,
  triggerEvolution,
  applyPolicyAction,
  applyTuningAction,
  stopTask,
  viewApprovalPreview,
  viewReport,
  viewSource,
} from './client/api.ts'
import type { ClientContext } from './client/types-client.ts'
import { TaskBadge } from './client/session-badge.tsx'
import { configureTaskFeed } from './client/task-feed.ts'
import { PANEL_CSS, STYLE_ELEMENT_ID } from './client/styles.ts'

/**
 * Navigate the Client to a Worker session's transcript.
 *
 * `uiWorkspace.openSession(target)` is documented as ONE navigation action —
 * "Select a Session and show its Conversation" — and `SessionTarget` is
 * `SessionId | SubagentAddress`, so the plain id is the right argument.
 *
 * Do NOT also call `layout.selectPanel('conversation')`: doing that on top of
 * openSession raced its own navigation and left the main column on a BLANK new
 * conversation, which looked like "opened the wrong thing". One action, one
 * call.
 */
const openSessionTranscript = (ctx: ClientContext, sessionId: string): boolean => {
  const workspace = ctx.uiWorkspace
  if (workspace?.openSession === undefined) return false
  try {
    workspace.openSession(sessionId)
    return true
  } catch {
    return false
  }
}

/** The panel id / main-slot key of this package. */
const PANEL_ID = 'super-agent'

/** The React surface this module uses (the browser module table's React). */
type ReactSurface = Parameters<typeof setReact>[0]

/** The React instance the module renders with (installed by the factory). */
let React: ReactSurface | null = null

/** Where the component finds the Client context at render time. */
const contextRef: { ctx: ClientContext | undefined } = { ctx: undefined }

/**
 * The panel component the slot framework renders.
 *
 * It owns no data fetching of its own: `PanelContainer` (host.tsx) holds the
 * snapshot in React STATE and pulls it from the Host, so a resolved snapshot
 * ALWAYS re-renders the panel. (The earlier closure-variable version never
 * re-rendered and the panel showed "no tasks" forever.)
 */
function PanelHost(): unknown {
  const R = React
  if (R === null) throw new Error('dsh-agent-orchestrator: React was not installed before the panel rendered')
  const h = R.createElement
  const ctx = contextRef.ctx
  if (ctx === undefined) throw new Error('dsh-agent-orchestrator: the panel was rendered before the client context was installed')
  const t = (ctx.locale.bind?.(LOCALE_NS) ?? ((key: string) => key)) as (key: PanelKey) => string
  const actions: HostActions = {
    // Opening a Worker transcript is CLIENT navigation. `uiWorkspace.openSession`
    // takes the Session id the task row already shows; the Host has nothing to
    // do for it, so going through a round-trip (the old behaviour) did nothing.
    openWorker: (taskId: string, workerSessionId?: string) => {
      if (workerSessionId !== undefined && openSessionTranscript(ctx, workerSessionId)) return
      void openWorker(ctx, taskId).catch(() => {})
    },
    // Return the promises so the panel can refresh the shared feed after the
    // Host has actually applied the mutation (not before).
    selectTarget: async (taskId: string | undefined) => { await selectTarget(ctx, taskId) },
    stopTask: async (taskId: string) => { await stopTask(ctx, taskId) },
  }
  return h(PanelContainer, {
    load: () => snapshot(ctx),
    openWorkerSession: (sessionId: string) => { openSessionTranscript(ctx, sessionId) },
    deleteTask: (taskId: string) => {
      if (typeof window === 'undefined' || typeof window.confirm !== 'function') {
        return Promise.resolve(false)
      }
      const localized = ctx.locale.bind?.(LOCALE_NS)?.('panel.deleteConfirm')
      const message = localized && localized !== 'panel.deleteConfirm'
        ? localized
        : 'Remove this finished task from the panel?'
      if (!window.confirm(message)) return Promise.resolve(false)
      return deleteTask(ctx, taskId)
    },
    // Destructive and irreversible: always confirm first (fail closed when no
    // confirmation dialog is available). The Host also fails closed on an
    // unusable session index.
    pruneUnopenable: () => {
      if (typeof window === 'undefined' || typeof window.confirm !== 'function') {
        return Promise.resolve(null)
      }
      const message = ctx.locale.bind?.(LOCALE_NS)?.('panel.pruneConfirm')
        ?? 'Remove every finished task whose Worker session cannot be opened?'
      if (!window.confirm(message)) return Promise.resolve(null)
      return pruneUnopenable(ctx)
    },
    // The person is the only witness for a session whose data is complete but
    // which the GUI renders as an empty page: they report it, the Host records
    // it, and the next snapshot stops offering the open button.
    markSessionBroken: async (taskId: string, broken?: boolean) => {
      await markSessionBroken(ctx, taskId, broken)
    },
    // Deciding an approval from the panel: the shipped approval UI lives in the
    // conversation composer, which an unopenable Worker session never reaches.
    answerApproval: async (taskId: string, decision: 'allow' | 'deny', approvalId?: string) => {
      await answerApproval(ctx, taskId, decision, approvalId)
    },
    loadApprovalPreview: (taskId: string, approvalId: string) => viewApprovalPreview(ctx, taskId, approvalId),
    startReview: (taskId: string) => startReview(ctx, taskId),
    onToggleQuiet: (enabled: boolean) => setQuietMode(ctx, enabled),
    onFlushDigest: () => flushDigest(ctx),
    loadEvolution: () => evolutionSnapshot(ctx),
    onTriggerEvolution: () => triggerEvolution(ctx),
    onPolicyAction: (policyId: string, action: 'canary' | 'activate' | 'reject' | 'rollback' | 'retire') =>
      applyPolicyAction(ctx, policyId, action),
    onTuningAction: (proposalId: string, action: 'apply' | 'dismiss' | 'revert') =>
      applyTuningAction(ctx, proposalId, action),
    // The original request is READ-ONLY — a genuine Host read, never an
    // alias of a mutating action.
    loadSource: (taskId: string) => viewSource(ctx, taskId),
    // IMPORTANT #11: the truncated summary's "more" button fetches the FULL
    // report summary, never the original request.
    loadReport: (taskId: string) => viewReport(ctx, taskId),
    actions,
    t,
  })
}

/**
 * Register the browser module.
 *
 * The registration is a no-op outside the browser (the tests import the pure
 * panel, not this module's side effect).
 */
function registerModule(): void {
  const loader = (globalThis as unknown as {
    __ModuleLoader__?: {
      load: (spec: { id: string; factory: (require: (id: string) => unknown) => unknown }) => void
    }
  }).__ModuleLoader__
  if (loader === undefined) return
  loader.load({
    id: 'dsh-agent-orchestrator',
    factory: (require) => {
      const react = require('react') as ReactSurface
      React = react
      setReact(react)
      return {
        /** Client services this module needs. */
        inject: ['slots', 'layout', 'locale', 'uiWorkspace'],
        /**
         * Install the panel: dictionaries, the sidebar entry and the panel.
         * @param ctx - the Client root context.
         */
        apply(ctx: ClientContext): void {
          contextRef.ctx = ctx

          // One shared snapshot poller feeds the sidebar badges.
          configureTaskFeed(ctx)

          // 0. Stylesheet. The bundle is one flat classic script, so nothing
          //    else would ever load our CSS; without this the panel renders
          //    unstyled (which is how it looked before).
          if (typeof document !== 'undefined' && document.getElementById(STYLE_ELEMENT_ID) === null) {
            const style = document.createElement('style')
            style.id = STYLE_ELEMENT_ID
            style.textContent = PANEL_CSS
            document.head.appendChild(style)
            ctx.effect?.(() => () => { style.remove() }, 'dsh-agent-orchestrator: styles')
          }

          // 1. Dictionaries (one namespace, both shipped locales).
          ctx.effect?.(() => ctx.locale.register(LOCALE_NS, { en, zh }), 'dsh-agent-orchestrator: dictionaries')

          // 2. The sidebar entry — a `sidebar.panellist` LIST registration whose
          //    id addresses the matching `main` keyed entry. The label is a
          //    thunk so it follows the active locale without re-registration.
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register(
              {
                name: 'sidebar.panellist',
                id: PANEL_ID,
                order: 50,
                label: () => ctx.locale.bind?.(LOCALE_NS)?.('panel.title') ?? 'Super Agent',
              },
              // The panel row renders an icon; the text label is the sidebar's.
              // The glyph is the SAME drawing as the bundle's `icon.svg`
              // (a Router square fanning out to two Worker squares), inlined
              // as SVG so it inherits the sidebar's colour — a text glyph like
              // "SA" is not an icon.
              (props: { size?: number }) => {
                const R = React
                if (R === null) return null
                const size = props.size ?? 16
                return R.createElement(
                  'svg',
                  {
                    'aria-hidden': 'true',
                    width: size,
                    height: size,
                    viewBox: '0 0 24 24',
                    fill: 'none',
                    stroke: 'currentColor',
                    strokeWidth: 1.6,
                    strokeLinecap: 'round',
                    strokeLinejoin: 'round',
                  },
                  R.createElement('path', { key: 'p', d: 'M8 12h4M12 12V6h3M12 12v6h3' }),
                  R.createElement('rect', { key: 'r1', x: 2, y: 9, width: 6, height: 6, rx: 1.5 }),
                  R.createElement('rect', { key: 'r2', x: 15, y: 3, width: 6, height: 6, rx: 1.5 }),
                  R.createElement('rect', { key: 'r3', x: 15, y: 15, width: 6, height: 6, rx: 1.5 }),
                )
              },
            ),
          )

          // 3. The panel itself — a `main` KEYED registration under our key.
          ctx.slots.inject('main', () =>
            ctx.slots.register(
              {
                name: 'main',
                key: PANEL_ID,
                locale: LOCALE_NS,
              },
              PanelHost,
            ),
          )

          // 4. Sidebar badge: how many tasks belong to each Session row, and a
          //    doorway to the panel. The slot's owner props carry the row's
          //    `sessionId`, which is all this entry needs.
          ctx.slots.inject('sidebar.session.row.trailing', () =>
            ctx.slots.register(
              {
                name: 'sidebar.session.row.trailing',
                id: PANEL_ID,
                order: 50,
              },
              TaskBadge,
            ),
          )
        },
      }
    },
  })
}

registerModule()
