/**
 * System prompt sections and the Worker assignment text.
 *
 * The router/worker prose lives in `prompts/router.md` / `prompts/worker.md` and
 * is read from disk at import time, so the text can be edited without touching
 * code. The path is resolved by walking upward from this module's own directory
 * until a folder containing `prompts/router.md` is found, which works for the
 * dev tree (src/host/ → pkg root) AND the built layout (lib/ → pkg root) as
 * well as any deeper nesting tsdown might introduce. `prompts/` is shipped via
 * package.json `files` (added by the controller in ffa3ed1), so packaged
 * installs find it too; a missing file raises an error naming every path tried.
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
import type { RoleConfig, PluginConfig, ReviewConfig } from '../config.ts'
import type { Task } from '../types.ts'

/** Prompt file names — the single list callers and tests must stay in sync with. */
export const PROMPT_FILES = { router: 'router.md', worker: 'worker.md', reviewer: 'reviewer.md' } as const

/**
 * Resolve prompts/<name> by walking upward from `baseDir` (default: this
 * module's own directory) until a folder containing `prompts/<name>` is found.
 * This survives the dev tree (src/host/ → pkg root), the built layout
 * (lib/ → pkg root), and any deeper nesting; a miss raises an error naming
 * every path tried. Exported for tests: pass `baseDir` to simulate layouts.
 */
export const loadPromptFile = (name: string, baseDir?: string): string => {
  const here = baseDir ?? dirname(fileURLToPath(import.meta.url))
  let dir = here
  const tried: string[] = []
  for (;;) {
    const candidate = join(dir, 'prompts', name)
    tried.push(candidate)
    try {
      return readFileSync(candidate, 'utf-8')
    } catch (error) {
      const parent = dirname(dir)
      if (parent === dir) {
        throw new Error(
          `dsh-agent-orchestrator: cannot load prompts/${name}. Paths tried:\n${tried.map((p) => `  - ${p}`).join('\n')}`,
          { cause: error },
        )
      }
      dir = parent
    }
  }
}

const ROUTER_TEXT = loadPromptFile(PROMPT_FILES.router)
const WORKER_TEXT = loadPromptFile(PROMPT_FILES.worker)
const REVIEWER_TEXT = loadPromptFile(PROMPT_FILES.reviewer)

/** Register the router/worker prompt sections; returns the disposer. */
/** A minimal system-prompt registrar; works on the plugin ctx AND an agent ctx. */
type SectionCtx = { systemPrompt?: { section?: (s: unknown) => unknown } }

/** Register ONLY the Router prompt section; returns the disposer. */
export function registerRouterPrompt(scope: SectionCtx): () => void {
  // The method MUST be called on the service object, never through a detached
  // reference: `SystemPrompt.section` reads `this.layers` / `this.retirementOrder`,
  // so `const fn = scope.systemPrompt.section; fn(...)` throws
  // "Cannot read properties of undefined (reading 'retirementOrder')" and the
  // section is never registered (the real-session failure this fixes).
  const prompt = scope.systemPrompt
  if (typeof prompt?.section !== 'function') return () => {}
  const dispose = prompt.section({ name: 'dsh-router', order: 10, text: ROUTER_TEXT })
  return typeof dispose === 'function' ? dispose as () => void : () => {}
}

const formatRoleText = (roleMap: PluginConfig['roleMap']): string =>
  Object.entries(roleMap ?? {})
    .filter(([, role]) => typeof role?.promptFragment === 'string' && role.promptFragment.trim().length > 0)
    .map(([type, role]) => `- **${type}**: ${role.promptFragment}`)
    .join('\n')

/** Register ONLY the Worker prompt section (with role fragments); returns the disposer. */
export function registerWorkerPrompt(scope: SectionCtx, cfg: PluginConfig): () => void {
  // Same this-binding rule as registerRouterPrompt: call on the service object.
  const prompt = scope.systemPrompt
  if (typeof prompt?.section !== 'function') return () => {}
  const roleText = formatRoleText(cfg.roleMap)
  const workerText = roleText.length > 0 ? `${WORKER_TEXT}\n\n## 各类型任务的角色片段\n\n${roleText}\n` : WORKER_TEXT
  const dispose = prompt.section({ name: 'dsh-worker', order: 11, text: workerText })
  return typeof dispose === 'function' ? dispose as () => void : () => {}
}

/** Register ONLY the read-only Reviewer prompt section (with declared read-only roots); returns the disposer. */
export function registerReviewerPrompt(
  scope: SectionCtx,
  cfg: PluginConfig,
  roots?: { taskId?: string; taskDir?: string; workspaceRoot?: string },
): () => void {
  const prompt = scope.systemPrompt
  if (typeof prompt?.section !== 'function') return () => {}
  const extra: string[] = []
  if (roots?.workspaceRoot || roots?.taskDir || roots?.taskId) {
    extra.push(
      '## 当前终审只读根目录',
      '',
      ...(roots.workspaceRoot ? [`- 工作区根目录（只读）：\`${roots.workspaceRoot}\``] : []),
      ...(roots.taskDir
        ? [`- 任务产物目录（只读）：\`${roots.taskDir}\``]
        : roots.taskId ? [`- 任务产物目录（只读）：\`tasks/${roots.taskId}/\``] : []),
    )
  }
  const fragment = cfg.review?.promptFragment?.trim() ?? ''
  if (fragment.length > 0) {
    extra.push('', '## 审阅补充要求', '', fragment)
  }
  const text = extra.length > 0 ? `${REVIEWER_TEXT}\n${extra.join('\n')}\n` : REVIEWER_TEXT
  const dispose = prompt.section({ name: 'dsh-reviewer', order: 12, text })
  return typeof dispose === 'function' ? dispose as () => void : () => {}
}

