// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Context } from '@deepseek-ai/cordis'
import zh from '../locale/zh.json'
import {
  classifyReportTier,
  DigestBuffer,
  DIGEST_BUFFER_KEY,
  isPanelTaskP0,
} from '../src/core/digest.ts'
import { TaskStore } from '../src/core/store.ts'
import { WorkerSlots } from '../src/core/slots.ts'
import { RouterRegistry } from '../src/host/router-registry.ts'
import { ReportRelay } from '../src/host/report-relay.ts'
import { TaskCoordinator } from '../src/host/task-coordinator.ts'
import { registerPanelRoute, PANEL_ROUTE_PATH } from '../src/host/panel-route.ts'
import { RouterWorkerPanel } from '../src/host/remote.ts'
import {
  notificationStatus,
  observeSnapshot,
  resetObserver,
  setNotificationsEnabled,
} from '../src/client/notify.ts'
import { Panel, setReact } from '../src/client/panel.tsx'
import type { PanelSnapshot, PanelTask } from '../src/types.ts'

setReact(React as never)

const memKv = () => {
  const data = new Map<string, unknown>()
  return {
    data,
    get: (k: string) => data.get(k),
    set: async (k: string, v: unknown) => {
      data.set(k, v)
    },
  }
}

const originalWindow = globalThis.window
const notifications: Array<{ title: string; body?: string; tag?: string }> = []
const installBrowserNotifications = () => {
  notifications.length = 0
  const local = new Map<string, string>()
  const Notification = vi.fn(function (this: unknown, title: string, options?: { body?: string; tag?: string }) {
    notifications.push({ title, body: options?.body, tag: options?.tag })
  }) as unknown as typeof window.Notification
  Object.assign(Notification, {
    permission: 'granted',
    requestPermission: vi.fn(async () => 'granted'),
  })
  ;(globalThis as Record<string, unknown>).window = {
    Notification,
    localStorage: {
      getItem: (k: string) => local.get(k) ?? null,
      setItem: (k: string, v: string) => { local.set(k, v) },
    },
  }
}

beforeEach(() => {
  resetObserver()
})

afterEach(() => {
  ;(globalThis as Record<string, unknown>).window = originalWindow
  resetObserver()
})

describe('P0/P1 tier classification', () => {
  it('treats ready + actionNeeded.required and attention as P0, plain ready as P1', () => {
    expect(classifyReportTier({ kind: 'waiting' })).toBe('P0')
    expect(classifyReportTier({ kind: 'blocked' })).toBe('P0')
    expect(classifyReportTier({ kind: 'failed' })).toBe('P0')
    expect(classifyReportTier({ kind: 'ready', align: { actionNeeded: { required: true, text: 'deploy?' } } })).toBe('P0')
    expect(classifyReportTier({ kind: 'ready', attention: { question: 'confirm schema?' } })).toBe('P0')
    expect(classifyReportTier({ kind: 'ready', align: { actionNeeded: { required: false } } })).toBe('P1')
    expect(classifyReportTier({ kind: 'progress' })).toBe('none')

    expect(isPanelTaskP0({
      state: 'ready',
      align: { actionNeeded: { required: true, text: 'approve release' } },
    } as PanelTask)).toBe(true)
    expect(isPanelTaskP0({ state: 'running', pendingApprovalTool: 'bash' } as PanelTask)).toBe(true)
    expect(isPanelTaskP0({ state: 'ready' } as PanelTask)).toBe(false)
  })
})

