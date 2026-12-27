import { describe, it, expect, vi } from 'vitest'
import * as plugin from '../src/index.ts'
import { makeTestCtx } from './fake-ctx.ts'

const flushAsync = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

const bootWithArchive = async (
  cfg: Record<string, unknown> = {},
  archiveImpl: (id: string) => Promise<void> = async () => {},
) => {
  const fake = makeTestCtx({
    cfg,
    presets: new Map([['router-1', 'dsh-agent-orchestrator-router']]),
  })
  const archiveSession = vi.fn(archiveImpl)
  const registry = {
    archiveSession,
    list: () => [{ defaultEnvironmentId: 'env-1' }],
    environments: {
      get: (id: string) =>
        id === 'env-1' ? { resources: [{ kind: 'dir', path: 'E:/repo' }] } : undefined,
      mainDirectory: (id: string) => {
        if (id === 'env-1') return 'E:/repo'
        throw new Error(`unknown environment: ${id}`)
      },
    },
  }
  const origGet = fake.ctx.get
  fake.ctx.get = vi.fn((name: string) => (name === 'workspaceRegistry' ? registry : origGet(name)))
  ;(fake.ctx as Record<string, unknown>).workspaceRegistry = registry
  await plugin.apply(fake.ctx, cfg, { onRuntime: (r) => { fake.ctx.__runtime = r } })
  for (const fn of fake.ctx.__listeners.get('agent/created') ?? []) {
    fn({ agent: { session: { id: 'router-1' }, ctx: fake.agentCtxFor('router-1') } })
  }
  return { fake, runtime: fake.ctx.__runtime as any, archiveSession }
}

describe('archiveOnRemove', () => {
  it('archives associated Worker and review sessions by default when a task is removed', async () => {
    const { fake, runtime, archiveSession } = await bootWithArchive()
    const task = runtime.store.createTask({ text: 'job', ref: 'r-arc' }, 'general', undefined, 'router-1')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'worker-arc-1'
    task.assignments.push({
      id: 'a2',
      taskId: task.id,
      workerSessionId: 'worker-arc-2',
      state: 'ended',
    })
    runtime.store.setReport(task.id, { kind: 'ready', summary: 'done', producedAt: 10 })
    runtime.store.setReview(task.id, { runId: 'rev-1', state: 'passed', reviewSessionId: 'rev-arc-1' })

    const res = await fake.ctx.remote.routerWorkerPanel.deleteTask(task.id)
    await flushAsync()

    expect(res).toEqual({ deleted: true })
    expect(runtime.store.getTask(task.id)).toBeUndefined()
    expect(archiveSession.mock.calls.map((c) => c[0]).sort()).toEqual([
      'rev-arc-1',
      'worker-arc-1',
      'worker-arc-2',
    ])
  })

  it('skips archiving when archiveOnRemove is false', async () => {
    const { fake, runtime, archiveSession } = await bootWithArchive({ archiveOnRemove: false })
    const task = runtime.store.createTask({ text: 'job', ref: 'r-no-arc' }, 'general', undefined, 'router-1')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'worker-keep'
    runtime.store.setReport(task.id, { kind: 'ready', summary: 'done', producedAt: 10 })

    const res = await fake.ctx.remote.routerWorkerPanel.deleteTask(task.id)
    await flushAsync()

    expect(res).toEqual({ deleted: true })
    expect(archiveSession).not.toHaveBeenCalled()
  })

  it('never fails removal when archiveSession throws and never archives an active Router session', async () => {
    const { fake, runtime, archiveSession } = await bootWithArchive({}, async () => {
      throw new Error('session unknown')
    })
    const task = runtime.store.createTask({ text: 'job', ref: 'r-err' }, 'general', undefined, 'router-1')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'worker-fail-arc'
    task.assignments.push({ id: 'a-router', taskId: task.id, workerSessionId: 'router-1', state: 'ended' })
    runtime.store.setReport(task.id, { kind: 'ready', summary: 'done', producedAt: 10 })

    const res = await fake.ctx.remote.routerWorkerPanel.deleteTask(task.id)
    await flushAsync()

    expect(res).toEqual({ deleted: true })
    expect(runtime.store.getTask(task.id)).toBeUndefined()
    expect(archiveSession).toHaveBeenCalledTimes(1)
    expect(archiveSession).toHaveBeenCalledWith('worker-fail-arc')
  })

  it('archives sessions on pruneUnopenable as well', async () => {
    const { fake, runtime, archiveSession } = await bootWithArchive()
    const task = runtime.store.createTask({ text: 'old', ref: 'r-prune' }, 'general', undefined, 'router-1')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'worker-gone'
    runtime.store.setReport(task.id, { kind: 'ready', summary: 'done', producedAt: 10 })
    // Stored sessions table contains only another session so worker-gone is unopenable.
    ;(fake.ctx as any).sessionPersistence = {
      list: async () => [{ header: { id: 'other-session', cwd: 'E:/repo' } }],
    }

    const res = await fake.ctx.remote.routerWorkerPanel.pruneUnopenable()
    await flushAsync()

    expect(res.removed).toBe(1)
    expect(archiveSession).toHaveBeenCalledWith('worker-gone')
  })

  it('skips archiving when another remaining task still references the same session id', async () => {
    const { fake, runtime, archiveSession } = await bootWithArchive()
    const t1 = runtime.store.createTask({ text: 't1', ref: 'r-t1' }, 'general', undefined, 'router-1')
    runtime.store.transition(t1.id, 'running', 'router')
    t1.assignments[0].workerSessionId = 'shared-worker'
    runtime.store.setReport(t1.id, { kind: 'ready', summary: 'done', producedAt: 10 })

    const t2 = runtime.store.createTask({ text: 't2', ref: 'r-t2' }, 'general', undefined, 'router-1')
    runtime.store.transition(t2.id, 'running', 'router')
    t2.assignments[0].workerSessionId = 'shared-worker'

    const res = await fake.ctx.remote.routerWorkerPanel.deleteTask(t1.id)
    await flushAsync()

    expect(res).toEqual({ deleted: true })
    expect(archiveSession).not.toHaveBeenCalled()
  })

  it('falls back to property workspaceRegistry when ctx.get throws, and returns false when missing', async () => {
    const { fake, runtime, archiveSession } = await bootWithArchive()
    fake.ctx.get = vi.fn((name: string) => {
      if (name === 'workspaceRegistry') throw new Error('inject lookup unavailable')
      return undefined
    })

    expect(await runtime.bridge.archiveSession('worker-prop-fallback')).toBe(true)
    expect(archiveSession).toHaveBeenCalledWith('worker-prop-fallback')

    ;(fake.ctx as Record<string, unknown>).workspaceRegistry = undefined
    expect(await runtime.bridge.archiveSession('worker-no-service')).toBe(false)
  })
})