/**
 * Legacy combined registration (plugin-global). Deprecated: registers BOTH
 * sections on the plugin ctx, so every Agent sees both the Router and the
 * Worker instructions — the semantic conflict that makes a Router produce code
 * instead of routing. Kept for API compatibility; new code must use the
 * per-preset functions on the agent's own ctx.
 */
export function registerPrompts(ctx: Context, cfg: PluginConfig): () => void {
  const prompt = (ctx as unknown as SectionCtx | undefined)?.systemPrompt
  if (typeof prompt?.section !== 'function') return () => {}
  const roleText = formatRoleText(cfg.roleMap)
  const workerText = roleText.length > 0 ? `${WORKER_TEXT}\n\n## 各类型任务的角色片段\n\n${roleText}\n` : WORKER_TEXT
  const disposeRouter = prompt.section({ name: 'dsh-router', order: 10, text: ROUTER_TEXT })
  const disposeWorker = prompt.section({ name: 'dsh-worker', order: 11, text: workerText })
  return () => {
    if (typeof disposeRouter === 'function') (disposeRouter as () => void)()
    if (typeof disposeWorker === 'function') (disposeWorker as () => void)()
  }
}

/**
 * Compose the Worker's opening message: the original request verbatim, its
 * source reference, task metadata and the role fragment. Deliberately NOTHING
 * else — no plan, no acceptance or test checklist, no rewritten requirement.
 */
/**
 * Render the assignment a Worker receives.
 *
 * @param task - the Task being handed over.
 * @param role - the type's role config, if any.
 * @param workDir - the Task's own directory. The Worker session's cwd is the
 *   WORKSPACE root (so it is listed in the same sidebar group as the Router and
 *   its transcript and approval UI stay reachable), so the per-task directory is
 *   no longer the implicit working directory: it has to be stated, or the
 *   isolation it exists for evaporates.
 * @returns the assignment text.
 */
export function buildAssignment(
  task: Task,
  role: RoleConfig | undefined,
  workDir?: string,
): string {
  const lines: string[] = ['# 任务交接', '']
  // The work directory comes FIRST and is mandatory: the session's cwd is the
  // workspace root, so a relative path resolves to the root and two Workers
  // collide there. A trailing hint was not enough — a live run wrote
  // `smoke19.txt` into the workspace root despite it.
  if (workDir !== undefined) {
    lines.push(
      '## 工作目录（必须遵守）',
      '',
      `本任务的工作目录是：\`${workDir}\``,
      '',
      '- 所有文件读写都必须使用该目录内的**绝对路径**。',
      '- 会话的当前目录是工作区根目录，因此**相对路径会落到错误的位置**。',
      '- 不要在工作区根目录或其他任务目录创建、覆盖或删除文件；',
      '  只有原始请求明确给出别的路径时才例外。',
      '',
    )
  }
  lines.push(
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
  )
  if (workDir !== undefined) {
    lines.push(
      '',
      '## 工作目录（再强调一次）',
      '',
      `新建或修改的文件一律放在 \`${workDir}\` 下，使用绝对路径。`,
    )
  }
  if (role && role.promptFragment.trim().length > 0) {
    lines.push('', '## 角色配置', '', role.promptFragment)
  }
  return `${lines.join('\n')}\n`
}

/**
 * Render the initial assignment message injected into an independent read-only
 * Reviewer session.
 */
export function buildReviewAssignment(
  task: Task,
  taskDir: string,
  workspaceRoot: string,
  reviewCfg?: ReviewConfig,
): string {
  const report = task.latestReport
  const lines: string[] = [
    '# 独立终审任务',
    '',
    '你是独立只读终审 Reviewer。请根据原始请求与主 Worker 交付报告，亲自检查工作区与任务目录中的文件后，调用 `review_report` 提交结论。',
    '',
    '## 只读检查根目录',
    '',
    `- 工作区根目录（session cwd，只读）：\`${workspaceRoot}\``,
    `- 任务目录（只读）：\`${taskDir}\``,
    '',
    '## 原始请求',
    '',
    task.source.text,
    '',
    '## 任务元信息',
    '',
    `- Task ID: ${task.id}`,
    `- 类型: ${task.type}`,
    `- 来源引用: ${task.source.ref}`,
  ]
  if (report !== undefined) {
    lines.push('', '## 主 Worker 汇报结论（待你核验）', '')
    if (report.headline) lines.push(`- 一句话结论: ${report.headline}`)
    if (report.align?.goal) lines.push(`- 目标: ${report.align.goal}`)
    if (report.align?.status) lines.push(`- 现状: ${report.align.status}`)
    if (report.align?.approach && report.align.approach.length > 0) {
      lines.push(`- 做法: ${report.align.approach.join('；')}`)
    }
    if (report.align?.verification) lines.push(`- 验证: ${report.align.verification}`)
    lines.push(`- 完整摘要: ${report.summary}`)
  }
  const fragment = reviewCfg?.promptFragment?.trim() ?? ''
  if (fragment.length > 0) {
    lines.push('', '## 审阅重点', '', fragment)
  }
  lines.push(
    '',
    '请勿修改任何文件，也不要调用 `worker_report`；核验完成后调用 `review_report` 提交 `passed` 或 `issues`。',
  )
  return `${lines.join('\n')}\n`
}