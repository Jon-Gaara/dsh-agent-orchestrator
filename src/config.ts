// The brief's illustrative code used `import { Schema } from '@deepseek-ai/schemastery'`.
// The real package (3.18.5-alpha.1) exposes Schema as a DEFAULT export only —
// there is no named export. Field names and defaults below are unchanged.
import Schema from '@deepseek-ai/schemastery'

export interface RetryConfig { baseMs: number; maxMs: number; attempts: number }
/**
 * Watchdog settings.
 *
 * `silenceMs` is measured against the Worker's own `session/event` stream, so a
 * streaming reply never counts as silence; `queueRemindMs` only ever produces
 * one reminder per Task.
 */
export interface WatchdogSettings {
  enabled: boolean
  sweepMs: number
  silenceMs: number
  queueRemindMs: number
  /**
   * Window for a Task that owns a Worker session but has NEVER produced an
   * event since it was revived (a Fast Path / attach delivery went in and
   * nothing came back). Much shorter than `silenceMs`: silence means "it was
   * working and stopped", while this means "it never started".
   */
  noResponseMs: number
}
/**
 * Report delivery retry.
 *
 * A report is durable the moment it is submitted; the NOTIFICATION can fail
 * (Router session not identified yet, or a throwing injection). These settings
 * decide how patiently it is retried before being abandoned.
 */
export interface RelaySettings {
  enabled: boolean
  delaysMs: number[]
  maxAttempts: number
}
export interface RoleConfig {
  promptFragment: string
  /**
   * Global tools this task type may see, intersected with the preset mask.
   * Empty means "no per-type restriction".
   */
  toolAllowList: string[]
  /**
   * Which configured model tier this task type selects.
   *
   * A tier only does something when {@link PluginConfig.modelTiers} maps it to a
   * real `{ provider, model }` selection: the Host has no abstract "tier" model
   * concept, so the plugin cannot guess one. Without a mapping the Worker uses
   * the preset's default model.
   */
  modelTier: string
}

/**
 * One concrete model a tier maps to.
 *
 * Mirrors `sessionController.selectModel` / DSH's `ModelSelection`:
 * `provider` and `model` identify the model, `reasoningEffort` is optional.
 */
export interface ModelTierConfig {
  provider: string
  model: string
  reasoningEffort?: string
}

export type JournalEventKind = 'terminal' | 'decision' | 'approval'

export interface JournalConfig {
  enabled: boolean
  dir: string
  filePattern?: string
  recordEvents?: JournalEventKind[]
}

export type ReviewSlotPolicy = 'queue' | 'skip-if-busy'

export interface ReviewConfig {
  autoForTypes?: string[]
  modelTier?: string
  requireHeterogeneous?: boolean
  toolAllowList?: string[]
  promptFragment?: string
  slotPolicy?: ReviewSlotPolicy
  /** Maximum runtime (ms) before a running review is cancelled and its slot released. Default 1_800_000 (30 min). */
  timeoutMs?: number
}

export interface TriggerRoutingTarget {
  /** Workspace path whose active Router receives events (must match exactly 1 active Router). */
  workspace?: string
  /** Explicit target Router session id (overrides workspace ambiguity). */
  routerSessionId?: string
  /** Queue trigger events in storageDomain while the target Router is offline (default true). */
  queueWhenOffline?: boolean
}

export interface ScriptTriggerConfig extends TriggerRoutingTarget {
  id: string
  /** Poll interval in ms (mutually exclusive with cron). */
  intervalMs?: number
  /** 5-field cron expression in local time (mutually exclusive with intervalMs). */
  cron?: string
  /** Static executable name or path (never shell-interpreted). */
  command: string
  /** Static CLI argument array (no untrusted dynamic strings). */
  args?: string[]
  /** Working directory for subprocess execution (defaults to workspace or process cwd). */
  cwd?: string
  /** Subprocess timeout in ms (default 30_000). */
  timeoutMs?: number
  /** Cooldown window in ms after a fired delivery (default 0). */
  cooldownMs?: number
  /** Optional guidance prepended to the trigger event injected into Router. */
  prompt?: string
}

export interface WebhookTriggerConfig extends TriggerRoutingTarget {
  id: string
  enabled?: boolean
  cooldownMs?: number
  prompt?: string
}

