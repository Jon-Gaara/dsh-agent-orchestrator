// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Context } from '@deepseek-ai/cordis'
import zh from '../locale/zh.json'
import { fiberOn } from '../src/host/dsh-adapter.ts'
import { restoreStoreWithKv } from '../src/core/store-domain.ts'
import { TaskStore } from '../src/core/store.ts'
import { registerPanelRoute, PANEL_ROUTE_PATH } from '../src/host/panel-route.ts'
import { RouterWorkerPanel } from '../src/host/remote.ts'
import { makeReviewReportTool } from '../src/host/review-tools.ts'
import { computeHeterogeneity } from '../src/core/review.ts'
import { JournalSink } from '../src/host/journal.ts'
import { toLosslessJson, isLosslessJson } from '../src/core/json.ts'
import { renderJson } from '../src/host/tool-kit.ts'
import { registerPrompts, registerWorkerPrompt } from '../src/host/prompts.ts'
import { makeTaskId, makeAssignmentId, makeInputId, makeReviewRunId } from '../src/ids.ts'
import { selectTierModel, readModelFromAgent } from '../src/host/workspace-root.ts'
import { ReportRelay } from '../src/host/report-relay.ts'
import { routeDecision } from '../src/core/routing.ts'
import { redactString } from '../src/core/approval-preview.ts'
import { TaskCoordinator } from '../src/host/task-coordinator.ts'
import { WorkerManager } from '../src/host/worker-manager.ts'
import { WorkerSlots } from '../src/core/slots.ts'
import { callRemote, REMOTE_NAMESPACE } from '../src/client/api.ts'
import { setNotificationsEnabled } from '../src/client/notify.ts'
import { watchOpenedConversation } from '../src/client/open-watch.ts'
import { getTaskFeed, setTaskFeedLoader, subscribeTaskFeed } from '../src/client/task-feed.ts'
import { Panel, setReact } from '../src/client/panel.tsx'

setReact(React as never)

