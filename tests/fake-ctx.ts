import { vi } from 'vitest'
import { TaskStore } from '../src/core/store.ts'
import { restoreStore } from '../src/core/store-domain.ts'
import type { InjectableKv } from '../src/core/store-domain.ts'
import type { PluginConfig } from '../src/config.ts'

export const testCfg = (over: Partial<PluginConfig> = {}): PluginConfig => ({
  maxWorkers: 3,
  routerPreset: 'dsh-agent-orchestrator-router',
  workerPreset: 'dsh-agent-orchestrator-worker',
  roleMap: { general: { promptFragment: '', toolAllowList: [], modelTier: 'strong' } },
  retry: { baseMs: 5000, maxMs: 300000, attempts: 3 },
  watchdog: { enabled: false, sweepMs: 60000, silenceMs: 900000, queueRemindMs: 1800000, noResponseMs: 300000 },
  relay: { enabled: false, delaysMs: [1000, 5000, 30000, 300000], maxAttempts: 10 },
  ...over,
})

/** A KV medium backed by a plain Map, matching `store-domain`'s shape. */
export const mapKv = (data = new Map<string, unknown>()): InjectableKv => ({
  get: (k: string) => data.get(k),
  set: (k: string, v: unknown) => { data.set(k, v); return Promise.resolve() },
})

/**
 * A fake Cordis context sufficient for `plugin.apply`: no real DSH service is
 * touched. `__listeners` / `__routerSessionId` let the tests drive the
 * `agent/created` path the plugin uses for Router-session identification and
 * tool scoping. The store medium is the caller's KV map, so a seeded snapshot
 * is restored exactly like a restart.
 */
