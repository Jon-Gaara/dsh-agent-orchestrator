/**
 * React handle for the Client half.
 *
 * The browser Client module is loaded through `window.__ModuleLoader__`, whose
 * `factory(require)` hands out the browser module table's React — React must
 * NOT be installed twice. A module-level `import ... from 'react'` in the
 * built `lib/client.js` would be an ESM import the browser loader cannot
 * serve, so the built file obtains React through the factory's `require` and
 * hands it to this holder; the panel then renders with that exact instance.
 *
 * The tests import React themselves and call {@link setReact} before rendering,
 * so the same code path runs in jsdom and in the browser.
 */

/** The subset of the React API this package uses. */
export interface ReactLike {
  createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown
  /** `useState` — used by the panel CONTAINER (the state holder), not by the pure Panel. */
  useState: <S>(initial: S) => [S, (next: S | ((prev: S) => S)) => void]
  /** `useRef` — used by the panel CONTAINER for synchronous in-flight guards. */
  useRef: <T>(initial: T) => { current: T }
  /** `useEffect` — used by the panel CONTAINER to pull the snapshot. */
  useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => void
  /**
   * `useSyncExternalStore` — used by the sidebar badge to read the shared task
   * feed without duplicating its poller per row. Optional in the type because a
   * deployment could ship a React without it; the badge falls back to
   * `useState`+`useEffect` when it is absent.
   */
  useSyncExternalStore?: <S>(
    subscribe: (listener: () => void) => () => void,
    getSnapshot: () => S,
    getServerSnapshot?: () => S,
  ) => S
}

/** The React instance in use (set once, at module load, before any render). */
let current: ReactLike | null = null

/**
 * Install the React instance the panel renders with.
 * @param react - React obtained from the browser module table (or the test).
 */
export function setReact(react: ReactLike): void {
  current = react
}

/**
 * The React instance currently installed.
 * @returns React, or throws when the panel renders before React was installed.
 */
export function react(): ReactLike {
  if (current === null) throw new Error('dsh-agent-orchestrator: React was not installed before the panel rendered')
  return current
}
