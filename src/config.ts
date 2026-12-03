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
}
export interface RoleConfig {
  promptFragment: string
  toolAllowList: string[]
  modelTier: 'light' | 'strong'
}
export interface PluginConfig {
  maxWorkers: number
  routerPreset: string
  workerPreset: string
  roleMap: Record<string, RoleConfig>
  assessmentTimeoutMs: number
  retry: RetryConfig
  watchdog: WatchdogSettings
}

const roleMapSchema = Schema.dict(Schema.object({
  promptFragment: Schema.string().default(''),
  toolAllowList: Schema.array(Schema.string()).default([]),
  modelTier: Schema.union(['light', 'strong']).default('strong'),
})).default({ general: { promptFragment: '', toolAllowList: [], modelTier: 'strong' } })

const configSchema = Schema.object({
  maxWorkers: Schema.number().min(1).max(16).default(3),
  routerPreset: Schema.string().default('dsh-router-worker-router'),
  workerPreset: Schema.string().default('dsh-router-worker-worker'),
  roleMap: roleMapSchema,
  assessmentTimeoutMs: Schema.number().default(120000),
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
    sweepMs: Schema.number().min(1000).default(60000),
    silenceMs: Schema.number().min(60000).default(900000),
    queueRemindMs: Schema.number().min(60000).default(1800000),
  }).default({ enabled: true, sweepMs: 60000, silenceMs: 900000, queueRemindMs: 1800000 }),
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