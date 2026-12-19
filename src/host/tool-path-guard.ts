/**
 * Keep a Worker's relative file paths inside its own task directory.
 *
 * The Worker session starts in the WORKSPACE ROOT, because the GUI groups
 * sessions by workspace and a child cwd is shown as "ungrouped" — which makes
 * the transcript and the approval UI hard to reach. That choice has a
 * consequence: a relative path resolves to the workspace root, so two Workers
 * running at once would write into the same place (`smoke19.txt` landed in the
 * root on a real run, despite the assignment naming the task directory).
 *
 * The assignment states the directory, but a statement is advice. This is the
 * enforcement: the file tools a Worker sees are wrapped so that a RELATIVE path
 * is resolved against the task directory. Absolute paths are untouched — a
 * request that names a path explicitly still works, and the models that already
 * write absolute paths keep behaving exactly as before.
 */
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

/** Argument names the shipped file tools use for a path. */
const PATH_KEYS = [
  'path', 'file_path', 'filePath', 'filename', 'dir', 'directory',
  'source', 'destination', 'from', 'to',
] as const

/**
 * Tools whose arguments carry a path worth resolving.
 *
 * `read_image` joined tool-fs after this list was written and is easy to forget
 * because its argument is `file_path`, not `path` — already covered by
 * {@link PATH_KEYS}. `apply_patch` is NOT here on purpose: its paths live inside
 * the `input` patch text (`*** Update File: …`), not in a path argument, so a
 * plain argument rewrite would leave its relative paths resolving against the
 * Session cwd. The worker preset therefore sets `applyPatch: false` until a
 * patch-text-aware guard exists.
 */
const GUARDED_TOOLS = [
  'write', 'edit', 'read', 'read_image', 'glob', 'grep', 'list', 'ls', 'move', 'copy', 'delete', 'mkdir',
] as const

/** Minimal shape this module needs from a tool registry. */
export interface ToolRegistryLike {
  get?: (name: string, scope?: unknown) => ToolDefinition | undefined
  register?: (definition: ToolDefinition) => unknown
}

/** A tool definition as it reaches the model, with an opaque execute. */
type LooseTool = ToolDefinition & { execute?: (...args: never[]) => unknown }

/**
 * Resolve every relative path argument against `root`.
 *
 * Pure, so it is trivially testable and cannot depend on the tool's behaviour.
 *
 * @param args - the arguments the model produced.
 * @param root - the directory relative paths must resolve into.
 * @returns a copy with relative path arguments made absolute; unknown shapes
 *   are returned untouched.
 */
export const resolveRelativePaths = (args: unknown, root: string): unknown => {
  if (args === null || typeof args !== 'object') return args
  const record = args as Record<string, unknown>
  const resolvedRoot = resolve(root)
  let changed = false
  const next: Record<string, unknown> = { ...record }
  for (const key of PATH_KEYS) {
    const value = next[key]
    if (typeof value !== 'string' || value.length === 0) continue
    // An absolute path is the caller's deliberate choice; never rewrite it.
    if (isAbsolute(value)) continue
    const target = resolve(resolvedRoot, value)
    const rel = relative(resolvedRoot, target)
    if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) {
      throw new Error(`forbidden: relative path "${value}" escapes the task directory`)
    }
    next[key] = target
    changed = true
  }
  return changed ? next : args
}

/**
 * Wrap every file tool a Worker can see so relative paths land in `root`.
 *
 * Returns the definitions to register into the Worker's agent scope; the scope
 * versions shadow the globals for that agent only, leaving every other session
 * untouched.
 *
 * @param tools - the global registry to read the shipped definitions from.
 * @param root - the Worker's task directory.
 * @returns the definitions to register (empty when none could be read).
 */
export const guardFileTools = (
  tools: ToolRegistryLike | undefined,
  root: string,
  scope?: unknown,
  fallbackTools?: ToolRegistryLike,
): ToolDefinition[] => {
  // Only READS are needed here: the wrapped definitions are registered into the
  // Worker's agent scope by the caller, not into the global registry.
  if (typeof tools?.get !== 'function' && typeof fallbackTools?.get !== 'function') return []
  const lookup = (name: string): LooseTool | undefined => {
    if (typeof tools?.get === 'function') {
      try {
        const hit = tools.get(name, scope) as LooseTool | undefined
        if (hit !== undefined) return hit
      } catch { /* fall through to fallback */ }
    }
    if (typeof fallbackTools?.get === 'function') {
      try {
        return fallbackTools.get(name, scope) as LooseTool | undefined
      } catch {
        return undefined
      }
    }
    return undefined
  }
  const guarded: ToolDefinition[] = []
  for (const name of GUARDED_TOOLS) {
    const definition = lookup(name)
    if (definition === undefined || typeof definition.execute !== 'function') continue
    const original = definition.execute.bind(definition)
    guarded.push({
      ...definition,
      execute: ((args: unknown, ...rest: never[]) =>
        // A tool that rejects the rewritten arguments must still be able to run
        // exactly as it did before, so the rewrite is a plain value substitution
        // and everything else is forwarded untouched.
        original(resolveRelativePaths(args, root) as never, ...rest)) as never,
    })
  }
  return guarded
}
