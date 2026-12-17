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

/** Bytes written since the last rotation (an estimate; no statSync per line). */
let written = 0
let writeQueue: Promise<void> = Promise.resolve()

const NL = '\n'

const safeStringify = (data: Record<string, unknown>): string => {
  const seen = new WeakSet<object>()
  return JSON.stringify(data, (_k, value) => {
    if (typeof value === 'bigint') return value.toString()
    if (value !== null && typeof value === 'object') {
      if (seen.has(value)) return '[Circular]'
      seen.add(value)
    }
    return value
  })
}

/**
 * Append one diagnostic line.
 *
 * @param message - short event name, e.g. `classify: scoped`.
 * @param data - JSON-safe detail merged onto the line.
 */
export function debugLog(message: string, data?: Record<string, unknown>): void {
  const setting = process.env.DSH_ORCHESTRATOR_DEBUG ?? ''
  if (setting === '0' || setting === 'false') return
  try {
    const target = setting.length > 0
      ? setting
      : join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'orchestrator-debug.log')
    const detail = data === undefined ? '' : ` ${safeStringify(data)}`
    const line = `${new Date().toISOString()} ${message}${detail}${NL}`
    const bytes = Buffer.byteLength(line, 'utf8')
    writeQueue = writeQueue.then(async () => {
      try {
        await mkdir(dirname(target), { recursive: true })
        await appendFile(target, line)
        written += bytes
        if (written > CAP_BYTES) {
          written = 0
          await writeFile(target, '')
        }
      } catch {
        // Diagnostics are best-effort; a failed write must stay invisible.
      }
    })
  } catch {
    // Diagnostics are best-effort; serialization/path failures must never throw.
  }
}