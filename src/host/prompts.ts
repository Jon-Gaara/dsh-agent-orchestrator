/**
 * System prompt sections and the Worker assignment text.
 *
 * The router/worker prose lives in `prompts/router.md` / `prompts/worker.md` and
 * is read from disk at import time, so the text can be edited without touching
 * code. The path is resolved relative to this module's own location, which works
 * both for the dev tree (src/ → ../prompts/) and for the bundled output
 * (lib/ → ../prompts/), because tsdown keeps `lib/` as a sibling of `prompts/`
 * inside the package root. `prompts/` is shipped via package.json `files`.
 *
 * Rules carried here (spec §9.3, prototype prompts/orchestrator.md + dispatch.md):
 * - Router: 只评估与路由 / 不扩写需求 / 不调查技术细节 / 报告自己到达 /
 *   叫停优先 / attach 必须指向既有任务 / 有结果才回复用户 / 终态前结构化报告.
 * - Worker: 自行推导需求 / 不与用户直接对话 / 结构化汇报 (worker_report) /
 *   waiting 必须带 attention / 超范围用 worker_handback 交回 / 上下文隔离.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { RoleConfig, PluginConfig } from '../config.ts'
import type { Task } from '../types.ts'

/** Resolve a prompts/*.md file next to the package root (dev: src/, built: lib/). */
const loadPromptFile = (name: string): string => {
  const here = dirname(fileURLToPath(import.meta.url))
  return readFileSync(join(here, '..', '..', 'prompts', name), 'utf-8')
}

const ROUTER_TEXT = loadPromptFile('router.md')
const WORKER_TEXT = loadPromptFile('worker.md')

/** Register the router/worker prompt sections; returns the disposer. */
export function registerPrompts(ctx: Context, cfg: PluginConfig): () => void {
  const roleText = Object.entries(cfg.roleMap)
    .filter(([, role]) => role.promptFragment.trim().length > 0)
    .map(([type, role]) => `- **${type}**: ${role.promptFragment}`)
    .join('\n')
  const workerText = roleText.length > 0 ? `${WORKER_TEXT}\n\n## 各类型任务的角色片段\n\n${roleText}\n` : WORKER_TEXT
  const disposeRouter = ctx.systemPrompt.section({ name: 'dsh-router', order: 10, text: ROUTER_TEXT })
  const disposeWorker = ctx.systemPrompt.section({ name: 'dsh-worker', order: 11, text: workerText })
  return () => {
    disposeRouter()
    disposeWorker()
  }
}

/**
 * Compose the Worker's opening message: the original request verbatim, its
 * source reference, task metadata and the role fragment. Deliberately NOTHING
 * else — no plan, no acceptance or test checklist, no rewritten requirement.
 */
export function buildAssignment(task: Task, role: RoleConfig | undefined): string {
  const lines = [
    '# 任务交接',
    '',
    '以下内容只含原始请求、来源引用与任务元信息。请按原始请求执行，不要自行扩充范围。',
    '',
    '## 原始请求',
    '',
    task.source.text,
    '',
    '## 来源引用',
    '',
    task.source.ref,
    '',
    '## 任务元信息',
    '',
    `- Task ID: ${task.id}`,
    `- 类型: ${task.type}`,
    ...(task.routingNote ? [`- 路由备注: ${task.routingNote}`] : []),
    `- 创建时间: ${new Date(task.createdAt).toISOString()}`,
  ]
  if (role && role.promptFragment.trim().length > 0) {
    lines.push('', '## 角色配置', '', role.promptFragment)
  }
  return `${lines.join('\n')}\n`
}