export interface WebhookConfig {
  enabled?: boolean
  /** Shared secret for X-Signature-256 HMAC verification (fail-closed when absent). */
  secret?: string
  /** Explicit opt-in to also accept Authorization: Bearer <secret> alongside X-Timestamp/X-Idempotency-Key. */
  allowBearer?: boolean
  /** Max payload size in bytes (default 65_536). */
  maxBodyBytes?: number
  /** Replay window for X-Timestamp in ms (default 300_000 = 5 min). */
  timestampToleranceMs?: number
  /** Max requests accepted per minute across the webhook endpoint (default 60). */
  rateLimitPerMin?: number
  /** Whitelisted trigger definitions reachable via POST /api/dsh-agent-orchestrator/trigger. */
  triggers?: WebhookTriggerConfig[]
}

export interface TriggersConfig {
  scripts?: ScriptTriggerConfig[]
  webhook?: WebhookConfig
}

export interface QuietConfig {
  /** Initial Focus/Quiet mode state on first boot (default false). */
  defaultEnabled?: boolean
  /** Persist Focus/Quiet toggle across restarts in storageDomain (default true). */
  persistState?: boolean
  /** Automatic digest interval in ms while Quiet mode is active (default 1_800_000 = 30 min; 0 disables timer). */
  digestIntervalMs?: number
}

export interface EvolutionBudgetsConfig {
  routerMaxRules?: number
  routerMaxChars?: number
  workerMaxRules?: number
  workerMaxChars?: number
  reviewerMaxRules?: number
  reviewerMaxChars?: number
}

export interface EvolutionConfig {
  /** Enable async RSI reflection and dynamic policy injection (default false). */
  enabled?: boolean
  /** Collect 0-token objective outcomes and L2 tuning stats (default true). */
  collectMetrics?: boolean
  /** 'human-approve' requires panel approval for all policies; 'auto-canary' enters canary for worker/reviewer only (router always requires approval). */
  approvalMode?: 'human-approve' | 'auto-canary'
  /** Optional modelTier key in `modelTiers` used for isolated Evolver sessions. */
  modelTier?: string
  /** Failure/issues cluster count per (workspace, taskType) to trigger reflection (default 2). */
  failureTriggerCount?: number
  /** Periodic reflection trigger after N newly completed tasks (default 10). */
  periodicTriggerTasks?: number
  /** Minimum cooldown between automatic reflection runs in ms (default 3_600_000 = 1h). */
  cooldownMs?: number
  /** Maximum runtime of one Evolver session before timeout cancel (default 300_000 = 5m). */
  timeoutMs?: number
  /** Slot sharing policy (default 'skip-if-busy' so reflection never starves tasks). */
  slotPolicy?: 'skip-if-busy' | 'queue'
  /** Deterministic canary rollout percentage 1..100 (default 25). */
  canaryPercent?: number
  /** Minimum attributed outcomes before auto-promote or auto-rollback (default 6). */
  minCanarySamples?: number
  /** Pass-rate drop below baseline that triggers automatic rollback (default 0.15). */
  rollbackDropThreshold?: number
  /** Rework window after `ready` in ms (default 900_000 = 15m). */
  reworkWindowMs?: number
  /** Hard prompt injection caps per role. */
  budgets?: EvolutionBudgetsConfig
}

export interface PluginConfig {
  maxWorkers: number
  routerPreset: string
  workerPreset: string
  roleMap: Record<string, RoleConfig>
  /**
   * Maps `roleMap[*].modelTier` values to concrete DSH model selections.
   *
   * Empty (the default) leaves `modelTier` inert. A configured tier is applied
   * with `sessionController.selectModel` when a Worker Session is created.
   */
  modelTiers?: Record<string, ModelTierConfig>
  /**
   * Optional model tier (key in `modelTiers`) to apply automatically to newly
   * created Router sessions that have no recorded model selection yet.
   */
  routerModelTier?: string
  /**
   * Automatically archive associated Worker (and review) sessions in DSH's
   * workspace registry when a finished task is removed/pruned from the panel.
   * Default `true`.
   */
  archiveOnRemove?: boolean
  retry: RetryConfig
  watchdog: WatchdogSettings
  relay: RelaySettings
  journal?: JournalConfig
  review?: ReviewConfig
  triggers?: TriggersConfig
  quiet?: QuietConfig
  evolution?: EvolutionConfig
}

const roleMapSchema = Schema.dict(Schema.object({
  promptFragment: Schema.string().default(''),
  toolAllowList: Schema.array(Schema.string()).default([]),
  modelTier: Schema.string().default('strong'),
})).default({ general: { promptFragment: '', toolAllowList: [], modelTier: 'strong' } })

const MAX_NODE_TIMER_MS = 2_147_483_647

