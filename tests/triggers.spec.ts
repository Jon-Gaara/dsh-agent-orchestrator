import { describe, it, expect, vi } from 'vitest'
import { createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { parseCron, matchesCron, localMinuteKey } from '../src/core/cron.ts'
import { RouterRegistry } from '../src/host/router-registry.ts'
import {
  TriggerRouter,
  TRIGGER_IDEMPOTENCY_KEY,
  TRIGGER_QUEUE_KEY,
  TRIGGER_STATE_KEY,
} from '../src/host/trigger-routing.ts'
import { startScriptTriggers } from '../src/host/script-triggers.ts'
import {
  createWebhookHandler,
  registerWebhookRoute,
  WEBHOOK_ROUTE_PATH,
} from '../src/host/webhook-route.ts'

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

const makeFakeReq = (opts: {
  method?: string
  headers?: Record<string, string>
  body?: string
}): IncomingMessage => {
  const req = new EventEmitter() as IncomingMessage & { destroy: ReturnType<typeof vi.fn> }
  req.method = opts.method ?? 'POST'
  req.headers = Object.fromEntries(
    Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  )
  req.destroy = vi.fn(() => req)
  queueMicrotask(() => {
    if (opts.body !== undefined && opts.body.length > 0) {
      req.emit('data', Buffer.from(opts.body, 'utf8'))
    }
    req.emit('end')
  })
  return req
}

const makeFakeRes = () => {
  let status = 0
  let headers: Record<string, string> = {}
  let bodyText = ''
  const res = {
    writableEnded: false,
    writeHead: (code: number, hdrs?: Record<string, string>) => {
      status = code
      headers = hdrs ?? {}
      return res
    },
    end: (chunk?: string) => {
      if (chunk !== undefined) bodyText += chunk
      res.writableEnded = true
    },
  } as unknown as ServerResponse & { writableEnded: boolean }
  return {
    res,
    read: () => ({
      status,
      headers,
      json: bodyText.length > 0 ? JSON.parse(bodyText) as Record<string, unknown> : null,
    }),
  }
}

describe('cron matcher', () => {
  it('supports ranges, steps, lists, and 0/7 Sunday aliases in local time', () => {
    const schedule = parseCron('*/15 9-17 * * 0')
    expect(matchesCron(schedule, new Date(2026, 5, 7, 9, 0))).toBe(true) // Sun
    expect(matchesCron(schedule, new Date(2026, 5, 7, 9, 30))).toBe(true)
    expect(matchesCron(schedule, new Date(2026, 5, 7, 9, 31))).toBe(false)
    expect(matchesCron(schedule, new Date(2026, 5, 8, 9, 0))).toBe(false) // Mon

    const sun7 = parseCron('0 12 * * 7')
    expect(matchesCron(sun7, new Date(2026, 5, 7, 12, 0))).toBe(true)
    expect(localMinuteKey(new Date(2026, 5, 7, 9, 5))).toBe('2026-06-07 09:05')
  })
})

describe('TriggerRouter explicit routing & offline queue', () => {
  it('fails loudly with ambiguous-router when >1 active Routers share a workspace (no lastActive fallback)', async () => {
    const registry = new RouterRegistry()
    registry.register('r-1')
    registry.register('r-2')
    const inject = vi.fn(async () => {})
    const router = new TriggerRouter({
      registry,
      bridge: { inject },
      resolveSessionWorkspace: () => '/repo/app',
    })

    const res = await router.dispatch({
      triggerId: 't1',
      source: 'script',
      target: { workspace: '/repo/app' },
      message: 'changed',
    })
    expect(res).toEqual({ status: 'ambiguous-router', matches: 2 })
    expect(inject).not.toHaveBeenCalled()

    // Explicit routerSessionId disambiguates cleanly.
    const direct = await router.dispatch({
      triggerId: 't1',
      source: 'script',
      target: { workspace: '/repo/app', routerSessionId: 'r-1' },
      message: 'changed',
    })
    expect(direct).toEqual({ status: 'delivered', routerSessionId: 'r-1' })
    expect(inject).toHaveBeenCalledWith('r-1', 'changed')
  })

  it('persists offline triggers in trigger-queue-v1 and drains them when the target Router activates', async () => {
    const kv = memKv()
    const reg1 = new RouterRegistry()
    const inject1 = vi.fn(async () => {})
    const tr1 = new TriggerRouter({
      registry: reg1,
      bridge: { inject: inject1 },
      resolveSessionWorkspace: () => '/repo/app',
      kv,
    })

    const res = await tr1.dispatch({
      triggerId: 'watch-build',
      source: 'script',
      target: { workspace: '/repo/app', queueWhenOffline: true },
      message: 'build failed cleanly',
      now: Date.now(),
    })
    expect(res).toEqual({ status: 'queued' })
    expect(tr1.queuedCount).toBe(1)
    expect(kv.get(TRIGGER_QUEUE_KEY)).toBeTypeOf('string')

    // Simulated restart: restore into a new TriggerRouter instance, then register Router.
    const reg2 = new RouterRegistry()
    const inject2 = vi.fn(async () => {})
    const tr2 = new TriggerRouter({
      registry: reg2,
      bridge: { inject: inject2 },
      resolveSessionWorkspace: (id) => (id === 'r-online' ? '/repo/app' : undefined),
      kv,
    })
    await tr2.restore()
    expect(tr2.queuedCount).toBe(1)

    reg2.register('r-online')
    const drained = await tr2.drainForRouter('r-online')
    expect(drained).toBe(1)
    expect(inject2).toHaveBeenCalledWith('r-online', 'build failed cleanly')
    expect(tr2.queuedCount).toBe(0)
  })
})

describe('script triggers via ctx.subprocess', () => {
  it('disables fail-closed when ctx.subprocess is absent', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const registry = new RouterRegistry()
    const router = new TriggerRouter({ registry, bridge: { inject: vi.fn() }, resolveSessionWorkspace: () => undefined })
    const runner = startScriptTriggers({
      ctx: {},
      scripts: [{ id: 's1', command: 'echo', args: ['hi'], routerSessionId: 'r1' }],
      router,
    })
    expect(runner.active).toBe(false)
    expect(await runner.runOnce('s1')).toBe('skipped')
    warnSpy.mockRestore()
  })

  it('short-circuits empty output, deduplicates identical SHA-256 stdout, and stays silent on non-zero exit', async () => {
    const kv = memKv()
    const registry = new RouterRegistry()
    registry.register('r-1')
    const inject = vi.fn(async () => {})
    const router = new TriggerRouter({
      registry,
      bridge: { inject },
      resolveSessionWorkspace: () => '/repo',
      kv,
    })

    let nextRun = { exitCode: 0 as number | null, stdout: '', stderr: '' }
    const spawn = vi.fn(() => ({
      done: Promise.resolve({ exitCode: nextRun.exitCode, signal: null }),
      collected: {
        stdout: { readFrom: () => ({ text: nextRun.stdout, nextOffset: nextRun.stdout.length, lossy: false }) },
        stderr: { readFrom: () => ({ text: nextRun.stderr, nextOffset: nextRun.stderr.length, lossy: false }) },
      },
      terminate: vi.fn(async () => {}),
      waitForExit: vi.fn(async () => {}),
    }))

    const runner = startScriptTriggers({
      ctx: { get: (n: string) => (n === 'subprocess' ? { resolveExecutable: async (c: string) => c, spawn } : undefined) },
      scripts: [{ id: 'git-check', command: 'git', args: ['status', '--short'], routerSessionId: 'r-1' }],
      router,
      scheduleInterval: () => () => {},
    })
    expect(runner.active).toBe(true)

    // 1. Empty stdout -> silent (0 injects).
    expect(await runner.runOnce('git-check')).toBe('silent')
    expect(inject).not.toHaveBeenCalled()

    // 2. Non-empty stdout -> delivered and fingerprint persisted.
    nextRun = { exitCode: 0, stdout: 'M src/index.ts\n', stderr: '' }
    expect(await runner.runOnce('git-check')).toBe('delivered')
    expect(inject).toHaveBeenCalledTimes(1)
    expect(kv.get(TRIGGER_STATE_KEY)).toBeTypeOf('string')

    // 3. Same stdout again -> SHA-256 deduped (0 extra injects).
    expect(await runner.runOnce('git-check')).toBe('deduped')
    expect(inject).toHaveBeenCalledTimes(1)

    // 4. Non-zero exit -> fails cleanly without waking Router.
    nextRun = { exitCode: 2, stdout: 'fatal error output', stderr: 'boom' }
    expect(await runner.runOnce('git-check')).toBe('failed')
    expect(inject).toHaveBeenCalledTimes(1)

    runner.dispose()
  })
})

