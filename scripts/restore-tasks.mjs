/**
 * Recover Task records from Worker session logs.
 *
 * Incident this exists for: a bulk "clean up unopenable" run deleted every
 * Task. The Task store held the only copy of the task records, but each Worker
 * session's own log survives under its per-task cwd, and that log contains
 * everything needed to rebuild a Task faithfully:
 *
 * - the ASSIGNMENT message the Worker received (`# 任务交接`), which carries the
 *   original request text, the source reference, the Task id, the type and the
 *   creation time — the same fields `buildAssignment` formats from the Task;
 * - every `worker_report` tool call, whose arguments are the exact Report
 *   (kind, summary, attention) the Worker submitted, so the Task's final state
 *   and latest report are recoverable rather than guessed.
 *
 * Usage:
 *   node scripts/restore-tasks.mjs            # dry run: print what would be restored
 *   node scripts/restore-tasks.mjs --write    # merge into the storage file
 *
 * The app must be STOPPED for `--write`: the running plugin republishes its own
 * snapshot and would overwrite the file.
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const DSH_HOME = process.env.DSH_HOME ?? path.join(process.env.USERPROFILE ?? '', '.dsh')
const SESSIONS_ROOT = path.join(DSH_HOME, 'sessions')
const STORAGE_FILE = path.join(DSH_HOME, 'storages', 'dsh_agent_orchestrator.json')
const KEY = 'tasks-v1'

/** Terminal/report states a report kind implies (mirrors TaskStore.REPORT_STATE). */
const REPORT_STATE = {
  waiting: 'waiting',
  ready: 'ready',
  blocked: 'blocked',
  failed: 'failed',
}

/** Decompress every zstd frame in one session log. */
const readLog = (file) => {
  const buffer = fs.readFileSync(file)
  const frames = []
  for (let i = 0; i < buffer.length - 3; i++) {
    if (buffer[i] === 0x28 && buffer[i + 1] === 0xb5 && buffer[i + 2] === 0x2f && buffer[i + 3] === 0xfd) frames.push(i)
  }
  let text = ''
  for (let k = 0; k < frames.length; k++) {
    const start = frames[k]
    const end = k + 1 < frames.length ? frames[k + 1] : buffer.length
    try {
      text += zlib.zstdDecompressSync(buffer.subarray(start, end)).toString('utf8')
    } catch {
      // A torn frame is skipped; the rest of the log still reads.
    }
  }
  return text.split('\n').filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
}

/** The plain text of one message's content blocks. */
const textOf = (content) => Array.isArray(content)
  ? content.filter((b) => b && b.type === 'text').map((b) => b.text).join('')
  : ''

/** Parse the assignment envelope back into the fields it was built from. */
const parseAssignment = (text) => {
  const section = (label) => {
    const match = text.match(new RegExp(`## ${label}\\n\\n([\\s\\S]*?)(\\n\\n## |$)`))
    return match === null ? undefined : match[1].trim()
  }
  const request = section('原始请求')
  const ref = section('来源引用')
  const meta = section('任务元信息') ?? ''
  const id = meta.match(/- Task ID: (.+)/)?.[1]?.trim()
  const type = meta.match(/- 类型: (.+)/)?.[1]?.trim()
  const note = meta.match(/- 路由备注: (.+)/)?.[1]?.trim()
  const createdAtText = meta.match(/- 创建时间: (.+)/)?.[1]?.trim()
  if (id === undefined || request === undefined) return undefined
  const createdAt = createdAtText === undefined ? Date.now() : Date.parse(createdAtText)
  return {
    id,
    type: type ?? 'general',
    source: { text: request, ref: ref ?? '' },
    ...(note === undefined ? {} : { routingNote: note }),
    createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
  }
}

/** The last Report the Worker submitted in this log, if any. */
const lastReport = (events) => {
  let report
  for (const event of events) {
    if (event.type !== 'tool/call' || event.data?.name !== 'worker_report') continue
    try {
      const args = JSON.parse(event.data.arguments)
      if (typeof args?.kind !== 'string' || typeof args?.summary !== 'string') continue
      report = {
        kind: args.kind,
        summary: args.summary,
        producedAt: event.time ?? Date.now(),
        ...(args.attention === undefined ? {} : { attention: args.attention }),
      }
    } catch {
      // A truncated arguments string is skipped, not fatal.
    }
  }
  return report
}

