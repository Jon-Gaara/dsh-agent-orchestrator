// Client half of the router/worker plugin (Task 11).
//
// Export shape per templates/decoration/client.js and research/api-contract.md
// lines 261-269: `window.__ModuleLoader__.load({ id: '<package name>',
// factory(require) { ... return { inject, apply } } })` — the loader id MUST
// equal the package name (`dsh-router-worker`).
//
// Registration shape per practices.md line 36 and dsh-client-ui-slots:
// `ctx.slots.inject(ownerKey, () => ctx.slots.register(...))` — the callback's
// registration is destroyed when the owner collapses and reinstalled when
// restored. `main` (keyed) and `sidebar.panellist` (list) are ALREADY declared
// by the shipped ui-layout / ui-sidebar packages; we register INTO them and
// never declare our own slots.
//
// ONE id (`super-agent`) addresses both places: the `sidebar.panellist` list
// entry (renders the nav row, per dsh-client-ui-sidebar/README.md:38) and the
// `main` keyed slot entry (the panel itself, keyed by the same id).
//
// NOTE: `dsh.client.inject` entries in package.json are Client packages /
// activation order, never runtime `require()`s.
import { snapshot, selectTarget, stopTask, openWorker, type ClientApiCtx } from './api.ts'
import { Panel, setReact, type PanelActions } from './panel.tsx'
import type { PanelSnapshot } from '../types.ts'

export const name = 'dsh-router-worker'

/** Panel id — used for BOTH the `sidebar.panellist` list entry and the `main` keyed slot. */
const PANEL_ID = 'super-agent'
const LOCALE_NS = 'dsh-router-worker'

/** Import-style loader entry; id equals the package name. */
declare const window: { __ModuleLoader__: { load: (spec: { id: string; factory: (require: (id: string) => unknown) => unknown }) => void } }

// Registration module body, shared by the loader factory below (and the shape
// Task 12's real-GUI check will exercise).
export interface ClientModule {
  inject: string[]
  apply: (ctx: ClientApplyCtx) => void
}

/** Minimal face of the Client root context this module consumes. */
export interface ClientApplyCtx {
  slots: {
    inject: (ownerKey: string, register: () => () => void) => void
    register: (options: Record<string, unknown>, component: unknown) => () => void
  }
  locale: {
    register: (ns: string, dicts: Record<string, Record<string, unknown>>) => void
    bind: (ns: string) => (key: string, fallback?: string) => string
  }
  remote: ClientApiCtx['remote']
  effect: (disposer: () => () => void, label?: string) => void
}

export function createClientModule(react: unknown, dictionaries: Record<string, Record<string, unknown>>): ClientModule {
  setReact(react)
  return {
    inject: ['slots', 'locale'],
    apply(ctx: ClientApplyCtx) {
      // Locale strings (en + zh), per the locale service contract.
      ctx.effect(() => {
        ctx.locale.register(LOCALE_NS, dictionaries)
        return () => { /* locale dictionaries live for the module's lifetime */ }
      }, 'router-worker: locale')

      // Panel actions wired to the Host @Remote surface; failures degrade to
      // null inside the api layer and never throw into the UI.
      const actionsFor = (): PanelActions => ({
        openWorker: (taskId) => openWorker(ctx, taskId),
        selectTarget: (taskId) => selectTarget(ctx, taskId),
        stopTask: (taskId) => stopTask(ctx, taskId),
        viewSource: (taskId) => selectTarget(ctx, taskId),
      })

      let latestSnapshot: PanelSnapshot | null = null
      let refresh: (() => void) | undefined

      // The `main` keyed panel component. Same id as the sidebar entry.
      const MainPanel = (props: { t?: (k: string, fallback?: string) => string }) => {
        // Data flow: on mount, pull one snapshot from the Host remote; refresh
        // is exposed so a later milestone can wire polling or push updates.
        if (refresh === undefined) {
          refresh = () => {
            void snapshot(ctx).then((next) => {
              latestSnapshot = next
            })
          }
          refresh()
        }
        const t = props.t
        return Panel({
          snapshot: latestSnapshot ?? { running: 0, maxWorkers: 0, queued: 0, needsHuman: 0, tasks: [] },
          actions: actionsFor(),
          ...(t !== undefined ? { t } : {}),
        })
      }

      ctx.effect(() => {
        // ONE id in BOTH places (sidebar README line 38).
        const disposeList = ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 10,
          label: LOCALE_NS + ':panel.title',
        }, () => null)
        const disposeMain = ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, MainPanel)
        return () => {
          disposeMain()
          disposeList()
          refresh = undefined
        }
      }, 'router-worker: panel registration')
    },
  }
}

// Loader entry: the browser module table provides `require`; React comes from
// the shipped client packages, never re-installed (api-contract.md line 264).
if (typeof window !== 'undefined' && typeof window.__ModuleLoader__ === 'object') {
  window.__ModuleLoader__.load({
    id: 'dsh-router-worker',
    factory(require: (id: string) => unknown) {
      const react = require('react')
      const en = require('../locale/en.json') as Record<string, Record<string, string>>
      const zh = require('../locale/zh.json') as Record<string, Record<string, string>>
      return createClientModule(react, { en, zh })
    },
  })
}
