/**
 * File diagnostics for this plugin.
 *
 * Several failure modes here are invisible from the outside: a host event that
 * is dropped by a scope filter, a service that fails to mount, a Remote call
 * the Client never makes. Each of them makes the plugin look idle rather than
 * broken, so every decision that matters is written to a small capped log.
 *
 * Enabled by default (a plugin that silently does nothing is undebuggable),
 * but written under the DSH home — NOT `process.cwd()`, which for the Host is
 * the user's working directory: a plugin must not leave a 1 MiB file in
 * someone's project.
 *
 * `DSH_ORCHESTRATOR_DEBUG=0` disables it; a non-empty value is the file path.
 */
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const CAP_BYTES = 1 << 20
const MAX_PENDING_WRITES = 256

/** Bytes written since the last rotation (an estimate; no statSync per line). */
let written = 0
let ensuredDir: string | undefined
let pendingWrites = 0
let writeQueue: Promise<void> = Promise.resolve()

const NL = '\n'

const normalizeForLog = (value: unknown, ancestors: Set<object>): unknown => {
  if (value === null) return null
  switch (typeof value) {
    case 'string':
    case 'number':
    case 'boolean':
      return value
    case 'bigint':
      return value.toString()
    case 'undefined':
    case 'function':
    case 'symbol':
      return undefined
    default:
      break
  }
  const obj = value as object
  if (ancestors.has(obj)) return '[Circular]'
  ancestors.add(obj)
  try {
    if (Array.isArray(obj)) {
      return obj.map((item) => normalizeForLog(item, ancestors) ?? null)
    }
    if (obj instanceof Error) {
      return { name: obj.name, message: obj.message }
    }
    if (obj instanceof Date) {
      return obj.toISOString()
    }
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(obj)) {
      try {
        const normalized = normalizeForLog((obj as Record<string, unknown>)[key], ancestors)
        if (normalized !== undefined) out[key] = normalized
      } catch {
        out[key] = '[Unreadable]'
      }
    }
    return out
  } finally {
    ancestors.delete(obj)
  }
}

const safeStringify = (data: Record<string, unknown>): string =>
  JSON.stringify(normalizeForLog(data, new Set<object>())) ?? '{}'

/**
 * Append one diagnostic line.
 *
 * @param message - short event name, e.g. `classify: scoped`.
 * @param data - JSON-safe detail merged onto the line.
 */
export function debugLog(message: string, data?: Record<string, unknown>): void {
  const setting = process.env.DSH_ORCHESTRATOR_DEBUG ?? ''
  if (setting === '0' || setting === 'false') return
  if (pendingWrites >= MAX_PENDING_WRITES) return
  try {
    const target = setting.length > 0
      ? setting
      : join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'orchestrator-debug.log')
    const dir = dirname(target)
    const detail = data === undefined ? '' : ` ${safeStringify(data)}`
    const line = `${new Date().toISOString()} ${message}${detail}${NL}`
    const bytes = Buffer.byteLength(line, 'utf8')
    pendingWrites++
    writeQueue = writeQueue.then(async () => {
      try {
        if (ensuredDir !== dir) {
          await mkdir(dir, { recursive: true })
          ensuredDir = dir
        }
        await appendFile(target, line)
        written += bytes
        if (written > CAP_BYTES) {
          written = 0
          await writeFile(target, '')
        }
      } catch {
        ensuredDir = undefined
        // Diagnostics are best-effort; a failed write must stay invisible.
      } finally {
        pendingWrites = Math.max(0, pendingWrites - 1)
      }
    })
  } catch {
    // Diagnostics are best-effort; serialization/path failures must never throw.
  }
}