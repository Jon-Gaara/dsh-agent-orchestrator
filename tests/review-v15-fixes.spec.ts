// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../src/index.ts'
import { makeTestCtx } from './fake-ctx.ts'
import { snapshot as fetchSnapshot, callRemote } from '../src/client/api.ts'
import { DigestBuffer } from '../src/core/digest.ts'
import { TaskStore } from '../src/core/store.ts'
import { RouterRegistry } from '../src/host/router-registry.ts'
import { TriggerRouter } from '../src/host/trigger-routing.ts'
import { createWebhookHandler } from '../src/host/webhook-route.ts'
import { startScriptTriggers } from '../src/host/script-triggers.ts'
import { parseCron, matchesCron } from '../src/core/cron.ts'
import { createAgentClassifier } from '../src/host/agent-classifier.ts'
import { makeReviewReportTool } from '../src/host/review-tools.ts'
import { ReportRelay } from '../src/host/report-relay.ts'
import { JournalSink } from '../src/host/journal.ts'
import { redactString } from '../src/core/approval-preview.ts'
import { observeSnapshot, resetObserver, setNotificationsEnabled } from '../src/client/notify.ts'
import { RouterWorkerPanel } from '../src/host/remote.ts'
import type { PanelSnapshot, PanelTask } from '../src/types.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  resetObserver()
})

