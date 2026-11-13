// The brief's illustrative code used `import { Schema } from '@deepseek-ai/schemastery'`.
// The real package (3.18.5-alpha.1) exposes Schema as a DEFAULT export only —
// there is no named export. Field names and defaults below are unchanged.
import Schema from '@deepseek-ai/schemastery'

export interface RetryConfig { baseMs: number; maxMs: number; attempts: number }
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
}

const roleMapSchema = Schema.dict(Schema.object({
  promptFragment: Schema.string().default(''),
  toolAllowList: Schema.array(Schema.string()).default([]),
  modelTier: Schema.union(['light', 'strong']).default('strong'),
})).default({ general: { promptFragment: '', toolAllowList: [], modelTier: 'strong' } })

export const Config = Schema.object({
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
})

export type { PluginConfig as RuntimeConfig }
