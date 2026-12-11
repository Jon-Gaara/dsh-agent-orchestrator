/**
 * A Task's directory belongs under the workspace of the Router that accepted it.
 *
 * Reading only the compatibility Router id meant that with two workspaces open,
 * every new Task's `tasks/<id>` was created under whichever Router registered most
 * recently — files from workspace A landing in workspace B.
 */
import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TaskStore } from '../src/core/store.ts'
import { WorkerSlots } from '../src/core/slots.ts'
import { WorkerManager } from '../src/host/worker-manager.ts'

const setup = (cwds: Record<string, string>) => {
  const store = new TaskStore()
  const slots = new WorkerSlots(3)
  const reported: Array<{ taskId: string; dir: string }> = []
  const bridge = {
    sessionCwd: vi.fn(async (id: string) => cwds[id]),
    createWorkerSession: vi.fn(async () => 'worker-session'),
    rename: vi.fn(async () => {}),
    inject: vi.fn(async () => ({ accepted: true })),
    prompt: vi.fn(async () => ({ accepted: true })),
    cancel: vi.fn(),
  }
  const manager = new WorkerManager({
    // `routerSessionId` is the compatibility view: it answers with the NEWEST.
    ctx: {
      workingDirectory: { defaultDirectory: process.cwd() },
      get: () => undefined,
    } as never,
    store,
    slots,
    bridge: bridge as never,
    config: {
      maxWorkers: 3, workerPreset: 'w', routerPreset: 'r', roleMap: {},
      retry: { baseMs: 0, maxMs: 0, attempts: 1 },
    } as never,
    routerSessionId: () => 'router-b',
    onTaskDirectory: (taskId: string, dir: string) => { reported.push({ taskId, dir }) },
    onError: () => {},
  } as never)
  return { store, manager, bridge, reported }
}

describe('per-task workspace root', () => {
  it('creates the directory under the cwd of the Task own Router', async () => {
    // Two real, writable directories so mkdirSync succeeds.
    const wsA = mkdtempSync(join(tmpdir(), 'ws-a-'))
    const wsB = mkdtempSync(join(tmpdir(), 'ws-b-'))
    const { store, manager, reported } = setup({ 'router-a': wsA, 'router-b': wsB })

    // This Task was accepted by Router A, while the compatibility id says B.
    // (routingNote, routerSessionId): the owner is the FOURTH argument.
    const taskA = store.createTask({ text: 'a', ref: 'r-a' }, 'general', undefined, 'router-a')
    store.transition(taskA.id, 'running', 'router')
    await manager.launch(taskA.id)

    const dir = reported.find((r) => r.taskId === taskA.id)?.dir
    expect(dir, 'the directory was reported').toBeTruthy()
    expect(dir!.startsWith(wsA), `expected under ${wsA}, got ${dir}`).toBe(true)
    expect(dir!.startsWith(wsB)).toBe(false)
  })

  it('falls back to the compatibility Router for a Task that has no owner', async () => {
    const wsA = mkdtempSync(join(tmpdir(), 'ws-a-'))
    const wsB = mkdtempSync(join(tmpdir(), 'ws-b-'))
    const { store, manager, reported } = setup({ 'router-a': wsA, 'router-b': wsB })

    // A Task from before the field existed: it has no `routerSessionId`.
    const legacy = store.createTask({ text: 'old', ref: 'r-old' }, 'general')
    store.transition(legacy.id, 'running', 'router')
    await manager.launch(legacy.id)

    const dir = reported.find((r) => r.taskId === legacy.id)?.dir
    expect(dir!.startsWith(wsB), 'the compatibility id answers when nothing else can').toBe(true)
  })
})