describe('High Priority v1.5 review fixes', () => {
  it('#1 api.snapshot preserves quietMode, digestPendingByRouter, triggers, and journal fields end-to-end', async () => {
    const wireSnap: PanelSnapshot = {
      running: 1,
      maxWorkers: 3,
      queued: 0,
      needsHuman: 0,
      quietMode: true,
      digestPendingByRouter: { 'r-1': 2 },
      triggers: { scripts: 1, subprocessAvailable: true, webhookActive: true, queuedOffline: 0 },
      journal: { enabled: true, dir: 'Daily', recordedCount: 5 },
      tasks: [],
    }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(wireSnap), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })))

    const got = await fetchSnapshot({} as never)
    expect(got).toEqual(wireSnap)
  })

  it('#1b api.callRemote does NOT replay POST mutations when 2xx response returns invalid JSON', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{not-json', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })))
    const nsSpy = vi.fn(async () => ({ ok: true, value: { stopped: 't1' } }))
    const ctx = { remote: { routerWorkerPanel: { stopTask: nsSpy } } }
    const out = await callRemote(ctx as never, 'stopTask', { taskId: 't1' })
    expect(out).toBeNull()
    expect(nsSpy).not.toHaveBeenCalled()
  })

  it('#2 index.ts does NOT auto-flush DigestBuffer when registering a Router or retrying slow-path in Quiet mode', async () => {
    const fake = makeTestCtx()
    let runtime!: plugin.Runtime
    await plugin.apply(
      fake.ctx,
      { quiet: { defaultEnabled: true, persistState: true, digestIntervalMs: 0 } },
      {
        kv: { get: (k) => fake.kv.get(k), set: async (k, v) => { fake.kv.set(k, v) } },
        onRuntime: (rt) => { runtime = rt },
      },
    )
    const t = runtime.store.createTask({ text: 'bg task', ref: 'r-q1' }, 'general', undefined, 'router-1')
    runtime.store.transition(t.id, 'running', 'worker')
    await runtime.coordinator.report(t.id, { kind: 'ready', summary: 'done quietly', producedAt: 10 })
    expect(runtime.digestBuffer.totalPending).toBe(1)

    // Register Router while quietMode === true: must NOT flush buffered P1 digest!
    const listeners = fake.listeners.get('agent/created') ?? []
    for (const fn of listeners) {
      await fn({ agent: { session: { id: 'router-1' }, ctx: fake.agentCtxFor('router-1') } })
    }
    expect(runtime.digestBuffer.totalPending).toBe(1)
    expect(fake.ctx.sessionController.prompt).not.toHaveBeenCalled()
  })

  it('#3 DigestBuffer deep-copies snapshot mid-flush, locks concurrent flushes, advances backoff retries, and reports failures', async () => {
    const store = new TaskStore()
    const registry = new RouterRegistry()
    registry.register('r-1')
    const relay = new ReportRelay(store, { inject: async () => {} } as never, () => 'r-1')

    let rejectInject = false
    let releaseInject!: () => void
    const injectCalls: string[] = []
    const timers: Array<{ fn: () => void; ms: number }> = []
    const digest = new DigestBuffer({
      config: { defaultEnabled: true, persistState: true, digestIntervalMs: 0 },
      isRouterActive: (id) => registry.isRouter(id),
      primaryRouterId: () => registry.primaryRouterId(),
      inject: async (_sid, text) => {
        injectCalls.push(text)
        if (rejectInject) throw new Error('inject fail')
        await new Promise<void>((res) => { releaseInject = res })
      },
      markTerminalNotified: (id, kind) => relay.markTerminalNotified(id, kind),
      scheduleTimer: (fn, ms) => {
        timers.push({ fn, ms })
        return () => {}
      },
    })

    const t = store.createTask({ text: 'job', ref: 'rj' }, 'general', undefined, 'r-1')
    store.transition(t.id, 'running', 'worker')
    store.setReport(t.id, { kind: 'ready', summary: 'round 1', headline: 'R1', producedAt: 100 })
    await digest.recordP1(t, t.latestReport!, 'r-1')

    // Start flush and fire concurrent flush -> concurrency lock prevents double inject.
    const p1 = digest.flushAll()
    const p2 = digest.flushAll()
    expect(injectCalls).toHaveLength(1)

    // Mid-flight round 2 arrives for same task while flush is still awaiting inject!
    store.transition(t.id, 'running', 'router')
    store.setReport(t.id, { kind: 'ready', summary: 'round 2', headline: 'R2', producedAt: 200 })
    await digest.recordP1(t, t.latestReport!, 'r-1')

    releaseInject()
    await Promise.all([p1, p2])

    // Round 2 MUST still be buffered (not deleted because snapshot deep-copied producedAt = 100)!
    expect(digest.pendingCountsByRouter()).toEqual({ 'r-1': 1 })

    // Now test failure propagation & increasing backoff delays (5s -> 30s -> ...).
    rejectInject = true
    const failedRes = await digest.flushAll('r-1')
    expect(failedRes.failedRouters).toBe(1)
    expect(timers).toHaveLength(1)
    expect(timers[0]!.ms).toBe(5_000)

    timers[0]!.fn()
    await Promise.resolve()
    await Promise.resolve()
    expect(timers).toHaveLength(2)
    expect(timers[1]!.ms).toBe(30_000)
  })

  it('#4 webhook-route dedups concurrent same-key POSTs atomically, pauses (no destroy) on 413, and puts rate limit after auth', async () => {
    const registry = new RouterRegistry()
    registry.register('r-wh')
    let releaseDispatch!: () => void
    const injectSpy = vi.fn(() => new Promise<void>((res) => { releaseDispatch = res }))
    const router = new TriggerRouter({ registry, bridge: { inject: injectSpy }, resolveSessionWorkspace: () => undefined })
    const secret = 'wh-secret'
    const nowMs = 1_780_000_000_000
    const ts = String(Math.floor(nowMs / 1000))
    const sign = (idem: string, body: string) =>
      `sha256=${createHmac('sha256', secret).update(`${ts}\n${idem}\n${body}`, 'utf8').digest('hex')}`

    const handler = createWebhookHandler({
      config: {
        enabled: true,
        secret,
        maxBodyBytes: 256,
        rateLimitPerMin: 2,
        triggers: [{ id: 'hook-1', routerSessionId: 'r-wh' }],
      },
      router,
      now: () => nowMs,
    })

    const sendReq = (headers: Record<string, string>, body: string, overBig = false) => {
      const req = new EventEmitter() as IncomingMessage & { destroy: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn> }
      req.method = 'POST'
      req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
      req.destroy = vi.fn(() => req)
      req.pause = vi.fn(() => req)
      let status = 0
      let resBody = ''
      const res = {
        writableEnded: false,
        writeHead: (c: number) => { status = c; return res },
        end: (s?: string) => { if (s) resBody += s; res.writableEnded = true },
      } as unknown as ServerResponse & { writableEnded: boolean }
      const p = handler(req, res).then(() => ({ status, json: resBody ? JSON.parse(resBody) : null, destroyed: req.destroy.mock.calls.length }))
      queueMicrotask(() => {
        if (overBig) req.emit('data', Buffer.from('a'.repeat(300), 'utf8'))
        else {
          req.emit('data', Buffer.from(body, 'utf8'))
          req.emit('end')
        }
      })
      return p
    }

    // 1. Unauthenticated probes MUST NOT consume the 2/min rate limit quota.
    for (let i = 0; i < 4; i++) {
      const bad = await sendReq({ 'x-timestamp': ts, 'x-idempotency-key': `bad-${i}`, 'x-signature-256': 'bad' }, '{}')
      expect(bad.status).toBe(401)
    }

    // 2. Oversized body returns 413 cleanly without calling req.destroy().
    const r413 = await sendReq({ 'x-timestamp': ts, 'x-idempotency-key': 'big' }, '', true)
    expect(r413.status).toBe(413)
    expect(r413.destroyed).toBe(0)

    // 3. Two concurrent requests with the same X-Idempotency-Key only trigger inject ONCE.
    const validBody = JSON.stringify({ triggerId: 'hook-1', text: 'hello' })
    const sig = sign('idem-concurrent', validBody)
    const reqA = sendReq({ 'x-timestamp': ts, 'x-idempotency-key': 'idem-concurrent', 'x-signature-256': sig }, validBody)
    const reqB = sendReq({ 'x-timestamp': ts, 'x-idempotency-key': 'idem-concurrent', 'x-signature-256': sig }, validBody)
    await new Promise((r) => setTimeout(r, 10))
    expect(injectSpy).toHaveBeenCalledTimes(1)
    releaseDispatch()
    const [resA, resB] = await Promise.all([reqA, reqB])
    expect([resA.status, resB.status].sort()).toEqual([200, 202])
  })
})