describe('anonymous webhook route & HMAC verification', () => {
  const sign = (secret: string, ts: string, idem: string, body: string) =>
    `sha256=${createHmac('sha256', secret).update(`${ts}\n${idem}\n${body}`, 'utf8').digest('hex')}`

  it('registers with auth: "anonymous" and fails closed (503) without secret', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const registered: Array<{ kind: string; path: string; auth: string; handler: unknown }> = []
    const ctx = {
      webServer: {
        register: (route: { kind: string; path: string; auth: string; handler: unknown }) => {
          registered.push(route)
          return () => {}
        },
      },
    } as never
    const router = new TriggerRouter({
      registry: new RouterRegistry(),
      bridge: { inject: vi.fn() },
      resolveSessionWorkspace: () => undefined,
    })

    registerWebhookRoute(ctx, { config: { enabled: true, secret: '' }, router })
    expect(registered).toHaveLength(1)
    expect(registered[0]!.path).toBe(WEBHOOK_ROUTE_PATH)
    expect(registered[0]!.auth).toBe('anonymous')

    const handler = registered[0]!.handler as (req: IncomingMessage, res: ServerResponse) => Promise<void>
    const out = makeFakeRes()
    await handler(makeFakeReq({ method: 'POST', body: '{}' }), out.res)
    expect(out.read().status).toBe(503)
    warnSpy.mockRestore()
  })

  it('enforces HMAC, timestamp window, body cap, whitelist, and persisted X-Idempotency-Key dedup', async () => {
    const kv = memKv()
    const registry = new RouterRegistry()
    registry.register('r-wh')
    const inject = vi.fn(async () => {})
    const router = new TriggerRouter({
      registry,
      bridge: { inject },
      resolveSessionWorkspace: () => undefined,
      kv,
    })
    const nowMs = 1_780_000_000_000
    const secret = 'top-secret-hmac-key'
    const handler = createWebhookHandler({
      config: {
        enabled: true,
        secret,
        maxBodyBytes: 2048,
        timestampToleranceMs: 300_000,
        rateLimitPerMin: 20,
        triggers: [{ id: 'ci-alert', routerSessionId: 'r-wh', prompt: 'Check CI alert' }],
      },
      router,
      now: () => nowMs,
    })

    // Wrong signature -> 401
    const body1 = JSON.stringify({ triggerId: 'ci-alert', text: 'build #42 failed' })
    const tsSec = String(Math.floor(nowMs / 1000))
    const rBadSig = makeFakeRes()
    await handler(makeFakeReq({
      headers: { 'x-timestamp': tsSec, 'x-idempotency-key': 'k-1', 'x-signature-256': 'sha256=' + '0'.repeat(64) },
      body: body1,
    }), rBadSig.res)
    expect(rBadSig.read().status).toBe(401)

    // Expired timestamp -> 401
    const staleTs = String(Math.floor((nowMs - 600_000) / 1000))
    const rStale = makeFakeRes()
    await handler(makeFakeReq({
      headers: { 'x-timestamp': staleTs, 'x-idempotency-key': 'k-1', 'x-signature-256': sign(secret, staleTs, 'k-1', body1) },
      body: body1,
    }), rStale.res)
    expect(rStale.read().status).toBe(401)

    // Oversized body -> 413
    const hugeBody = 'x'.repeat(3000)
    const rHuge = makeFakeRes()
    await handler(makeFakeReq({
      headers: { 'x-timestamp': tsSec, 'x-idempotency-key': 'k-big', 'x-signature-256': sign(secret, tsSec, 'k-big', hugeBody) },
      body: hugeBody,
    }), rHuge.res)
    expect(rHuge.read().status).toBe(413)

    // Unlisted triggerId -> 403
    const badTrigger = JSON.stringify({ triggerId: 'other-hook', text: 'hi' })
    const r403 = makeFakeRes()
    await handler(makeFakeReq({
      headers: { 'x-timestamp': tsSec, 'x-idempotency-key': 'k-403', 'x-signature-256': sign(secret, tsSec, 'k-403', badTrigger) },
      body: badTrigger,
    }), r403.res)
    expect(r403.read().status).toBe(403)

    // Valid request -> 202 delivered
    const rOk = makeFakeRes()
    await handler(makeFakeReq({
      headers: { 'x-timestamp': tsSec, 'x-idempotency-key': 'k-ok', 'x-signature-256': sign(secret, tsSec, 'k-ok', body1) },
      body: body1,
    }), rOk.res)
    expect(rOk.read().status).toBe(202)
    expect(inject).toHaveBeenCalledTimes(1)
    expect(kv.get(TRIGGER_IDEMPOTENCY_KEY)).toBeTypeOf('string')

    // Replay same X-Idempotency-Key -> 200 deduplicated without calling inject again
    const rDup = makeFakeRes()
    await handler(makeFakeReq({
      headers: { 'x-timestamp': tsSec, 'x-idempotency-key': 'k-ok', 'x-signature-256': sign(secret, tsSec, 'k-ok', body1) },
      body: body1,
    }), rDup.res)
    expect(rDup.read().status).toBe(200)
    expect(rDup.read().json).toMatchObject({ ok: true, deduplicated: true })
    expect(inject).toHaveBeenCalledTimes(1)
  })
})
