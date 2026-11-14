/**
 * System prompt sections and the Worker assignment text.
 *
 * MINIMAL STUB (Task 8): one section named `dsh-router-worker` with empty text,
 * and `buildAssignment` returning only the original request text. Task 9
 * replaces the bodies (two non-empty sections carrying the hard constraints;
 * assignment carrying `source.ref` and `role.promptFragment`) without changing
 * these signatures.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { RoleConfig, PluginConfig } from '../config.ts'
import type { Task } from '../types.ts'

/** Register the router/worker prompt sections; returns the disposer. */
export function registerPrompts(ctx: Context, cfg: PluginConfig): () => void {
  void cfg
  return ctx.systemPrompt.section({
    name: 'dsh-router-worker',
    order: 10,
    text: '',
  })
}

/** Compose the Worker's opening message: original request text only (stub). */
export function buildAssignment(task: Task, role: RoleConfig): string {
  void role
  return task.source.text
}