describe('Medium Priority v1.5 & previous tail fixes', () => {
  it('scripts skip dedup on lossy stdout and clamp overflow timers safely', async () => {
    const registry = new RouterRegistry()
    registry.register('r-1')
    const inject = vi.fn(async () => {})
    const router = new TriggerRouter({ registry, bridge: { inject }, resolveSessionWorkspace: () => '/repo' })
    const recordedMs: number[] = []
    const runner = startScriptTriggers({
      ctx: {
        get: (n: string) => (n === 'subprocess' ? {
          resolveExecutable: async (c: string) => c,
          spawn: () => ({
            done: Promise.resolve({ exitCode: 0, signal: null }),
            collected: {
              stdout: { readFrom: () => ({ text: 'tail output', nextOffset: 20_000, lossy: true }) },
              stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) },
            },
            terminate: vi.fn(),
            waitForExit: vi.fn(async () => {}),
          }),
        } : undefined),
      },
      scripts: [{ id: 'big', command: 'cat', intervalMs: 9_999_999_999, routerSessionId: 'r-1' }],
      router,
      scheduleInterval: (_fn, ms) => { recordedMs.push(ms); return () => {} },
    })
    expect(recordedMs[0]).toBeLessThanOrEqual(2_147_483_647)
    expect(await runner.runOnce('big')).toBe('delivered')
    expect(await runner.runOnce('big')).toBe('delivered') // lossy stream never silently dedups!
    runner.dispose()
  })

  it('cron wildcard only triggers for literal *; agent-classifier resets Reviewer -> Worker on shared preset', () => {
    const sched = parseCron('0 0 */2 * 1')
    expect(sched.domWildcard).toBe(false)
    expect(sched.dowWildcard).toBe(false)
    const schedComma = parseCron('0 0 *,5 * 1')
    expect(schedComma.domWildcard).toBe(false)
    // With domWildcard false & dowWildcard false, 2026-06-01 is Monday (dow=1) & day=1 (matches */2 = 1,3,5...)
    expect(matchesCron(sched, new Date(2026, 5, 1, 0, 0))).toBe(true)

    const store = new TaskStore()
    const registry = new RouterRegistry()
    const relay = new ReportRelay(store, { inject: async () => {} } as never, () => '')
    const cfg = { maxWorkers: 2, routerPreset: 'router-p', workerPreset: 'worker-p', roleMap: {} } as never
    let reviewSessionActive = true
    const reviewDisposer = vi.fn()
    const classifier = createAgentClassifier({
      ctx: { tools: { get: () => ({}) } },
      store,
      cfg,
      registry,
      relay,
      workDirs: new Map(),
      flushSlowPathFor: () => {},
      review: {
        getSession: (id) => (reviewSessionActive && id === 'shared-s' ? { taskId: 't1', runId: 'rev-1' } : undefined),
        toolDef: makeReviewReportTool({ submitReport: async () => ({}) }),
      },
      onError: () => {},
    })
    const restrict = vi.fn(() => () => {})
    const register = vi.fn(() => reviewDisposer)
    const agent = { session: { id: 'shared-s' }, ctx: { tools: { restrict, register }, systemPrompt: { section: () => () => {} } } }
    classifier.classifyFromAgent(agent, 'worker-p')
    expect(register).toHaveBeenCalledTimes(1)

    reviewSessionActive = false
    classifier.classifyFromAgent(agent, 'worker-p')
    expect(reviewDisposer).toHaveBeenCalledTimes(1)
  })

  it('notify announces waiting -> ready transitions and approval-preview redacts AWS SigV4 with semicolons', async () => {
    expect(
      redactString('Authorization: AWS4-HMAC-SHA256 Credential=AKIA/1, SignedHeaders=host;x-amz-date, Signature=deadbeef1234'),
    ).toBe('Authorization: AWS4-HMAC-SHA256 ***')

    const notes: Array<{ title: string }> = []
    const origWin = globalThis.window
    const local = new Map<string, string>()
    const Notification = Object.assign(
      vi.fn(function (this: unknown, title: string) { notes.push({ title }) }),
      { permission: 'granted', requestPermission: vi.fn(async () => 'granted') },
    )
    ;(globalThis as Record<string, unknown>).window = {
      Notification,
      localStorage: { getItem: (k: string) => local.get(k) ?? null, setItem: (k: string, v: string) => { local.set(k, v) } },
    }
    try {
      await setNotificationsEnabled(true)
      const mk = (state: PanelTask['state'], quietMode = false): PanelSnapshot => ({
        running: 0, maxWorkers: 2, queued: 0, needsHuman: 0, quietMode,
        tasks: [{ id: 'tw', type: 'general', state, elapsedMs: 10, needsHuman: false, stoppedByHuman: false }],
      })
      observeSnapshot(mk('running'))
      observeSnapshot(mk('waiting'))
      observeSnapshot(mk('ready'))
      expect(notes.map((n) => n.title)).toEqual(['等待决策 · tw', '任务完成 · tw'])
    } finally {
      ;(globalThis as Record<string, unknown>).window = origWin
    }
  })

  it('RouterWorkerPanel.setQuietMode ignores invalid input without flipping state', async () => {
    const store = new TaskStore()
    const onSetQuietMode = vi.fn(async () => ({ quietMode: true, flushedTasks: 0 }))
    const remote = new RouterWorkerPanel(new Context(), {
      store,
      cfg: { maxWorkers: 2 },
      quietState: () => ({ quietMode: true }),
      onSetQuietMode,
    } as never)
    const res = await remote.setQuietMode('invalid-value')
    expect(res).toEqual({ quietMode: true, flushedTasks: 0 })
    expect(onSetQuietMode).not.toHaveBeenCalled()
  })
})