export const makeTestCtx = (opts: {
  kv?: Map<string, unknown>
  cfg?: Partial<PluginConfig>
  presets?: Map<string, string>
  /** Stored sessions the persistence service reports (restart recovery reads these). */
  sessions?: readonly { header?: Record<string, unknown> }[]
} = {}) => {
  const cfg = testCfg(opts.cfg)
  const disposers: Array<() => unknown> = []
  const listeners = new Map<string, Array<(...args: any[]) => any>>()
  /** Options each event was registered with (see the `on` fake). */
  const listenerOptions = new Map<string, any>()
  /** Repeating callbacks registered through `ctx.setInterval`. */
  const intervals: Array<{ fn: () => void; ms: number }> = []
  /**
   * One-shot callbacks registered through `ctx.setTimeout`.
   *
   * Nothing fires on its own — the suite stays deterministic — but a test can
   * run one to exercise a retry ladder (the ReportRelay schedules its next
   * attempt here). Without it the plugin's retry path had NO integration
   * coverage at all, which is how a broken relay wiring survived.
   */
  const timeouts: Array<{ fn: () => void; ms: number; canceled: boolean }> = []
  const kv = opts.kv ?? new Map<string, unknown>()
  const restrict = vi.fn(() => () => {})
  const services = new Map<string, unknown>()
  /**
   * Per-agent scoped contexts: `agentPresets.presetForSession` names a preset
   * from the session id, and each agent's own `ctx.tools.restrict` is where the
   * plugin scopes its tools (the runtime resolves the scope from the context
   * the service is read through, so it must be the agent's, not the plugin's).
   *
   * The preset answer for `presetForSession` comes from `opts.presets` (a
   * Map of session id → preset) when supplied — that is the REAL projection
   * behaviour a preset selection commits to. The legacy prefix rule
   * (`router-*` → router preset, everything else → worker preset) only applies
   * when `presets` is omitted, which the older tests rely on.
   */
  const agentCtxs = new Map<string, {
    tools: { restrict: ReturnType<typeof vi.fn>; register: ReturnType<typeof vi.fn> }
  } & { systemPrompt?: { section: ReturnType<typeof vi.fn> } }>()
  const agentCtxFor = (sessionId: string | undefined) => {
    const id = sessionId ?? 'anonymous'
    if (!agentCtxs.has(id)) agentCtxs.set(id, { tools: { restrict: vi.fn(() => () => {}), register: vi.fn(() => () => {}) }, systemPrompt: { section: vi.fn(() => () => {}) } })
    return agentCtxs.get(id)!
  }
  const presetForSession = (session: { id?: string } | undefined): string | undefined => {
    if (session?.id === undefined) return undefined
    if (opts.presets) return opts.presets.get(session.id)
    return session.id.startsWith('router-') ? cfg.routerPreset : cfg.workerPreset
  }
  const ctx = {
    tools: {
      register: vi.fn(() => () => {}),
      restrict,
    },
    // Live-agent registry seam: `ctx.agents.get(sessionId)` resolves the Agent
    // object (and its scoped ctx) for a session id. Only sessions whose ctx was
    // actually materialised answer, so a test can reproduce the real "commit
    // arrived for a session with no live agent" case.
    agents: {
      get: (sessionId: string) =>
        sessionId && agentCtxs.has(sessionId)
          ? { session: { id: sessionId }, ctx: agentCtxFor(sessionId) }
          : undefined,
    },
    systemPrompt: { section: vi.fn(() => () => {}) },
    remote: {} as Record<string, Record<string, (...args: any[]) => any>>,
    // Minimal ReflectService stand-in: enough for cordis `Service` to register
    // and unregister itself, which is all `registerRemote`'s panel needs.
    reflect: {
      props: {} as Record<string, unknown>,
      store: {} as Record<string, unknown>,
      provide: (name: string, value: unknown) => {
        services.set(name, value)
        ctx.remote[name] = value as Record<string, (...args: any[]) => any>
        return () => { services.delete(name) }
      },
    },
    // Cordis semantics: effect runs the callback immediately and keeps its
    // return value (if a function) as the disposer.
    // Cordis runs the effect body immediately and keeps the returned disposer,
    // so the fake does the same. `runEffects` in the spec is therefore a no-op
    // re-run used only to assert that the bodies are idempotent-safe.
    effect: vi.fn((fn: any) => {
      const ret = typeof fn === 'function' ? fn() : fn
      if (typeof ret === 'function') disposers.push(ret)
      return ret
    }),
    // The third argument is recorded so the spec can assert the GLOBAL option on
    // agent-scoped events: Cordis admits a plugin-global listener to an
    // agent-scoped dispatch only when it is marked global, and that omission is
    // invisible in a fake that never applies a scope filter.
    // Cordis timer service: the Watchdog registers its sweep here. The fake
    // records the callback so a test can assert the timer was installed (and
    // never fires it, keeping the suite deterministic).
    setInterval: vi.fn((fn: () => void, ms: number) => {
      intervals.push({ fn, ms })
      return () => {}
    }),
    setTimeout: vi.fn((fn: () => void, ms: number) => {
      const entry = { fn, ms, canceled: false }
      timeouts.push(entry)
      return () => { entry.canceled = true }
    }),
    on: vi.fn((event: string, fn: any, options?: any) => {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event)!.push(fn)
      listenerOptions.set(event, options)
      return () => {}
    }),
    emit: vi.fn((event: string, ...args: any[]) => {
      for (const fn of listeners.get(event) ?? []) fn(...args)
    }),
    get: vi.fn((name: string) => {
      if (name === 'workingDirectory') return { defaultDirectory: process.cwd() }
      return undefined
    }),
    agentPresets: {
      presetForSession,
      agentCtxFor,
    },
    // Minimal `sessionController` stand-in: the Fast Path wiring delivers into
    // a Worker session through the real SessionBridge, so the fake must answer
    // `prompt` (and `create`, for a launch) like the Host does.
    sessionController: {
      create: vi.fn(async (request: any) => ({ sessionId: `sess-${request.agentPreset ?? 'x'}` })),
      prompt: vi.fn(async (_request: any, _signal: AbortSignal) => ({ accepted: true })),
      cancel: vi.fn(() => ({ accepted: true })),
    },
    // Restart recovery lists stored sessions to relink a Task whose assignment
    // lost its worker-session id.
    sessionPersistence: {
      list: vi.fn(async () => opts.sessions ?? []),
    },
    // Test-only seams: read by the spec, never by the plugin.
    __kv: kv,
    __listeners: listeners,
    /** The live runtime, filled in by the spec after `apply`. */
    __runtime: undefined as undefined | {
      routerSessionId: string
      selectedTaskId: string | undefined
      /** Every live Router (multi-router assertions). */
      routerRegistry: { isRouter: (id: string) => boolean; hasActiveRouter: () => boolean }
      /** The single writer for Task lifecycle changes. */
      coordinator: { accept: unknown; attach: unknown; report: unknown; stop: unknown }
      store: TaskStore
      /** Exposed so a test can assert the Watchdog was installed/enabled. */
      watchdog: { enabled: boolean; touch: (sessionId: string, at?: number) => void }
      /** Task id → the directory the manager created for it. */
      workDirs: Map<string, string>
      /** Exposed so a test can assert deferred notifications were queued/flushed. */
      relay: {
        pendingCount: number
        flushPending: () => void
        submit: (taskId: string, report: unknown) => Promise<void>
      }
    },
    __disposers: disposers,
    __services: services,
  }
  return {
    ctx: ctx as any,
    dispose: () => { for (const d of disposers) d() },
    tools: ctx.tools,
    restrict,
    listeners,
    listenerOptions,
    intervals,
    timeouts,
    kv,
    services,
    agentCtxFor,
    /** Read the live runtime the plugin built (Router session, selection). */
    runtime: () => ctx.__runtime,
  }
}

/** Build a store over a Map-backed KV, preloaded from an existing store. */
export const seedStore = async (source: TaskStore): Promise<Map<string, unknown>> => {
  const kv = new Map<string, unknown>()
  kv.set('tasks-v1', JSON.stringify({
    tasks: source.listTasks(),
    dispositions: source.listDispositions(),
  }))
  const store = await restoreStore({} as never, mapKv(kv))
  expectLoaded(store, source.listTasks().length)
  return kv
}

/** The persisted state of a Map-backed KV, parsed. */
export const persisted = (kv: Map<string, unknown>): { tasks: any[]; dispositions: any[] } =>
  JSON.parse(String(kv.get('tasks-v1')))

const expectLoaded = (store: TaskStore, count: number): void => {
  if (store.listTasks().length !== count) {
    throw new Error(`seedStore: expected ${count} tasks, restored ${store.listTasks().length}`)
  }
}
