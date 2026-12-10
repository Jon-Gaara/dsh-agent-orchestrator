#!/usr/bin/env node
/**
 * Clear the "this Worker session is broken" mark from one Task.
 *
 * The mark was set by a button the panel used to offer, and it is deliberately
 * sticky: it hides the "open Worker session" action. The button is gone now, so
 * a mark left behind can no longer be undone from the UI — this script is the
 * way out, for a Task whose session does open.
 *
 * RUN IT WITH DSH CLOSED. The plugin keeps its Task list in memory and persists
 * it on the next change, so an edit made while the app is running is overwritten.
 *
 *   node scripts/clear-worker-session-mark.mjs task-aa77b37cf2
 *   node scripts/clear-worker-session-mark.mjs --all
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const STORE = process.env.DSH_ORCHESTRATOR_STORE
  ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'storages', 'dsh_agent_orchestrator.json')
const KEY = 'tasks-v1'

const args = process.argv.slice(2)
const all = args.includes('--all')
const ids = args.filter((a) => a.startsWith('task-'))

if (!all && ids.length === 0) {
  console.error('usage: clear-worker-session-mark.mjs <task-id…> | --all')
  process.exit(2)
}
if (!existsSync(STORE)) {
  console.error(`store not found: ${STORE}`)
  process.exit(1)
}

const raw = JSON.parse(readFileSync(STORE, 'utf8'))
const table = raw?.tables?.kv?.[KEY]
if (typeof table !== 'string') {
  console.error(`no ${KEY} table in ${STORE}`)
  process.exit(1)
}

const data = JSON.parse(table)
const tasks = Array.isArray(data.tasks) ? data.tasks : []
const cleared = []
for (const task of tasks) {
  if (all ? task.workerSessionBroken === true : ids.includes(task.id)) {
    delete task.workerSessionBroken
    task.updatedAt = Date.now()
    cleared.push(task.id)
  }
}

if (cleared.length === 0) {
  console.log('nothing to clear — no Task carries the mark')
  process.exit(0)
}

// Keep the previous file: this is the plugin's only record of the work.
const backup = `${STORE}.${Date.now()}.bak`
copyFileSync(STORE, backup)

raw.tables.kv[KEY] = JSON.stringify(data, null, 2) === table
  ? table
  : JSON.stringify(data)
writeFileSync(STORE, JSON.stringify(raw, null, 2), 'utf8')

console.log(`cleared: ${cleared.join(', ')}`)
console.log(`backup : ${backup}`)
console.log('Start DSH again; the open button is offered again for those Tasks.')