const tempDirs: string[] = []
const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'dsrw-med-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  setTaskFeedLoader(undefined, 0)
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Medium review fixes — host & core', () => {
  it('fiberOn tolerates missing ctx.on and non-function disposers', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const missingDispose = fiberOn({}, 'test/event', () => {})
    expect(() => missingDispose()).not.toThrow()

    const badReturn = fiberOn(
      { on: () => 'not-a-function' },
      'test/event',
      () => {},
    )
    expect(() => badReturn()).not.toThrow()
    warnSpy.mockRestore()
  })

  it('restoreStoreWithKv degrades to empty store if kv.get throws', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { store } = await restoreStoreWithKv({} as never, {
      get: async () => {
        throw new Error('disk read failure')
      },
      set: async () => {},
    })
    expect(store.listTasks()).toEqual([])
    errSpy.mockRestore()
  })

  it('panel-route and remote validate stopTask, openWorker, answerApproval, and sanitize 500s', async () => {
    let resource!: (request: Request) => Promise<Response>
    const ctx = {
      webServer: {
        register: (route: { resource: (request: Request) => Promise<Response> }) => {
          resource = route.resource
          return () => {}
        },
      },
    } as never
    const store = new TaskStore()
    const t = store.createTask({ text: 'check', ref: 'r1' }, 'general')
    const url = `http://dsh.invalid${PANEL_ROUTE_PATH}`

    registerPanelRoute(ctx, {
      store,
      cfg: { maxWorkers: 2 },
      onSelectTarget: () => {
        throw new Error('secret-internal-stack-token')
      },
    } as never)

    const emptyStop = await resource(new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'stopTask', args: { taskId: '' } }),
    }))
    expect(emptyStop.status).toBe(400)

    const missingStop = await resource(new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'stopTask', args: { taskId: 'missing-id' } }),
    }))
    expect(missingStop.status).toBe(404)

    const unwiredStop = await resource(new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'stopTask', args: { taskId: t.id } }),
    }))
    expect(unwiredStop.status).toBe(501)

    const unwiredOpen = await resource(new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'openWorker', args: { taskId: t.id } }),
    }))
    expect(unwiredOpen.status).toBe(501)

    const unwiredApprove = await resource(new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'answerApproval', args: { taskId: t.id, decision: 'allow' } }),
    }))
    expect(unwiredApprove.status).toBe(501)

    const errRes = await resource(new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'selectTarget', args: { taskId: t.id } }),
    }))
    expect(errRes.status).toBe(500)
    const errBody = await errRes.json() as { error: string }
    expect(errBody.error).toBe('internal server error')
    expect(errBody.error).not.toContain('secret-internal-stack-token')

    const answerSpy = vi.fn(() => true)
    const remote = new RouterWorkerPanel(
      new Context(),
      { store, cfg: { maxWorkers: 2 }, answerApproval: answerSpy } as never,
    )
    expect(await remote.stopTask('missing-id')).toEqual({ stopped: '' })
    expect(await remote.openWorker('')).toEqual({ opened: '' })
    expect(await remote.answerApproval(t.id, 'bogus')).toEqual({ answered: false })
    expect(answerSpy).not.toHaveBeenCalled()
  })

  it('pruneUnopenable reuses workerSessionBroken and sessionOpenable checks', async () => {
    const store = new TaskStore()
    const tBroken = store.createTask({ text: 'broken row', ref: 'r-broken' }, 'general')
    tBroken.assignments[0].workerSessionId = 'sess-broken'
    tBroken.assignments[0].state = 'ended'
    store.transition(tBroken.id, 'ready', 'worker', 'done')
    store.markWorkerSessionBroken(tBroken.id, true)

    const tGood = store.createTask({ text: 'good row', ref: 'r-good' }, 'general')
    tGood.assignments[0].workerSessionId = 'sess-good'
    tGood.assignments[0].state = 'ended'
    store.transition(tGood.id, 'ready', 'worker', 'done')

    const remote = new RouterWorkerPanel(
      new Context(),
      {
        store,
        cfg: { maxWorkers: 2 },
        listStoredSessions: async () => new Set(['sess-broken', 'sess-good']),
        sessionOpenable: (id: string) => id === 'sess-good',
      } as never,
    )
    const res = await remote.pruneUnopenable()
    expect(res.removed).toBe(1)
    expect(store.getTask(tBroken.id)).toBeUndefined()
    expect(store.getTask(tGood.id)).toBeDefined()
  })

  it('review_report trims summary and catches submitReport exceptions; computeHeterogeneity is case-insensitive', async () => {
    const tool = makeReviewReportTool({
      submitReport: async () => {
        throw new Error('storage boom')
      },
    })
    await expect(
      tool.execute({ verdict: 'passed', summary: '   \n\t ' }, { agent: { session: { id: 'rev-1' } } } as never),
    ).rejects.toThrow()

    const caught = await tool.execute(
      { verdict: 'passed', summary: 'All clear' },
      { agent: { session: { id: 'rev-1' } } } as never,
    )
    expect(caught).toEqual({ refused: true, reason: 'storage boom' })

    expect(
      computeHeterogeneity(
        { provider: 'OpenAI', model: 'GPT-4o' },
        { provider: 'openai', model: 'gpt-4o' },
      ),
    ).toBe(false)
    expect(
      computeHeterogeneity(
        { provider: 'OpenAI', model: 'gpt-4o' },
        { provider: 'anthropic', model: 'claude-3-7' },
      ),
    ).toBe(true)
  })

  it('journal sanitizes taskId backticks and newlines in terminal and decision lines', async () => {
    const dir = makeTempDir()
    const sink = new JournalSink({
      config: {
        enabled: true,
        dir,
        filePattern: 'log.md',
        recordEvents: ['terminal', 'decision'],
      },
    })
    const at = new Date('2026-06-01T10:15:00Z').getTime()
    const task = {
      id: 'task-1`break\n# heading',
      threadId: 'task-1',
      type: 'general',
      source: { ref: 'r1', text: 'Ship feature' },
      state: 'ready' as const,
      assignments: [],
      inputs: [],
      createdAt: at,
      updatedAt: at,
      stoppedByHuman: false,
    }
    sink.recordTerminal({ task, kind: 'ready', at })
    sink.recordDecision({ taskId: 'task-1`evil\n- injected', inputId: 'in-1', content: 'go ahead', at })
    await sink.flush()

    const content = readFileSync(join(dir, 'log.md'), 'utf-8').trim().split('\n')
    expect(content).toHaveLength(2)
    expect(content[0]).toContain("`task-1'break # heading`")
    expect(content[1]).toContain("`task-1'evil - injected`")
  })

  it('toLosslessJson and renderJson handle undefined, throwing getters, and BigInt safely', () => {
    expect(toLosslessJson(undefined)).toBeNull()
    const hostile = {
      ok: 'yes',
      get boom(): string {
        throw new Error('getter crash')
      },
    }
    const clean = toLosslessJson(hostile)
    expect(clean).toEqual({ ok: 'yes' })
    expect(isLosslessJson(clean)).toBe(true)

    const rendered = renderJson(undefined, { a: 1n, b: 'ok' })
    expect(rendered).toEqual([{ type: 'text', text: '{"b":"ok"}' }])
    expect(renderJson(undefined, undefined)).toEqual([{ type: 'text', text: 'null' }])
  })

  it('prompts guard nullish promptFragment and missing systemPrompt service', () => {
    const dispose1 = registerWorkerPrompt(
      { systemPrompt: { section: () => () => {} } },
      { maxWorkers: 1, roleMap: { custom: { promptFragment: undefined as never } } } as never,
    )
    expect(() => dispose1()).not.toThrow()
    const dispose2 = registerPrompts({} as never, { maxWorkers: 1, roleMap: {} } as never)
    expect(() => dispose2()).not.toThrow()
  })

  it('ids use 64-bit random hex suffixes and store createTask resists collisions', () => {
    expect(makeTaskId()).toMatch(/^task-[0-9a-f]{16}$/)
    expect(makeAssignmentId()).toMatch(/^assign-[0-9a-f]{16}$/)
    expect(makeInputId()).toMatch(/^input-[0-9a-f]{16}$/)
    expect(makeReviewRunId()).toMatch(/^rev-[0-9a-f]{16}$/)

    const store = new TaskStore()
    const a = store.createTask({ text: 'one', ref: 'ref-a' }, 'general')
    const b = store.createTask({ text: 'two', ref: 'ref-b' }, 'general')
    expect(a.id).not.toBe(b.id)
  })

  it('selectTierModel ignores prototype keys such as toString on modelTiers', async () => {
    const selectModel = vi.fn(async () => {})
    const out = await selectTierModel({
      bridge: { selectModel } as never,
      sessionId: 's1' as never,
      tier: 'toString',
      modelTiers: { strong: { provider: 'openai', model: 'gpt-5' } },
      roleLabel: 'worker',
      taskId: 't1',
    })
    expect(out).toBeUndefined()
    expect(selectModel).not.toHaveBeenCalled()
  })
})

