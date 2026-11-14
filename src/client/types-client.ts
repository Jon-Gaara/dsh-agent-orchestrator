/**
 * The subset of the Client context this package consumes.
 *
 * Kept in its own module so both `index.tsx` (the Client half) and the tests
 * can name it without pulling in the browser module table.
 */

/** The Client context face used by the api layer. */
export interface RemoteContext {
  /** The Typert Gateway client face (`ctx.remote`). */
  remote?: Record<string, unknown> & { $host?: unknown }
  /** The Connection service (`ctx.connection`), when the deployment exposes one. */
  connection?: {
    rpc?: {
      call: (channel: string, endpoint: string, payload: unknown, signal?: AbortSignal) => Promise<unknown>
    }
  }
}

/** The Client root context this package consumes. */
export interface ClientContext extends RemoteContext {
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
}