describe('DigestBuffer + ReportRelay + TaskCoordinator coordination', () => {
  it('buffers P1 per Router, merges rounds with producedAt dedup, delivers P0 immediately, and commits relay dedup only on flush success', async () => {
    const kv = memKv()
    const store = new TaskStore()
    const registry = new RouterRegistry()
    registry.register('router-A')
    registry.register('router-B')

    let failInject = false
    const injected: Array<{ sessionId: string; content: string }> = []
    const relay = new ReportRelay(
      store,
      {
        inject: async (sessionId: string, content: string) => {
          if (failInject) throw new Error('router unreachable')
          injected.push({ sessionId, content })
        },
      } as never,
      () => registry.primaryRouterId(),
    )
    const digest = new DigestBuffer({
      config: { defaultEnabled: true, persistState: true, digestIntervalMs: 0 },
      kv,
      isRouterActive: (id) => registry.isRouter(id),
      primaryRouterId: () => registry.primaryRouterId(),
      inject: async (sessionId, content) => {
        if (failInject) throw new Error('flush failed')
        injected.push({ sessionId, content })
      },
      markTerminalNotified: (taskId, kind) => relay.markTerminalNotified(taskId, kind),
    })
    await digest.restore()

    const complete = vi.fn()
    const coordinator = new TaskCoordinator({
      store,
      routerRegistry: registry,
      workerManager: {
        launch: vi.fn(),
        deliverRevived: vi.fn(),
        stop: vi.fn(),
        complete,
      },
      relay,
      digestBuffer: digest,
    })

    // Task A finishes P1 -> buffered in router-A bucket, slot released immediately.
    const tA = store.createTask({ text: 'Build UI', ref: 'm-a' }, 'general', undefined, 'router-A')
    store.transition(tA.id, 'running', 'worker')
    await coordinator.report(tA.id, { kind: 'ready', summary: 'v1 ok', headline: 'UI v1', producedAt: 100 })
    expect(complete).toHaveBeenCalledWith(tA.id)
    expect(injected).toHaveLength(0)

    // Duplicate same producedAt -> idempotently ignored.
    store.transition(tA.id, 'running', 'router')
    await coordinator.report(tA.id, { kind: 'ready', summary: 'v1 ok', headline: 'UI v1', producedAt: 100 })
    // New producedAt -> merges rounds = 2.
    await coordinator.report(tA.id, { kind: 'ready', summary: 'v2 ok', headline: 'UI v2', producedAt: 200 })

    // Task B finishes P0 (ready + actionNeeded.required) -> notifies IMMEDIATELY even in quiet mode!
    const tB = store.createTask({ text: 'Deploy prod', ref: 'm-b' }, 'general', undefined, 'router-B')
    store.transition(tB.id, 'running', 'worker')
    await coordinator.report(tB.id, {
      kind: 'ready',
      summary: 'needs confirm',
      align: { actionNeeded: { required: true, text: 'Confirm deploy?' } },
      producedAt: 300,
    })
    expect(injected).toHaveLength(1)
    expect(injected[0]!.sessionId).toBe('router-B')
    expect(digest.pendingCountsByRouter()).toEqual({ 'router-A': 1 })

    // Failed flush preserves bucket and does NOT mark terminal dedup yet.
    failInject = true
    const failedRes = await digest.flushAll()
    expect(failedRes.failedRouters).toBe(1)
    expect(digest.pendingCountsByRouter()).toEqual({ 'router-A': 1 })
    expect(kv.get(DIGEST_BUFFER_KEY)).toBeTypeOf('string')

    // Leaving quiet mode flushes cleanly and commits terminal dedup.
    failInject = false
    const toggled = await digest.setQuietMode(false)
    expect(toggled).toEqual({ quietMode: false, flushedTasks: 1 })
    expect(injected).toHaveLength(2)
    expect(injected[1]!.sessionId).toBe('router-A')
    expect(injected[1]!.content).toContain('[Focus Digest]')
    expect(injected[1]!.content).toContain('×2')
    expect(digest.totalPending).toBe(0)

    // Since terminal dedup was committed on successful flush, repeating notify(tA) does NOT re-inject.
    const countBefore = injected.length
    await relay.notify(tA.id, store.getTask(tA.id)!.latestReport!, 'router-A', false)
    expect(injected.length).toBe(countBefore)
  })
})

describe('client notify.ts missing links + Quiet mode filtering', () => {
  it('announces waiting and pendingApprovals immediately even when quietMode is true, while suppressing P1 ready', async () => {
    installBrowserNotifications()
    await setNotificationsEnabled(true)
    expect(notificationStatus()).toBe('on')

    const snap = (tasks: PanelTask[], quietMode: boolean): PanelSnapshot => ({
      running: 0,
      maxWorkers: 2,
      queued: 0,
      needsHuman: 0,
      quietMode,
      tasks,
    })

    // Seed initial primed snapshot.
    observeSnapshot(snap([
      { id: 't1', type: 'general', state: 'running', elapsedMs: 0, needsHuman: false, stoppedByHuman: false },
      { id: 't2', type: 'general', state: 'running', elapsedMs: 0, needsHuman: false, stoppedByHuman: false },
      { id: 't3', type: 'general', state: 'running', elapsedMs: 0, needsHuman: false, stoppedByHuman: false },
    ], true))
    expect(notifications).toHaveLength(0)

    // Under quietMode = true:
    // - t1: plain ready (P1) -> SUPPRESSED
    // - t2: waiting (P0) -> ANNOUNCED
    // - t3: new pending approval (P0) -> ANNOUNCED
    observeSnapshot(snap([
      { id: 't1', type: 'general', state: 'ready', summary: 'silent done', elapsedMs: 100, needsHuman: false, stoppedByHuman: false },
      { id: 't2', type: 'general', state: 'waiting', summary: 'pick option', elapsedMs: 100, needsHuman: true, stoppedByHuman: false },
      {
        id: 't3',
        type: 'general',
        state: 'running',
        elapsedMs: 100,
        needsHuman: true,
        stoppedByHuman: false,
        pendingApprovals: [{ id: 'apr-1', toolName: 'bash', summary: 'npm test', hasPreview: true }],
      },
    ], true))

    expect(notifications).toHaveLength(2)
    expect(notifications.map((n) => n.title)).toContain('等待决策 · t2')
    expect(notifications.map((n) => n.title)).toContain('需要审批 · t3')
  })
})

