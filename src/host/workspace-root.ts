/**
 * Shared Host helpers for workspace root resolution, model-tier selection, and
 * reading an Agent's actual model selection from DSH projections/runtime.
 */
import type { ModelTierConfig } from '../config.ts'
import type { ReviewModelInfo, Task } from '../types.ts'
import { normalizeModelInfo } from '../core/review.ts'
import { debugLog } from '../core/debug.ts'
import type { SessionBridge, SessionId } from './session-bridge.ts'

/**
 * Resolve the workspace root directory for a Task (preferring the owning
 * Router's session cwd, falling back to `workingDirectory.defaultDirectory`).
 */
export async function resolveWorkspaceRoot(
  ctx: unknown,
  bridge: Pick<SessionBridge, 'sessionCwd'>,
  task?: Task,
  fallbackRouterSessionId?: string,
): Promise<string> {
  const routerId = task?.routerSessionId ?? fallbackRouterSessionId ?? ''
  if (routerId.length > 0) {
    const cwd = await bridge.sessionCwd(routerId)
    if (cwd !== undefined) return cwd
  }
  type DirectoryService = { defaultDirectory?: unknown }
  const carrier = ctx as
    | { get?: (name: string) => unknown; workingDirectory?: DirectoryService }
    | undefined
  const candidates: unknown[] = []
  if (carrier && typeof carrier.get === 'function') candidates.push(carrier.get('workingDirectory'))
  candidates.push(carrier?.workingDirectory)
  for (const candidate of candidates) {
    const root = (candidate as DirectoryService | undefined)?.defaultDirectory
    if (typeof root === 'string' && root.trim().length > 0) return root
  }
  throw new Error(
    'cannot resolve the workspace root for per-task directories; provide the ' +
      '`workingDirectory` service (its `defaultDirectory` is used) before launching sessions.',
  )
}

/**
 * Apply a configured model tier to a newly created Session.
 * Non-fatal: errors are logged and reported via `onError`.
 * Returns the applied `{ provider, model }` when `selectModel` succeeded.
 */
export async function selectTierModel(opts: {
  bridge: SessionBridge
  sessionId: SessionId
  tier: string | undefined
  modelTiers: Record<string, ModelTierConfig> | undefined
  roleLabel: string
  taskId: string
  onError?: (error: unknown) => void
}): Promise<ReviewModelInfo | undefined> {
  const { bridge, sessionId, tier, modelTiers, roleLabel, taskId, onError } = opts
  const cleanTier = typeof tier === 'string' ? tier.trim() : ''
  if (cleanTier.length === 0) return undefined
  const model = modelTiers !== undefined && Object.hasOwn(modelTiers, cleanTier)
    ? modelTiers[cleanTier]
    : undefined
  if (model === undefined) {
    debugLog(`${roleLabel}: configured modelTier not found in modelTiers`, { taskId, tier: cleanTier })
    return undefined
  }
  const selectModel = (bridge as {
    selectModel?: (
      id: SessionId,
      selection: { provider: string; model: string; reasoningEffort?: string },
    ) => Promise<void>
  }).selectModel
  if (typeof selectModel !== 'function') {
    debugLog(`${roleLabel}: bridge cannot select a model; keeping preset default`, { taskId, tier: cleanTier })
    return undefined
  }
  try {
    await selectModel.call(bridge, sessionId, {
      provider: model.provider,
      model: model.model,
      ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
    })
    debugLog(`${roleLabel}: model selected`, {
      taskId,
      tier: cleanTier,
      provider: model.provider,
      model: model.model,
    })
    return { provider: model.provider, model: model.model }
  } catch (error) {
    debugLog(`${roleLabel}: model selection failed`, {
      taskId,
      tier: cleanTier,
      message: String(error),
    })
    onError?.(error)
    return undefined
  }
}

interface ProjectionServiceLike {
  getProjections?: (
    session: unknown,
    keys: readonly string[],
  ) => {
    values?: {
      modelSelection?: {
        lastUsed?: unknown
        next?: unknown
      }
    }
  } | undefined
}

const resolveProjections = (ctx: unknown): ProjectionServiceLike | undefined => {
  const carrier = ctx as {
    sessionProjections?: ProjectionServiceLike
    get?: (name: string) => unknown
  } | undefined
  if (typeof carrier?.get === 'function') {
    const viaGet = carrier.get('sessionProjections') as ProjectionServiceLike | undefined
    if (viaGet !== undefined) return viaGet
  }
  try {
    return carrier?.sessionProjections
  } catch {
    return undefined
  }
}

/**
 * Read the actual `{ provider, model }` from a live Agent using DSH's durable
 * `modelSelection` projection (`lastUsed` then `next`), falling back to
 * `agent.model.current()` and `agent.options`.
 */
export function readModelFromAgent(ctx: unknown, agent: unknown): ReviewModelInfo | undefined {
  const a = agent as {
    session?: unknown
    model?: { current?: () => unknown }
    options?: unknown
  } | undefined
  if (a === undefined || a === null) return undefined

  const projections = resolveProjections(ctx)
  if (a.session !== undefined && projections !== undefined) {
    try {
      const ms = projections.getProjections?.(a.session, ['modelSelection'])?.values?.modelSelection
      const used = normalizeModelInfo(ms?.lastUsed)
      if (used !== undefined) return used
      const next = normalizeModelInfo(ms?.next)
      if (next !== undefined) return next
    } catch {
      // Fall through to live agent model accessors.
    }
  }

  try {
    const current = normalizeModelInfo(a.model?.current?.())
    if (current !== undefined) return current
  } catch {
    // Ignore getter failure.
  }

  return normalizeModelInfo(a.options)
}