const DEFAULT_WEBHOOK_CONFIG: Required<WebhookConfig> = {
  enabled: false,
  secret: '',
  allowBearer: false,
  maxBodyBytes: 65_536,
  timestampToleranceMs: 300_000,
  rateLimitPerMin: 60,
  triggers: [],
}

const configSchema = Schema.object({
  maxWorkers: Schema.number().min(1).max(16).default(3),
  routerPreset: Schema.string().default('dsh-agent-orchestrator-router'),
  workerPreset: Schema.string().default('dsh-agent-orchestrator-worker'),
  roleMap: roleMapSchema,
  modelTiers: Schema.dict(Schema.object({
    provider: Schema.string().required(),
    model: Schema.string().required(),
    reasoningEffort: Schema.string(),
  })).default({}),
  routerModelTier: Schema.string(),
  archiveOnRemove: Schema.boolean().default(true),
  retry: Schema.object({
    baseMs: Schema.number().default(5000),
    maxMs: Schema.number().default(300000),
    attempts: Schema.number().default(3),
  }).default({ baseMs: 5000, maxMs: 300000, attempts: 3 }),
  // A silent Worker holds a slot until someone notices; the sweep is the
  // someone. 60 s is frequent enough to free the pool quickly and cheap enough
  // to ignore.
  watchdog: Schema.object({
    enabled: Schema.boolean().default(true),
    sweepMs: Schema.number().min(1000).max(MAX_NODE_TIMER_MS).default(60000),
    silenceMs: Schema.number().min(60000).default(900000),
    queueRemindMs: Schema.number().min(60000).default(1800000),
    noResponseMs: Schema.number().min(30000).default(300000),
  }).default({
    enabled: true,
    sweepMs: 60000,
    silenceMs: 900000,
    queueRemindMs: 1800000,
    noResponseMs: 300000,
  }),
  // 1 s, 5 s, 30 s, then every 5 min; ten attempts before giving up. Long
  // enough to outlast a Router restart, short enough to stop writing a dead
  // notification forever.
  relay: Schema.object({
    enabled: Schema.boolean().default(true),
    delaysMs: Schema.array(Schema.number()).default([1000, 5000, 30000, 300000]),
    maxAttempts: Schema.number().min(1).default(10),
  }).default({ enabled: true, delaysMs: [1000, 5000, 30000, 300000], maxAttempts: 10 }),
  journal: Schema.object({
    enabled: Schema.boolean().default(false),
    dir: Schema.string().default(''),
    filePattern: Schema.string().default('dsh-orchestrator-YYYY-MM-DD.md'),
    recordEvents: Schema.array(Schema.union(['terminal', 'decision', 'approval'])).default(['terminal', 'decision']),
  }).default({
    enabled: false,
    dir: '',
    filePattern: 'dsh-orchestrator-YYYY-MM-DD.md',
    recordEvents: ['terminal', 'decision'],
  }),
  review: Schema.object({
    autoForTypes: Schema.array(Schema.string()).default([]),
    modelTier: Schema.string(),
    requireHeterogeneous: Schema.boolean().default(true),
    toolAllowList: Schema.array(Schema.string()).default(['read', 'glob', 'grep', 'read_image']),
    promptFragment: Schema.string().default(''),
    slotPolicy: Schema.union(['queue', 'skip-if-busy']).default('queue'),
    timeoutMs: Schema.number().min(1000).max(MAX_NODE_TIMER_MS).default(1_800_000),
  }).default({
    autoForTypes: [],
    requireHeterogeneous: true,
    toolAllowList: ['read', 'glob', 'grep', 'read_image'],
    promptFragment: '',
    slotPolicy: 'queue',
    timeoutMs: 1_800_000,
  }),
  triggers: Schema.object({
    scripts: Schema.array(Schema.object({
      id: Schema.string().required(),
      intervalMs: Schema.number().min(1000).max(MAX_NODE_TIMER_MS),
      cron: Schema.string(),
      command: Schema.string().required(),
      args: Schema.array(Schema.string()).default([]),
      cwd: Schema.string(),
      timeoutMs: Schema.number().min(500).max(MAX_NODE_TIMER_MS).default(30_000),
      cooldownMs: Schema.number().min(0).default(0),
      workspace: Schema.string(),
      routerSessionId: Schema.string(),
      queueWhenOffline: Schema.boolean().default(true),
      prompt: Schema.string(),
    })).default([]),
    webhook: Schema.object({
      enabled: Schema.boolean().default(false),
      secret: Schema.string().default(''),
      allowBearer: Schema.boolean().default(false),
      maxBodyBytes: Schema.number().min(1024).max(1_048_576).default(65_536),
      timestampToleranceMs: Schema.number().min(1000).default(300_000),
      rateLimitPerMin: Schema.number().min(1).default(60),
      triggers: Schema.array(Schema.object({
        id: Schema.string().required(),
        enabled: Schema.boolean().default(true),
        workspace: Schema.string(),
        routerSessionId: Schema.string(),
        queueWhenOffline: Schema.boolean().default(true),
        cooldownMs: Schema.number().min(0).default(0),
        prompt: Schema.string(),
      })).default([]),
    }).default(DEFAULT_WEBHOOK_CONFIG),
  }).default({
    scripts: [],
    webhook: DEFAULT_WEBHOOK_CONFIG,
  }),
  quiet: Schema.object({
    defaultEnabled: Schema.boolean().default(false),
    persistState: Schema.boolean().default(true),
    digestIntervalMs: Schema.number().min(0).max(MAX_NODE_TIMER_MS).default(1_800_000),
  }).default({
    defaultEnabled: false,
    persistState: true,
    digestIntervalMs: 1_800_000,
  }),
  evolution: Schema.object({
    enabled: Schema.boolean().default(false),
    collectMetrics: Schema.boolean().default(true),
    approvalMode: Schema.union(['human-approve', 'auto-canary']).default('human-approve'),
    modelTier: Schema.string(),
    failureTriggerCount: Schema.number().min(1).max(20).default(2),
    periodicTriggerTasks: Schema.number().min(0).max(500).default(10),
    cooldownMs: Schema.number().min(0).max(MAX_NODE_TIMER_MS).default(3_600_000),
    timeoutMs: Schema.number().min(1000).max(MAX_NODE_TIMER_MS).default(300_000),
    slotPolicy: Schema.union(['skip-if-busy', 'queue']).default('skip-if-busy'),
    canaryPercent: Schema.number().min(1).max(100).default(25),
    minCanarySamples: Schema.number().min(1).max(100).default(6),
    rollbackDropThreshold: Schema.number().min(0.01).max(1).default(0.15),
    reworkWindowMs: Schema.number().min(0).max(MAX_NODE_TIMER_MS).default(900_000),
    budgets: Schema.object({
      routerMaxRules: Schema.number().min(1).max(20).default(5),
      routerMaxChars: Schema.number().min(100).max(4000).default(600),
      workerMaxRules: Schema.number().min(1).max(20).default(3),
      workerMaxChars: Schema.number().min(100).max(4000).default(500),
      reviewerMaxRules: Schema.number().min(1).max(20).default(3),
      reviewerMaxChars: Schema.number().min(100).max(4000).default(400),
    }).default({
      routerMaxRules: 5,
      routerMaxChars: 600,
      workerMaxRules: 3,
      workerMaxChars: 500,
      reviewerMaxRules: 3,
      reviewerMaxChars: 400,
    }),
  }).default({
    enabled: false,
    collectMetrics: true,
    approvalMode: 'human-approve',
    failureTriggerCount: 2,
    periodicTriggerTasks: 10,
    cooldownMs: 3_600_000,
    timeoutMs: 300_000,
    slotPolicy: 'skip-if-busy',
    canaryPercent: 25,
    minCanarySamples: 6,
    rollbackDropThreshold: 0.15,
    reworkWindowMs: 900_000,
    budgets: {
      routerMaxRules: 5,
      routerMaxChars: 600,
      workerMaxRules: 3,
      workerMaxChars: 500,
      reviewerMaxRules: 3,
      reviewerMaxChars: 400,
    },
  }),
})

// The annotation is deliberate: `Schema.object()` returns
// `Schema<ObjectS<X>, ObjectT<X>>`, whose inferred type intersects cosmokit's
// `Dict`. `cosmokit` is a transitive dependency of schemastery, not a direct
// one, so emitting the inferred type in the generated `.d.ts` fails the
// build with TS2883 ("The inferred type of 'Config' cannot be named without
// a reference to 'Dict' … not portable"). Annotating the exported const with
// an explicit `Schema<...>` type keeps the emitted declaration portable while
// preserving the full schema object the DSH Cordis loader expects (callable,
// with `meta`/`dict`/etc. — the loader reads `Config.validate(...)` internally).
export const Config: Schemastery<Partial<PluginConfig>, PluginConfig> = configSchema

export type { PluginConfig as RuntimeConfig }
