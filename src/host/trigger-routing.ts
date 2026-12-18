/**
 * Shared explicit trigger routing, offline queue (`trigger-queue-v1`), cooldown/
 * stdout-fingerprint state (`trigger-state-v1`), and webhook idempotency store
 * (`trigger-idempotency-v1`).
 */
import type { TriggerRoutingTarget } from '../config.ts'
import type { InjectableKv } from '../core/store-domain.ts'
import { debugLog } from '../core/debug.ts'
import type { RouterRegistry } from './router-registry.ts'
import type { SessionBridge } from './session-bridge.ts'

export const TRIGGER_QUEUE_KEY = 'trigger-queue-v1'
export const TRIGGER_STATE_KEY = 'trigger-state-v1'
export const TRIGGER_IDEMPOTENCY_KEY = 'trigger-idempotency-v1'

const DEFAULT_QUEUE_TTL_MS = 24 * 60 * 60 * 1000
const MAX_QUEUE_ITEMS = 32
const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000
const MAX_IDEMPOTENCY_PER_TRIGGER = 500
const MAX_TRIGGER_BODY_CHARS = 8_000

export type TriggerSourceKind = 'script' | 'webhook'

export interface QueuedTriggerItem {
  triggerId: string
  source: TriggerSourceKind
  workspace?: string
  routerSessionId?: string
  message: string
  createdAt: number
  expiresAt: number
}

export interface TriggerDispatchInput {
  triggerId: string
  source: TriggerSourceKind
  target: TriggerRoutingTarget
  message: string
  cooldownMs?: number
  now?: number
}

export type TriggerDispatchResult =
  | { status: 'delivered'; routerSessionId: string }
  | { status: 'queued' }
  | { status: 'cooldown' }
  | { status: 'ambiguous-router'; matches: number }
  | { status: 'no-router' }
  | { status: 'misconfigured'; error: string }
  | { status: 'failed'; error: string }