/** Build one Task record from a session log. */
const recoverOne = (sessionId, logFile) => {
  const events = readLog(logFile)
  const assignmentText = events
    .filter((e) => e.type === 'user/message')
    .map((e) => textOf(e.data?.content))
    .find((t) => t.includes('任务交接'))
  if (assignmentText === undefined) return undefined
  const parsed = parseAssignment(assignmentText)
  if (parsed === undefined) return undefined

  const report = lastReport(events)
  // The Task's FINAL state is NOT recoverable from the log. A Worker can report
  // `ready` and the Task can be stopped afterwards — a human stop happens at the
  // plugin layer (`WorkerManager.stop` -> `bridge.cancel`), which writes nothing
  // into an already-finished turn, so the log's last word is the report, not the
  // outcome. Recovered records therefore land in `blocked` ("needs a human")
  // with the report kept, instead of inventing an outcome. Use the panel to
  // stop or revive them.
  const state = 'blocked'
  const startedAt = events.find((e) => e.type === 'turn/start')?.time ?? parsed.createdAt
  const updatedAt = report?.producedAt ?? events.at(-1)?.time ?? parsed.createdAt

  return {
    id: parsed.id,
    threadId: parsed.id,
    type: parsed.type,
    source: parsed.source,
    ...(parsed.routingNote === undefined ? {} : { routingNote: parsed.routingNote }),
    state,
    assignments: [{
      id: `assign-restored-${parsed.id.replace(/^task-/, '')}`,
      taskId: parsed.id,
      state: 'running',
      workerSessionId: sessionId,
      startedAt,
    }],
    inputs: [],
    createdAt: parsed.createdAt,
    updatedAt,
    stoppedByHuman: false,
    latestReport: {
      kind: 'blocked',
      summary: report === undefined
        ? 'Restored from the Worker session log; the original report is not in this log. The final state is unknown — stop or revive it.'
        : `Restored from the Worker session log. The Worker last reported \`${report.kind}\`; the final state is unknown (a later stop leaves no trace), so this task is marked blocked until you decide.`,
      producedAt: updatedAt,
    },
  }
}

/** Every `session.v4.jsonl.zstd` under the sessions root. */
const findLogs = () => {
  const out = []
  if (!fs.existsSync(SESSIONS_ROOT)) return out
  for (const workspaceDir of fs.readdirSync(SESSIONS_ROOT)) {
    const workspacePath = path.join(SESSIONS_ROOT, workspaceDir)
    if (!fs.statSync(workspacePath).isDirectory()) continue
    for (const sessionDir of fs.readdirSync(workspacePath)) {
      const logFile = path.join(workspacePath, sessionDir, 'session.v4.jsonl.zstd')
      if (fs.existsSync(logFile)) out.push({ sessionId: sessionDir.replace(/^session-/, ''), logFile })
    }
  }
  return out
}

const main = () => {
  const write = process.argv.includes('--write')
  const recovered = []
  for (const { sessionId, logFile } of findLogs()) {
    const task = recoverOne(sessionId, logFile)
    if (task !== undefined) recovered.push(task)
  }

  // Deduplicate by Task id (one Worker session per Task; a re-used log would
  // otherwise add the same record twice).
  const byId = new Map(recovered.map((task) => [task.id, task]))
  console.log(`recovered ${byId.size} task(s) from session logs`)
  for (const task of byId.values()) {
    console.log(`  ${task.id}  ${task.state.padEnd(8)} ${task.source.ref}  ${task.source.text.slice(0, 60)}`)
  }

  if (!write) {
    console.log('\n(dry run — pass --write with the app STOPPED to merge into the storage file)')
    return
  }

  if (!fs.existsSync(STORAGE_FILE)) {
    console.error(`no storage file at ${STORAGE_FILE}`)
    process.exitCode = 1
    return
  }
  const raw = JSON.parse(fs.readFileSync(STORAGE_FILE, 'utf8'))
  // The single-layout unit nests its table under `tables.<table>`, so the
  // records live at `tables.kv[KEY]` — NOT `tables[KEY]`. Writing at the wrong
  // depth left the real table untouched and added a bogus one.
  const table = raw.tables?.kv
  const existing = table?.[KEY]
  if (typeof existing !== 'string') {
    console.error(`unexpected storage layout: tables.kv[${JSON.stringify(KEY)}] is not a string`)
    process.exitCode = 1
    return
  }
  const snapshot = JSON.parse(existing)
  const known = new Set(snapshot.tasks.map((t) => t.id))
  let added = 0
  for (const task of byId.values()) {
    if (known.has(task.id)) continue
    snapshot.tasks.push(task)
    added++
  }
  table[KEY] = JSON.stringify(snapshot)
  fs.writeFileSync(STORAGE_FILE, `${JSON.stringify(raw, null, 2)}\n`, 'utf8')
  console.log(`\nmerged ${added} recovered task(s) into ${STORAGE_FILE} (${snapshot.tasks.length} total)`)
}

main()