describe('Panel / Route / Remote controls for Focus mode & Digest flush', () => {
  it('supports POST setQuietMode and flushDigest on HTTP route & Remote, and renders controls in Panel', async () => {
    let resource!: (req: Request) => Promise<Response>
    const ctx = {
      webServer: {
        register: (r: { resource: (req: Request) => Promise<Response> }) => {
          resource = r.resource
          return () => {}
        },
      },
    } as never
    const store = new TaskStore()
    let quiet = false
    const pending: Record<string, number> = { 'r-1': 2 }
    const onSetQuietMode = vi.fn(async (enabled: boolean) => {
      quiet = enabled
      return { quietMode: quiet, flushedTasks: enabled ? 0 : 2 }
    })
    const onFlushDigest = vi.fn(async () => {
      delete pending['r-1']
      return { flushedRouters: 1, flushedTasks: 2, failedRouters: 0 }
    })

    registerPanelRoute(ctx, {
      store,
      cfg: { maxWorkers: 2 },
      quietState: () => ({ quietMode: quiet, digestPendingByRouter: { ...pending } }),
      onSetQuietMode,
      onFlushDigest,
    } as never)

    const url = `http://dsh.invalid${PANEL_ROUTE_PATH}`
    const toggleRes = await resource(new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'setQuietMode', args: { enabled: true } }),
    }))
    expect(toggleRes.status).toBe(200)
    expect(await toggleRes.json()).toEqual({ quietMode: true, flushedTasks: 0 })

    const flushRes = await resource(new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'flushDigest', args: {} }),
    }))
    expect(flushRes.status).toBe(200)
    expect(onFlushDigest).toHaveBeenCalled()

    const remote = new RouterWorkerPanel(new Context(), {
      store,
      cfg: { maxWorkers: 2 },
      onSetQuietMode,
      onFlushDigest,
    } as never)
    expect(await remote.setQuietMode('1')).toEqual({ quietMode: true, flushedTasks: 0 })

    // Render Panel UI controls.
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const uiQuietSpy = vi.fn()
    const uiFlushSpy = vi.fn()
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
          quietMode: true,
          digestPendingByRouter: { 'r-1': 3 },
          tasks: [],
        },
        actions: actions as never,
        onToggleQuiet: uiQuietSpy,
        onFlushDigest: uiFlushSpy,
        t: (key: string) => (zh as unknown as Record<string, string>)[key] ?? key,
      }))
    })
    const text = container.textContent ?? ''
    expect(text).toContain('专注模式')
    expect(text).toContain('立即汇总 (3)')
    const quietBtn = container.querySelector('button[aria-label="专注模式"]') as HTMLButtonElement
    const flushBtn = container.querySelector('button[aria-label="立即汇总"]') as HTMLButtonElement
    await act(async () => {
      quietBtn.click()
      flushBtn.click()
    })
    expect(uiQuietSpy).toHaveBeenCalledWith(false)
    expect(uiFlushSpy).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.dsrw-obs-strip')).toBeNull()
    expect(container.querySelector('.dsrw-build')?.textContent).toBe('b15')

    await act(async () => {
      root.render(React.createElement(Panel, {
        snapshot: {
          running: 0,
          maxWorkers: 2,
          queued: 0,
          needsHuman: 0,
          quietMode: true,
          triggers: {
            scripts: 2,
            subprocessAvailable: true,
            webhookActive: true,
            queuedOffline: 1,
            lastError: 'ambiguous-router',
          },
          journal: {
            enabled: true,
            dir: 'DailyNotes',
            recordedCount: 4,
          },
          tasks: [],
        },
        actions: actions as never,
        onToggleQuiet: uiQuietSpy,
        onFlushDigest: uiFlushSpy,
        t: (key: string) => (zh as unknown as Record<string, string>)[key] ?? key,
      }))
    })
    const stripText = container.querySelector('.dsrw-obs-strip')?.textContent ?? ''
    expect(stripText).toContain('触发器:')
    expect(stripText).toContain('脚本 2')
    expect(stripText).toContain('Webhook 已启用')
    expect(stripText).toContain('离线待投 1')
    expect(stripText).toContain('日记:')
    expect(stripText).toContain('DailyNotes · 4 条')
    await act(async () => { root.unmount() })
    container.remove()
  })
})
