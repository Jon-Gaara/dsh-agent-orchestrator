/**
 * Router model-tier application (`cfg.routerModelTier`).
 *
 * Uses a plugin-persisted ledger (`applied-router-model-sessions-v1`, LRU cap 512)
 * combined with DSH's public `sessionProjections.getProjections(session, ['modelSelection'])`
 * snapshot (`snapshot.values.modelSelection`, `{ lastUsed, next }`).
 *
 * Rules:
 * - Fail closed when the projection is missing/undefined (never overwrite an unknown state).
 * - Only apply when `!applied.has(sessionId) && ms.lastUsed === null && ms.next === null`.
 * - Mark as applied ONLY AFTER `await bridge.selectModel(...)` succeeds.
 * - Contain all errors so a serial `agent/created` listener never aborts Agent creation.
 */
import type { PluginConfig } from '../config.ts'
import type { InjectableKv } from '../core/store-domain.ts'
import { debugLog } from '../core/debug.ts'
import type { SessionBridge } from './session-bridge.ts'

export const APPLIED_ROUTER_MODEL_SESSIONS_KEY = 'applied-router-model-sessions-v1'
const APPLIED_SESSIONS_LIMIT = 512

interface ProjectionShape {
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

export interface RouterModelApplier {
  maybeApply: (agent: unknown) => Promise<void>
  hasApplied: (sessionId: string) => boolean
}

export async function createRouterModelApplier(opts: {
  ctx: unknown
  cfg: PluginConfig
  bridge: SessionBridge
  kv?: InjectableKv
  isRouter: (sessionId: string) => boolean
  onError: (error: unknown) => void
}): Promise<RouterModelApplier> {
  const { ctx, cfg, bridge, kv, isRouter, onError } = opts
  const applied = new Set<string>()
  const inFlight = new Map<string, Promise<void>>()
  let persistQueue: Promise<void> = Promise.resolve()

  if (kv !== undefined) {
    try {
      const raw = await kv.get(APPLIED_ROUTER_MODEL_SESSIONS_KEY)
      if (typeof raw === 'string') {
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === 'string' && item.length > 0) applied.add(item)
          }
        }
      }
    } catch (error) {
      debugLog('router-model: restore failed; starting empty', { message: String(error) })
    }
  }

  const recordApplied = async (sessionId: string): Promise<void> => {
    // Refresh insertion order for LRU eviction.
    applied.delete(sessionId)
    applied.add(sessionId)
    while (applied.size > APPLIED_SESSIONS_LIMIT) {
      const oldest = applied.values().next().value
      if (oldest === undefined) break
      applied.delete(oldest)
    }
    if (kv === undefined) return
    const snapshot = JSON.stringify([...applied])
    persistQueue = persistQueue.then(async () => {
      try {
        await kv.set(APPLIED_ROUTER_MODEL_SESSIONS_KEY, snapshot)
      } catch (error) {
        debugLog('router-model: persist failed', { sessionId, message: String(error) })
      }
    })
    await persistQueue
  }

  const resolveProjections = (): ProjectionShape | undefined => {
    const carrier = ctx as {
      sessionProjections?: ProjectionShape
      get?: (name: string) => unknown
    }
    if (typeof carrier.get === 'function') {
      const viaGet = carrier.get('sessionProjections') as ProjectionShape | undefined
      if (viaGet !== undefined) return viaGet
    }
    try {
      return carrier.sessionProjections
    } catch {
      return undefined
    }
  }

  const maybeApply = async (agent: unknown): Promise<void> => {
    try {
      const tier = typeof cfg.routerModelTier === 'string' ? cfg.routerModelTier.trim() : ''
      if (tier.length === 0) return

      const model = cfg.modelTiers?.[tier]
      if (model === undefined) {
        debugLog('router-model: configured routerModelTier not found in modelTiers', { tier })
        return
      }

      const a = agent as { session?: { id?: unknown } } | undefined
      const sessionId = typeof a?.session?.id === 'string' ? a.session.id : ''
      if (sessionId.length === 0 || !isRouter(sessionId)) return
      if (applied.has(sessionId)) return
      const running = inFlight.get(sessionId)
      if (running !== undefined) {
        await running
        return
      }

      const projections = resolveProjections()
      const snapshot = projections?.getProjections?.(a?.session, ['modelSelection'])
      const ms = snapshot?.values?.modelSelection
      // Fail closed when the projection is unavailable or incomplete.
      if (ms === undefined) {
        debugLog('router-model: modelSelection projection unavailable; skipping', { sessionId })
        return
      }
      if (ms.lastUsed !== null || ms.next !== null) {
        debugLog('router-model: session already has model selection; skipping', { sessionId })
        return
      }

      const work = (async () => {
        await bridge.selectModel(sessionId, {
          provider: model.provider,
          model: model.model,
          ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
        })
        await recordApplied(sessionId)
        debugLog('router-model: applied tier to Router session', {
          sessionId,
          tier,
          provider: model.provider,
          model: model.model,
        })
      })().finally(() => {
        inFlight.delete(sessionId)
      })
      inFlight.set(sessionId, work)
      await work
    } catch (error) {
      debugLog('router-model: selection failed (non-fatal)', { message: String(error) })
      onError(error)
    }
  }

  return {
    maybeApply,
    hasApplied: (sessionId: string) => applied.has(sessionId),
  }
}