describe('Medium review fixes — client', () => {
  it('callRemote does NOT replay POST requests to fallback RPC on HTTP 4xx refusal', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'conflict' }), { status: 409 })))
    const nsSpy = vi.fn(async () => ({ ok: true, value: { answered: true } }))
    const rpcSpy = vi.fn(async () => ({ ok: true, value: { answered: true } }))
    const ctx = {
      remote: { [REMOTE_NAMESPACE]: { answerApproval: nsSpy } },
      connection: { rpc: { call: rpcSpy } },
    }
    const result = await callRemote(ctx as never, 'answerApproval', { taskId: 't1', decision: 'allow' })
    expect(result).toBeNull()
    expect(nsSpy).not.toHaveBeenCalled()
    expect(rpcSpy).not.toHaveBeenCalled()
  })

  it('setNotificationsEnabled returns blocked instead of throwing if requestPermission rejects', async () => {
    const NotificationMock = Object.assign(function Notification() {}, {
      permission: 'default',
      requestPermission: async () => {
        throw new Error('denied by browser policy')
      },
    })
    vi.stubGlobal('window', { Notification: NotificationMock })
    expect(await setNotificationsEnabled(true)).toBe('blocked')
  })

  it('watchOpenedConversation returns a working disposer that prevents firing', () => {
    let scheduledFn: (() => void) | undefined
    const cancelSpy = vi.fn()
    const onUnrendered = vi.fn()
    const dispose = watchOpenedConversation({
      count: () => 0,
      projectionHasTurns: true,
      onUnrendered,
      schedule: (fn) => {
        scheduledFn = fn
        return 'timer-1'
      },
      cancel: cancelSpy,
    })
    dispose()
    scheduledFn?.()
    expect(cancelSpy).toHaveBeenCalledWith('timer-1')
    expect(onUnrendered).not.toHaveBeenCalled()
  })

  it('setTaskFeedLoader resets inFlight when switching sources while an old loader hangs', async () => {
    const unsub = subscribeTaskFeed(() => {})
    const neverResolves = () => new Promise<null>(() => {})
    setTaskFeedLoader(neverResolves, 0)

    const freshSnap = { running: 1, maxWorkers: 2, queued: 0, needsHuman: 0, tasks: [] }
    setTaskFeedLoader(async () => freshSnap, 0)
    await vi.waitFor(() => {
      expect(getTaskFeed()).toEqual(freshSnap)
    })
    unsub()
  })

  it('Panel hides the delete button while an independent final review is running or pending', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const actions = {
      openWorker: vi.fn(), selectTarget: vi.fn(), stopTask: vi.fn(),
      viewSource: vi.fn(), viewReport: vi.fn(), deleteTask: vi.fn(),
      pruneUnopenable: vi.fn(), markSessionBroken: vi.fn(), answerApproval: vi.fn(),
    }
    await act(async () => {
      root.render(React.createElement(Panel, {
        snapshot: {
          running: 0,
          maxWorkers: 2,
          queued: 0,
          needsHuman: 0,
          tasks: [{
            id: 't-rev',
            type: 'general',
            state: 'ready',
            elapsedMs: 100,
            needsHuman: false,
            stoppedByHuman: false,
            title: 'Reviewed task',
            review: { runId: 'rev-1', state: 'running' },
          }],
        },
        actions: actions as never,
        t: (key: string) => (zh as unknown as Record<string, string>)[key] ?? key,
      }))
    })
    const rightLabels = Array.from(container.querySelectorAll('.dsrw-actions-right button')).map((b) => b.textContent)
    expect(rightLabels).not.toContain('删除')
    await act(async () => { root.unmount() })
    container.remove()
  })

  it('markSessionBroken coerces wire string "0" to false on Remote fallback', async () => {
    const store = new TaskStore()
    const t = store.createTask({ text: 'ok', ref: 'r1' }, 'general')
    store.markWorkerSessionBroken(t.id, true)
    const remote = new RouterWorkerPanel(new Context(), { store, cfg: { maxWorkers: 2 } } as never)
    await remote.markSessionBroken(t.id, '0')
    expect(store.getTask(t.id)?.workerSessionBroken).toBeUndefined()
  })

  it('ReportRelay does not re-add notified key when inject resolves after forgetTask', async () => {
    let resolveInject!: () => void
    const injectSpy = vi.fn(() => new Promise<void>((res) => { resolveInject = res }))
    const store = new TaskStore()
    const relay = new ReportRelay(store, { inject: injectSpy } as never, 'router-1', undefined, { enabled: true })
    const t = store.createTask({ text: 'job', ref: 'ref-job' }, 'general')
    store.transition(t.id, 'running', 'worker')
    store.setReport(t.id, { kind: 'ready', summary: 'first done', producedAt: 1 })
    void relay.notify(t.id, t.latestReport!)
    expect(injectSpy).toHaveBeenCalledTimes(1)

    relay.forgetTask(t.id)
    resolveInject()
    await Promise.resolve()
    await Promise.resolve()

    store.transition(t.id, 'running', 'router')
    store.setReport(t.id, { kind: 'ready', summary: 'second done', producedAt: 2 })
    void relay.notify(t.id, t.latestReport!)
    expect(injectSpy).toHaveBeenCalledTimes(2)
  })

  it('restoreStoreWithKv retries a single transient kv.get error before degrading', async () => {
    const s = new TaskStore()
    s.createTask({ text: 'persisted', ref: 'p1' }, 'general')
    const payload = JSON.stringify({ tasks: s.listTasks(), dispositions: s.listDispositions() })
    let calls = 0
    const { store } = await restoreStoreWithKv({} as never, {
      get: async () => {
        calls++
        if (calls === 1) throw new Error('transient glitch')
        return payload
      },
      set: async () => {},
    })
    expect(calls).toBe(2)
    expect(store.listTasks()).toHaveLength(1)
  })

  it('callRemote falls back on non-JSON 404 (unmounted route) but never replays aborted POST writes', async () => {
    const nsSpy = vi.fn(async () => ({ ok: true, value: { maxWorkers: 2, tasks: [] } }))
    const rpcSpy = vi.fn(async () => ({ ok: true, value: { answered: true } }))
    const ctx = {
      remote: { [REMOTE_NAMESPACE]: { snapshot: nsSpy, answerApproval: nsSpy } },
      connection: { rpc: { call: rpcSpy } },
    }

    vi.stubGlobal('fetch', vi.fn(async () => new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } })))
    const readRes = await callRemote(ctx as never, 'snapshot')
    expect(readRes).toEqual({ maxWorkers: 2, tasks: [] })
    expect(nsSpy).toHaveBeenCalledTimes(1)

    nsSpy.mockClear()
    const abortErr = Object.assign(new Error('timed out'), { name: 'TimeoutError' })
    vi.stubGlobal('fetch', vi.fn(async () => { throw abortErr }))
    const postRes = await callRemote(ctx as never, 'answerApproval', { taskId: 't1', decision: 'allow' })
    expect(postRes).toBeNull()
    expect(nsSpy).not.toHaveBeenCalled()
    expect(rpcSpy).not.toHaveBeenCalled()
  })

  it('readModelFromAgent prefers ctx.get and guards undeclared ctx.sessionProjections throws; routing/preview/open-watch edge cases', () => {
    const directTrap = vi.fn(() => { throw new Error('undeclared Cordis property access') })
    const fakeCtx = Object.defineProperty(
      { get: () => undefined },
      'sessionProjections',
      { get: directTrap },
    )
    expect(readModelFromAgent(fakeCtx, { session: { id: 's1' } })).toBeUndefined()
    expect(directTrap).toHaveBeenCalledTimes(1)

    const viaGetTrap = vi.fn(() => { throw new Error('should not touch direct property when ctx.get returns service') })
    const ctxWithGet = Object.defineProperty(
      {
        get: (name: string) => name === 'sessionProjections'
          ? { getProjections: () => ({ values: { modelSelection: { lastUsed: { provider: 'openai', model: 'gpt-5' }, next: null } } }) }
          : undefined,
      },
      'sessionProjections',
      { get: viaGetTrap },
    )
    expect(readModelFromAgent(ctxWithGet, { session: { id: 's1' } })).toEqual({ provider: 'openai', model: 'gpt-5' })
    expect(viaGetTrap).not.toHaveBeenCalled()

    const store = new TaskStore()
    const res = routeDecision(
      { kind: 'ignore', sourceRef: 'msg-1', routingNote: null as never, reason: 'dup' },
      store,
    )
    expect(res.refused).not.toBe(true)
    expect(store.listDispositions().find((d) => d.sourceRef === 'msg-1')?.kind).toBe('ignore')

    expect(redactString('Authorization: Digest username="alice"')).toBe('Authorization: Digest ***')
    expect(redactString('{"Authorization":"Bearer xyz","ok":1}')).toBe('{"Authorization":"***","ok":1}')

    let scheduledFn: (() => void) | undefined
    watchOpenedConversation({
      count: () => { throw new Error('view unmounted') },
      projectionHasTurns: true,
      onUnrendered: vi.fn(),
      schedule: (fn) => { scheduledFn = fn; return 1 },
    })
    expect(() => scheduledFn?.()).not.toThrow()
  })

  it('TaskCoordinator queues follow-up on launch failure and WorkerManager rejects queuing terminal tasks', async () => {
    const store = new TaskStore()
    const slots = new WorkerSlots(1)
    const wm = new WorkerManager({
      ctx: {} as never,
      store,
      slots,
      bridge: { inject: vi.fn(), create: vi.fn() } as never,
      config: { maxWorkers: 1, routerPreset: 'r', workerPreset: 'w', roleMap: {} } as never,
    })

    const stopped = store.createTask({ text: 'stopped', ref: 'ref-s' }, 'general')
    store.transition(stopped.id, 'stopped', 'human')
    wm.queuePendingDelivery(stopped.id, 'should ignore', 'fast-path')
    expect(wm.pendingDeliveryCount).toBe(0)

    const readyTask = store.createTask({ text: 'revive', ref: 'ref-r' }, 'general')
    store.transition(readyTask.id, 'ready', 'worker', 'done')
    const queueSpy = vi.spyOn(wm, 'queuePendingDelivery')
    vi.spyOn(wm, 'deliverRevived').mockRejectedValueOnce(new Error('no worker session'))
    vi.spyOn(wm, 'launch').mockRejectedValueOnce(new Error('launch boom'))

    const coord = new TaskCoordinator({ store, workerManager: wm, routerRegistry: { resolveTargetRouter: () => undefined } as never, relay: { forgetTask: vi.fn(), clearTerminalDedup: vi.fn() } as never })
    const outcome = await coord.attach({ taskId: readyTask.id, content: 'follow up', sourceRef: 'f1', via: 'fast-path' })
    expect(outcome).toEqual({ attached: true, delivery: 'queued' })
    expect(queueSpy).toHaveBeenCalledWith(readyTask.id, 'follow up', 'fast-path')
  })
})
