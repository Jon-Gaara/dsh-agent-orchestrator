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
import { appendFile, mkdirSync, writeFile } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const CAP_BYTES = 1 << 20

/** Bytes written since the last rotation (an estimate; no statSync per line). */
let written = 0

const NL = '\n'

/**
 * Append one diagnostic line.
 *
 * @param message - short event name, e.g. `classify: scoped`.
 * @param data - JSON-safe detail merged onto the line.
 */
export function debugLog(message: string, data?: Record<string, unknown>): void {
  const setting = process.env.DSH_ORCHESTRATOR_DEBUG ?? ''
  if (setting === '0' || setting === 'false') return
  const target = setting.length > 0
    ? setting
    : join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'orchestrator-debug.log')
  const detail = data === undefined ? '' : ` ${JSON.stringify(data)}`
  const line = `${new Date().toISOString()} ${message}${detail}${NL}`
  try {
    mkdirSync(dirname(target), { recursive: true })
    // ASYNC append: this runs on event paths (every `session/event`, every
    // classification). A synchronous append there blocks the loop for a disk
    // write per event — the one real performance cost in this plugin.
    appendFile(target, line, () => {})
    // Rotation without a statSync per line: track the bytes we write and only
    // consult the filesystem when the estimate crosses the cap.
    written += line.length
    if (written > CAP_BYTES) {
      written = 0
      // Truncate asynchronously too; the newest lines are what matters.
      writeFile(target, '', () => {})
    }
  } catch {
    // Diagnostics are best-effort; a failed write must stay invisible.
  }
}