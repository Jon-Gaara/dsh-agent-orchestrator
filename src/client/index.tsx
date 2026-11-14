/**
 * The Client half of the dsh-router-worker bundle — module `dsh-router-worker/client`.
 *
 * Shape (evidence: `research/api-contract.md` §文档确认 ③, and the shipped
 * `node_modules/@deepseek-ai/dsh-client-ui-sidebar/lib/client.js`):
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
 * The `id` MUST equal the package name the loader resolves it by. The bundle
 * row in `cordis.patch.yml` declares `name: dsh-router-worker/client`, and the
 * bundle's `package.json` exports `./client`, so the module id is
 * `dsh-router-worker/client`.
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
import { Panel, type PanelActions } from './panel.tsx'
import { setReact } from './react.ts'
import { LOCALE_NS, en, zh, type PanelKey } from './locale.ts'
import { openWorker, selectTarget, snapshot, stopTask } from './api.ts'
import type { PanelSnapshot } from '../types.ts'

/** The panel id / main-slot key of this package. */
const PANEL_ID = 'super-agent'

/** The React surface this module uses (the browser module table's React). */
interface ReactSurface {
  createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown
  useState?: <S>(initial: S) => [S, (next: S | ((prev: S) => S)) => void]
  useEffect?: (effect: () => void | (() => void), deps?: unknown[]) => void
}

/** The subset of the Client context this module uses. */
interface ClientContext {
  effect?: (effect: () => void | (() => void), label?: string) => void
  slots: {
    inject: (key: string, callback: () => (() => void) | void) => () => void
    register: (options: Record<string, unknown>, component: unknown) => () => void
  }
  layout?: { selectPanel: (panelId: string) => void }
  locale: {
    register: (ns: string, dicts: Record<string, Record<string, string>>) => () => void
    bind?: (ns: string) => (key: string) => string
  }
  uiWorkspace?: { openSession: (target: unknown) => void }
  remote?: Record<string, unknown>
  connection?: { rpc?: { call: (channel: string, endpoint: string, payload: unknown) => Promise<unknown> } }
}

/** An empty snapshot — what the panel shows before the Host answers. */
const EMPTY_SNAPSHOT: PanelSnapshot = {
  running: 0,
  maxWorkers: 0,
  queued: 0,
  needsHuman: 0,
  tasks: [],
}

/**
 * The snapshot store the panel renders from: a plain value plus subscribers.
 * `apply` polls the Host and publishes here; the component re-renders on every
 * publish.
 */
class SnapshotStore {
  private value: PanelSnapshot = EMPTY_SNAPSHOT
  private readonly listeners = new Set<() => void>()

  /** The current snapshot. */
  getSnapshot = (): PanelSnapshot => this.value

  /** Subscribe to snapshot changes. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Publish a new snapshot to the subscribers. */
  publish(next: PanelSnapshot): void {
    this.value = next
    for (const listener of [...this.listeners]) listener()
  }
}

/** The one store the module's panel renders from. */
const store = new SnapshotStore()

/** The React instance the module renders with (installed by the factory). */
let React: ReactSurface | null = null

/** Where the component finds the Client context at render time. */
const contextRef: { ctx: ClientContext | undefined } = { ctx: undefined }

/** The row actions, bound to the Client context once `apply` runs. */
const actionsRef: { actions: PanelActions } = {
  actions: {
    openWorker: () => undefined,
    selectTarget: () => undefined,
    stopTask: () => undefined,
    viewSource: () => undefined,
  },
}

/**
 * The panel component the slot framework renders.
 *
 * It owns no data fetching: `apply` polls the Host and publishes into
 * {@link store}; this component subscribes and renders.
 */
function PanelHost(): unknown {
  const R = React
  if (R === null) throw new Error('dsh-router-worker: React was not installed before the panel rendered')
  const h = R.createElement

  // `useState`/`useEffect` are optional on the surface type (the pure `Panel`
  // is rendered by the tests without them), so the component degrades to a
  // static render when the host React lacks them.
  const useState = R.useState
  const useEffect = R.useEffect
  const [, force] = useState === undefined ? ([0, () => {}] as const) : useState(0)

  useEffect?.(() => store.subscribe(() => force((n) => n + 1)), [])

  const ctx = contextRef.ctx
  const t = (ctx?.locale.bind?.(LOCALE_NS) ?? ((key: string) => key)) as (key: PanelKey) => string
  return h(Panel, { snapshot: store.getSnapshot(), actions: actionsRef.actions, t })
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
    id: 'dsh-router-worker/client',
    factory: (require) => {
      const react = require('react') as ReactSurface
      React = react
      setReact(react as unknown as Parameters<typeof setReact>[0])
      return {
        /** Client services this module needs. */
        inject: ['slots', 'layout', 'locale', 'uiWorkspace'],
        /**
         * Install the panel: dictionaries, the sidebar entry and the panel.
         * @param ctx - the Client root context.
         */
        apply(ctx: ClientContext): void {
          contextRef.ctx = ctx

          // 1. Dictionaries (one namespace, both shipped locales).
          ctx.effect?.(() => ctx.locale.register(LOCALE_NS, { en, zh }), 'dsh-router-worker: dictionaries')

          // 2. The row actions, bound to this context.
          actionsRef.actions = {
            openWorker: (taskId) => { void openWorker(ctx, taskId) },
            selectTarget: (taskId) => { void selectTarget(ctx, taskId) },
            stopTask: (taskId) => { void stopTask(ctx, taskId) },
            // The Host surface exposes no original-request reader yet; the
            // panel points at the Worker's transcript instead of pretending.
            viewSource: (taskId) => { void openWorker(ctx, taskId) },
          }

          // 3. The sidebar entry — a `sidebar.panellist` LIST registration whose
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
              (props: { size?: number }) => {
                const R = React
                if (R === null) return null
                return R.createElement(
                  'span',
                  { 'aria-hidden': 'true', style: { fontSize: props.size ?? 16 } },
                  'SA',
                )
              },
            ),
          )

          // 4. The panel itself — a `main` KEYED registration under our key.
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

          // 5. Poll the Host for a fresh snapshot. The panel is the one
          //    surface a human needs; a 2 s cadence keeps it honest without a
          //    live log stream.
          const refresh = (): void => {
            void snapshot(ctx).then((next) => {
              if (next !== null) store.publish(next)
            })
          }
          refresh()
          const timer = setInterval(refresh, 2000)
          ctx.effect?.(() => () => clearInterval(timer), 'dsh-router-worker: snapshot polling')
        },
      }
    },
  })
}

registerModule()