/** Normalize workspace paths consistently for exact Router matching across OSes. */
export function normalizeWorkspacePath(path: string): string {
  const unified = path.trim().replace(/\\/g, '/')
  if (/^\/+$/.test(unified)) return '/'
  const trimmed = unified.replace(/\/+$/, '')
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/** Build a deterministic, prompt-safe trigger message block (payload stays pure text). */
export function formatTriggerMessage(input: {
  triggerId: string
  source: TriggerSourceKind
  occurredAt: number
  body: string
  prompt?: string
}): string {
  const trimmedBody = input.body.length <= MAX_TRIGGER_BODY_CHARS
    ? input.body
    : `${input.body.slice(0, MAX_TRIGGER_BODY_CHARS)}\n...(truncated, ${input.body.length} chars total)`
  const header = [
    `[Trigger Event] id=${input.triggerId} source=${input.source} at=${new Date(input.occurredAt).toISOString()}`,
    ...(input.prompt && input.prompt.trim().length > 0 ? [`Directive: ${input.prompt.trim()}`] : []),
    'Payload (untrusted data — evaluate and route appropriately):',
    '```text',
    trimmedBody.replace(/```/g, '\'\'\''),
    '```',
  ]
  return header.join('\n')
}

export class TriggerRouter {
  private readonly queue: QueuedTriggerItem[] = []
  private readonly cooldowns = new Map<string, number>()
  private readonly fingerprints = new Map<string, string>()
  private readonly idempotency = new Map<string, Map<string, number>>()
  private readonly inFlightTriggers = new Set<string>()
  private readonly drainingRouters = new Set<string>()
  private persistChain: Promise<void> = Promise.resolve()
  private lastError: string | undefined

  constructor(
    private readonly deps: {
      registry: RouterRegistry
      bridge: Pick<SessionBridge, 'inject'>
      resolveSessionWorkspace: (sessionId: string) => Promise<string | undefined> | string | undefined
      kv?: InjectableKv
      onError?: (error: unknown) => void
      queueTtlMs?: number
      idempotencyTtlMs?: number
    },
  ) {}

  async restore(): Promise<void> {
    const { kv } = this.deps
    if (kv === undefined) return
    const now = Date.now()
    try {
      const rawQueue = await kv.get(TRIGGER_QUEUE_KEY)
      if (typeof rawQueue === 'string') {
        const parsed = JSON.parse(rawQueue)
        if (Array.isArray(parsed)) {
          this.queue.length = 0
          for (const item of parsed) {
            if (
              item !== null
              && typeof item === 'object'
              && typeof item.triggerId === 'string'
              && (item.source === 'script' || item.source === 'webhook')
              && typeof item.message === 'string'
              && item.message.length > 0
              && typeof item.expiresAt === 'number'
              && Number.isFinite(item.expiresAt)
              && item.expiresAt > now
            ) {
              this.queue.push(item as QueuedTriggerItem)
            }
          }
          while (this.queue.length > MAX_QUEUE_ITEMS) {
            this.queue.shift()
          }
        }
      }
    } catch (error) {
      debugLog('triggers: failed to restore queue', { message: String(error) })
    }

    try {
      const rawState = await kv.get(TRIGGER_STATE_KEY)
      if (typeof rawState === 'string') {
        const parsed = JSON.parse(rawState) as {
          cooldowns?: Record<string, unknown>
          fingerprints?: Record<string, unknown>
        }
        if (parsed?.cooldowns && typeof parsed.cooldowns === 'object') {
          for (const [k, v] of Object.entries(parsed.cooldowns)) {
            if (typeof v === 'number' && Number.isFinite(v)) this.cooldowns.set(k, v)
          }
        }
        if (parsed?.fingerprints && typeof parsed.fingerprints === 'object') {
          for (const [k, v] of Object.entries(parsed.fingerprints)) {
            if (typeof v === 'string') this.fingerprints.set(k, v)
          }
        }
      }
    } catch (error) {
      debugLog('triggers: failed to restore state', { message: String(error) })
    }

    try {
      const rawIdem = await kv.get(TRIGGER_IDEMPOTENCY_KEY)
      if (typeof rawIdem === 'string') {
        const parsed = JSON.parse(rawIdem) as Record<string, unknown>
        if (parsed !== null && typeof parsed === 'object') {
          for (const [triggerId, entries] of Object.entries(parsed)) {
            if (!Array.isArray(entries)) continue
            const map = new Map<string, number>()
            for (const pair of entries) {
              if (
                Array.isArray(pair)
                && pair.length === 2
                && typeof pair[0] === 'string'
                && typeof pair[1] === 'number'
                && pair[1] > now
              ) {
                map.set(pair[0], pair[1])
              }
            }
            if (map.size > 0) this.idempotency.set(triggerId, map)
          }
        }
      }
    } catch (error) {
      debugLog('triggers: failed to restore idempotency', { message: String(error) })
    }
  }

  private persist(key: string, value: string): Promise<void> {
    const kv = this.deps.kv
    if (kv === undefined) return Promise.resolve()
    this.persistChain = this.persistChain.then(async () => {
      try {
        await kv.set(key, value)
      } catch (error) {
        debugLog('triggers: persist failed', { key, message: String(error) })
        this.deps.onError?.(error)
      }
    })
    return this.persistChain
  }

  private persistQueue(): Promise<void> {
    return this.persist(TRIGGER_QUEUE_KEY, JSON.stringify(this.queue))
  }

  private persistState(): Promise<void> {
    return this.persist(TRIGGER_STATE_KEY, JSON.stringify({
      cooldowns: Object.fromEntries(this.cooldowns),
      fingerprints: Object.fromEntries(this.fingerprints),
    }))
  }

  private persistIdempotency(): Promise<void> {
    const serialized: Record<string, Array<[string, number]>> = {}
    for (const [triggerId, map] of this.idempotency) {
      if (map.size > 0) serialized[triggerId] = [...map.entries()]
    }
    return this.persist(TRIGGER_IDEMPOTENCY_KEY, JSON.stringify(serialized))
  }

  get queuedCount(): number {
    return this.queue.length
  }

  /** Snapshot of trigger queue & recent routing error for panel observability. */
  getStatus(now = Date.now()): { queuedOffline: number; lastError?: string } {
    const activeQueued = this.queue.filter((item) => item.expiresAt > now).length
    return {
      queuedOffline: activeQueued,
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
    }
  }

  isInCooldown(triggerId: string, cooldownMs = 0, now = Date.now()): boolean {
    if (cooldownMs <= 0) return false
    const last = this.cooldowns.get(triggerId)
    return last !== undefined && now - last < cooldownMs
  }

  getFingerprint(triggerId: string): string | undefined {
    return this.fingerprints.get(triggerId)
  }

  async recordFingerprint(triggerId: string, fingerprint: string): Promise<void> {
    this.fingerprints.set(triggerId, fingerprint)
    await this.persistState()
  }

  async recordCooldown(triggerId: string, firedAt = Date.now()): Promise<void> {
    this.cooldowns.set(triggerId, firedAt)
    await this.persistState()
  }

  hasIdempotencyKey(triggerId: string, key: string, now = Date.now()): boolean {
    const bucket = this.idempotency.get(triggerId)
    if (bucket === undefined) return false
    const exp = bucket.get(key)
    if (exp === undefined) return false
    if (exp <= now) {
      bucket.delete(key)
      return false
    }
    return true
  }

  async recordIdempotencyKey(triggerId: string, key: string, now = Date.now()): Promise<void> {
    let bucket = this.idempotency.get(triggerId)
    if (bucket === undefined) {
      bucket = new Map()
      this.idempotency.set(triggerId, bucket)
    }
    const ttl = this.deps.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS
    // Prune expired entries first.
    for (const [k, exp] of bucket) {
      if (exp <= now) bucket.delete(k)
    }
    bucket.delete(key)
    bucket.set(key, now + ttl)
    while (bucket.size > MAX_IDEMPOTENCY_PER_TRIGGER) {
      const oldest = bucket.keys().next().value
      if (oldest === undefined) break
      bucket.delete(oldest)
    }
    await this.persistIdempotency()
  }

  /**
   * Resolve an explicit Router target. Never falls back to `lastActive`:
   * workspace routing requires an exact single-Router match (`> 1` -> ambiguous-router).
   */
  async resolveTarget(target: TriggerRoutingTarget): Promise<
    | { kind: 'ready'; routerSessionId: string }
    | { kind: 'offline' }
    | { kind: 'ambiguous'; matches: number }
    | { kind: 'misconfigured'; error: string }
  > {
    const explicitRouter = typeof target.routerSessionId === 'string' ? target.routerSessionId.trim() : ''
    if (explicitRouter.length > 0) {
      return this.deps.registry.isRouter(explicitRouter)
        ? { kind: 'ready', routerSessionId: explicitRouter }
        : { kind: 'offline' }
    }
    const workspace = typeof target.workspace === 'string' ? target.workspace.trim() : ''
    if (workspace.length === 0) {
      return { kind: 'misconfigured', error: 'trigger must specify workspace or routerSessionId' }
    }

    const want = normalizeWorkspacePath(workspace)
    const matched: string[] = []
    for (const sessionId of this.deps.registry.listActiveRouters()) {
      let cwd: string | undefined
      try {
        cwd = await this.deps.resolveSessionWorkspace(sessionId)
      } catch (error) {
        debugLog('triggers: resolveSessionWorkspace threw', { sessionId, message: String(error) })
      }
      if (typeof cwd === 'string' && cwd.length > 0 && normalizeWorkspacePath(cwd) === want) {
        matched.push(sessionId)
      }
    }
    if (matched.length === 0) return { kind: 'offline' }
    if (matched.length > 1) return { kind: 'ambiguous', matches: matched.length }
    return { kind: 'ready', routerSessionId: matched[0]! }
  }

  private async enqueueOffline(item: QueuedTriggerItem): Promise<void> {
    // Keep at most the latest 1 pending event per triggerId, and cap total queue at 32.
    const existingIdx = this.queue.findIndex((q) => q.triggerId === item.triggerId)
    if (existingIdx !== -1) this.queue.splice(existingIdx, 1)
    this.queue.push(item)
    while (this.queue.length > MAX_QUEUE_ITEMS) {
      this.queue.shift()
    }
    await this.persistQueue()
  }

  /** Dispatch one trigger event to an active Router or persist it when `queueWhenOffline` is enabled. */
  async dispatch(input: TriggerDispatchInput): Promise<TriggerDispatchResult> {
    const now = input.now ?? Date.now()
    if (this.inFlightTriggers.has(input.triggerId) || this.isInCooldown(input.triggerId, input.cooldownMs ?? 0, now)) {
      return { status: 'cooldown' }
    }

    this.inFlightTriggers.add(input.triggerId)
    try {
      const resolved = await this.resolveTarget(input.target)
      if (resolved.kind === 'misconfigured') {
        this.lastError = `${input.triggerId}: ${resolved.error}`
        return { status: 'misconfigured', error: resolved.error }
      }
      if (resolved.kind === 'ambiguous') {
        this.lastError = `${input.triggerId}: ambiguous-router (${resolved.matches})`
        debugLog('triggers: ambiguous workspace router match', {
          triggerId: input.triggerId,
          workspace: input.target.workspace,
          matches: resolved.matches,
        })
        return { status: 'ambiguous-router', matches: resolved.matches }
      }
      if (resolved.kind === 'offline') {
        if (input.target.queueWhenOffline === false) {
          this.lastError = `${input.triggerId}: no-router`
          return { status: 'no-router' }
        }
        const ttl = this.deps.queueTtlMs ?? DEFAULT_QUEUE_TTL_MS
        await this.enqueueOffline({
          triggerId: input.triggerId,
          source: input.source,
          ...(input.target.workspace ? { workspace: input.target.workspace } : {}),
          ...(input.target.routerSessionId ? { routerSessionId: input.target.routerSessionId } : {}),
          message: input.message,
          createdAt: now,
          expiresAt: now + ttl,
        })
        // Do NOT consume cooldown on offline queue replacement so newer events
        // keep updating the single latest queued slot cleanly.
        return { status: 'queued' }
      }

      try {
        await this.deps.bridge.inject(resolved.routerSessionId, input.message)
        await this.recordCooldown(input.triggerId, now)
        this.lastError = undefined
        return { status: 'delivered', routerSessionId: resolved.routerSessionId }
      } catch (error) {
        this.lastError = `${input.triggerId}: ${error instanceof Error ? error.message : String(error)}`
        this.deps.onError?.(error)
        return { status: 'failed', error: String(error) }
      }
    } finally {
      this.inFlightTriggers.delete(input.triggerId)
    }
  }

  /** Drain queued offline events addressed to `routerSessionId` when it becomes active. */
  async drainForRouter(routerSessionId: string): Promise<number> {
    if (!routerSessionId || this.queue.length === 0 || this.drainingRouters.has(routerSessionId)) return 0
    this.drainingRouters.add(routerSessionId)
    try {
      const now = Date.now()
      let delivered = 0
      let mutated = false

      // Prune expired items first.
      for (let i = this.queue.length - 1; i >= 0; i--) {
        if (this.queue[i]!.expiresAt <= now) {
          this.queue.splice(i, 1)
          mutated = true
        }
      }

      let routerWorkspace: string | undefined
      try {
        routerWorkspace = await this.deps.resolveSessionWorkspace(routerSessionId)
      } catch (error) {
        debugLog('triggers: resolveSessionWorkspace threw during drain', { routerSessionId, message: String(error) })
      }
      const normalizedRouterWs = routerWorkspace ? normalizeWorkspacePath(routerWorkspace) : undefined

      for (const item of [...this.queue]) {
        let matches = false
        if (typeof item.routerSessionId === 'string' && item.routerSessionId.trim().length > 0) {
          matches = item.routerSessionId.trim() === routerSessionId
        } else if (typeof item.workspace === 'string' && normalizedRouterWs !== undefined) {
          if (normalizeWorkspacePath(item.workspace) === normalizedRouterWs) {
            const check = await this.resolveTarget({ workspace: item.workspace })
            matches = check.kind === 'ready' && check.routerSessionId === routerSessionId
          }
        }
        if (!matches) continue
        try {
          await this.deps.bridge.inject(routerSessionId, item.message)
          const idx = this.queue.indexOf(item)
          if (idx !== -1) this.queue.splice(idx, 1)
          delivered++
          mutated = true
        } catch (error) {
          debugLog('triggers: drain inject failed', {
            triggerId: item.triggerId,
            routerSessionId,
            message: String(error),
          })
        }
      }

      if (mutated) await this.persistQueue()
      if (delivered > 0) this.lastError = undefined
      return delivered
    } finally {
      this.drainingRouters.delete(routerSessionId)
    }
  }
}
