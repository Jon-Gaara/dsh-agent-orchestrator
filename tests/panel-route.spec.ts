/**
 * Write actions travel only over POST; reads still ride GET. A same-origin GET
 * (link prefetch, extension) must not stop, delete or approve anything.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { TaskStore } from '../src/core/store.ts'
import { registerPanelRoute, PANEL_ROUTE_PATH } from '../src/host/panel-route.ts'
import { callRemote } from '../src/client/api.ts'

const nodeAdapter = (handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) =>
  async (request: Request): Promise<Response> => {
    const parsedUrl = new URL(request.url)
    const req = new EventEmitter() as IncomingMessage
    req.method = request.method
    req.url = `${parsedUrl.pathname}${parsedUrl.search}`
    const hdrs: Record<string, string> = {}
    request.headers.forEach((v, k) => { hdrs[k.toLowerCase()] = v })
    req.headers = hdrs
    const body = request.method !== 'GET' && request.method !== 'HEAD' ? await request.text() : ''
    let status = 200
    const resHeaders: Record<string, string> = {}
    let out = ''
    const res = {
      writableEnded: false,
      writeHead: (code: number, h?: Record<string, string>) => {
        status = code
        Object.assign(resHeaders, h)
        return res
      },
      end: (chunk?: string) => {
        if (chunk !== undefined) out += chunk
        res.writableEnded = true
      },
    } as unknown as ServerResponse & { writableEnded: boolean }
    const promise = handler(req, res)
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      queueMicrotask(() => {
        if (body.length > 0) req.emit('data', Buffer.from(body, 'utf8'))
        req.emit('end')
      })
    }
    await promise
    return new Response(out, { status, headers: resHeaders })
  }

const setup = () => {
  let registeredRoute: {
    kind?: string
    path?: string
    auth?: string
    resource?: unknown
    handler?: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  } | undefined
  const ctx = {
    webServer: {
      register: (route: typeof registeredRoute) => {
        registeredRoute = route
        return () => {}
      },
    },
  } as never
  const store = new TaskStore()
  const task = store.createTask({ text: 'x', ref: 'r1' }, 'general')
  const onStopTask = vi.fn()
  const onSelectTarget = vi.fn()
  const answerApproval = vi.fn(() => true)
  const onStartReview = vi.fn(async (taskId: string) => ({ started: true, runId: 'rev-1', state: 'running', taskId }))
  const viewApprovalPreview = vi.fn((taskId: string, approvalId: string) =>
    approvalId === 'apr-1' ? { id: 'apr-1', toolName: 'bash', preview: '{"command":"ls"}' } : null,
  )
  registerPanelRoute(ctx, { store, cfg: { maxWorkers: 3 }, onStopTask, onSelectTarget, answerApproval, viewApprovalPreview, onStartReview } as never)
  expect(registeredRoute?.handler).toBeTypeOf('function')
  expect('resource' in (registeredRoute ?? {})).toBe(false)
  return { resource: nodeAdapter(registeredRoute!.handler!), store, task, onStopTask, onSelectTarget, answerApproval, viewApprovalPreview, onStartReview }
}

const url = (query = '') => `http://dsh.invalid${PANEL_ROUTE_PATH}${query}`

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('panel route method rules', () => {
  it('refuses write actions sent over GET', async () => {
    const h = setup()
    const res = await h.resource(new Request(url(`?action=stopTask&taskId=${h.task.id}`), { method: 'GET' }))
    expect(res.status).toBe(405)
    expect(h.onStopTask).not.toHaveBeenCalled()
  })

  it('accepts a write action as a JSON POST', async () => {
    const h = setup()
    const res = await h.resource(new Request(url(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'stopTask', args: { taskId: h.task.id } }),
    }))
    expect(res.status).toBe(200)
    expect(h.onStopTask).toHaveBeenCalledWith(h.task.id)
  })

  it('passes an empty selectTarget id as a clear', async () => {
    const h = setup()
    const res = await h.resource(new Request(url(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'selectTarget', args: { taskId: '' } }),
    }))
    expect(res.status).toBe(200)
    expect(h.onSelectTarget).toHaveBeenCalledWith(undefined)
  })

  it('keeps snapshot on GET and rejects malformed POST bodies', async () => {
    const h = setup()
    const snap = await h.resource(new Request(url('?action=snapshot'), { method: 'GET' }))
    expect(snap.status).toBe(200)
    const bad = await h.resource(new Request(url(), { method: 'POST', body: '{bad' }))
    expect(bad.status).toBe(400)
  })

  it('serves viewApprovalPreview on GET and forwards approvalId on POST answerApproval', async () => {
    const h = setup()
    const okPreview = await h.resource(
      new Request(url(`?action=viewApprovalPreview&taskId=${h.task.id}&approvalId=apr-1`), { method: 'GET' }),
    )
    expect(okPreview.status).toBe(200)
    expect(okPreview.headers.get('cache-control')).toBe('no-store')
    expect(await okPreview.json()).toEqual({ id: 'apr-1', toolName: 'bash', preview: '{"command":"ls"}' })

    const missing = await h.resource(
      new Request(url(`?action=viewApprovalPreview&taskId=${h.task.id}&approvalId=apr-missing`), { method: 'GET' }),
    )
    expect(missing.status).toBe(404)

    const ans = await h.resource(new Request(url(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'answerApproval', args: { taskId: h.task.id, decision: 'allow', approvalId: 'apr-1' } }),
    }))
    expect(ans.status).toBe(200)
    expect(h.answerApproval).toHaveBeenCalledWith(h.task.id, 'allow', 'apr-1')
  })

  it('refuses startReview over GET and accepts it over POST', async () => {
    const h = setup()
    const getRes = await h.resource(new Request(url(`?action=startReview&taskId=${h.task.id}`), { method: 'GET' }))
    expect(getRes.status).toBe(405)
    expect(h.onStartReview).not.toHaveBeenCalled()

    const postRes = await h.resource(new Request(url(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'startReview', args: { taskId: h.task.id } }),
    }))
    expect(postRes.status).toBe(200)
    expect(h.onStartReview).toHaveBeenCalledWith(h.task.id)
    expect(await postRes.json()).toMatchObject({ started: true, taskId: h.task.id, runId: 'rev-1', state: 'running' })
  })
})

describe('client transport method rules', () => {
  const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) =>
    new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))

  it('uses POST for writes and GET for reads', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockClear()
    await callRemote({} as never, 'stopTask', { taskId: 't1' })
    const [url1, init1] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url1).toBe('api/dsh-agent-orchestrator/panel')
    expect(init1.method).toBe('POST')
    expect(JSON.parse(String(init1.body))).toEqual({ action: 'stopTask', args: { taskId: 't1' } })

    await callRemote({} as never, 'snapshot')
    const [url2, init2] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(url2).toContain('action=snapshot')
    expect(init2.method).toBe('GET')

    await callRemote({} as never, 'startReview', { taskId: 't1' })
    const [url3, init3] = fetchMock.mock.calls[2] as [string, RequestInit]
    expect(url3).toBe('api/dsh-agent-orchestrator/panel')
    expect(init3.method).toBe('POST')
    expect(JSON.parse(String(init3.body))).toEqual({ action: 'startReview', args: { taskId: 't1' } })
  })
})