// Thin wrapper over the Host `@Remote` surface (Task 8: `snapshot`,
// `selectTarget`, `stopTask`, `openWorker` on `routerWorkerPanel`).
//
// The Client reaches Host Remote methods through the generated remote
// namespace (`ctx.remote.<service>.<method>`, same pattern the shipped
// ui-settings uses with `ctx.remote.settings.mutate(...)`). Every call degrades
// to `null`/empty on failure — a broken remote never throws into the panel.
import type { PanelSnapshot } from '../types.ts'

/** Minimal face of the Client root context the api layer needs. */
export interface ClientApiCtx {
  remote?: Record<string, Record<string, (...args: never[]) => unknown>> | undefined
}

const PANEL_SERVICE = 'routerWorkerPanel'

async function call<T>(ctx: ClientApiCtx, method: string, ...args: unknown[]): Promise<T | null> {
  const namespace = ctx.remote?.[PANEL_SERVICE] as
    | Record<string, (...args: unknown[]) => unknown>
    | undefined
  if (namespace === undefined || typeof namespace[method] !== 'function') return null
  try {
    return (await namespace[method](...args)) as T
  } catch {
    return null
  }
}

/** Fetch the panel snapshot; `null` when the remote is missing or fails. */
export function snapshot(ctx: ClientApiCtx): Promise<PanelSnapshot | null> {
  return call<PanelSnapshot>(ctx, 'snapshot')
}

/** Select a task as the follow-up target; `null` on failure. */
export function selectTarget(ctx: ClientApiCtx, taskId: string): Promise<{ selected: string } | null> {
  return call<{ selected: string }>(ctx, 'selectTarget', taskId)
}

/** Stop a task from the panel; `null` on failure. */
export function stopTask(ctx: ClientApiCtx, taskId: string): Promise<{ stopped: string } | null> {
  return call<{ stopped: string }>(ctx, 'stopTask', taskId)
}

/** Open a task's Worker session; `null` on failure. */
export function openWorker(ctx: ClientApiCtx, taskId: string): Promise<{ opened: string } | null> {
  return call<{ opened: string }>(ctx, 'openWorker', taskId)
}
