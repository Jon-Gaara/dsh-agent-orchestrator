// tests/session-bridge.spec.ts
//
// All tests use a FAKE ctx (vi.fn()) and never a real DSH session.
// Expected call arguments follow research/api-contract.md "最高风险结论":
//   SessionCreateRequest = { workspaceId?, cwd?, sessionId?, agentPreset? }  (NO title)
//   SessionPromptRequest = { requestId, sessionId, mode: 'queue'|'steer', content: PromptContentPart[] }
//   cancel({ sessionId })
import { describe, it, expect, vi } from 'vitest'
import type {
  SessionCreateRequest,
  SessionCreateValue,
  SessionPromptRequest,
  SessionPromptValue,
  SessionRenameRequest,
  SessionCancelRequest,
  SessionCancelValue,
  SessionController,
} from '@deepseek-ai/dsh-api-session-controller'
import type { Context } from '@deepseek-ai/cordis'
import { SessionBridge } from '../src/host/session-bridge.ts'

// `ApiSessionAgentResult` is NOT re-exported from the package root (index.d.ts
// imports it privately and the `./agent` subpath has no export entry), so it is
// derived from the real service signature rather than hand-mirrored.
type ApiSessionAgentResult = Awaited<ReturnType<SessionController['resolveAgent']>>

// The fakes are typed with the REAL request/response types so that a future
// `.d.ts` change to SessionCreateRequest / SessionPromptRequest breaks these
// tests instead of leaving them green against a stale hand-written shape.
const makeCtx = () => {
  const controller = {
    // SessionCreateValue = { sessionId, agentPreset? }
    create: vi.fn(
      async (_request: SessionCreateRequest): Promise<SessionCreateValue> => ({
        sessionId: 'sess-1' as SessionCreateValue['sessionId'],
        agentPreset: 'worker-preset',
      }),
    ),
    // SessionPromptValue = { accepted: true }; signal is the required 2nd arg
    prompt: vi.fn(
      async (_request: SessionPromptRequest, _signal: AbortSignal): Promise<SessionPromptValue> => ({
        accepted: true,
      }),
    ),
    // SessionCancelValue = { accepted: true }, synchronous
    cancel: vi.fn((_request: SessionCancelRequest): SessionCancelValue => ({ accepted: true })),
    // SessionRenameValue = { title, seq }
    rename: vi.fn(async (request: SessionRenameRequest) => ({ title: request.title, seq: 3 })),
    // ApiSessionAgentResult = { agent } | { error }; a stand-in Agent object is
    // enough to prove the union is unwrapped, so one cast builds it.
    resolveAgent: vi.fn(
      async (_sessionId: string): Promise<ApiSessionAgentResult> =>
        ({ agent: { id: 'agent-1' } }) as unknown as ApiSessionAgentResult,
    ),
  }
  // A test double is deliberately partial, so one cast builds the fake Context.
  return { ctx: { sessionController: controller } as unknown as Context, controller }
}

describe('SessionBridge.createWorkerSession', () => {
  it('creates a session with the worker preset and per-task cwd', async () => {
    const { ctx, controller } = makeCtx()
    const bridge = new SessionBridge(ctx)

    const id = await bridge.createWorkerSession('task-a', 'dsh-router-worker-worker', '/w/task-a')

    expect(controller.create).toHaveBeenCalledTimes(1)
    expect(controller.create).toHaveBeenCalledWith({
      agentPreset: 'dsh-router-worker-worker',
      cwd: '/w/task-a',
    })
    expect(id).toBe('sess-1')
  })

  it('never sends a title in the create request (title lives on rename)', async () => {
    const { ctx, controller } = makeCtx()
    const bridge = new SessionBridge(ctx)

    await bridge.createWorkerSession('task-a', 'worker-preset', '/w/task-a')

    const request: SessionCreateRequest = controller.create.mock.calls[0][0]
    expect(Object.keys(request).sort()).toEqual(['agentPreset', 'cwd'])
    expect(request).not.toHaveProperty('title')
  })

  it('surfaces the created session id even when the host reports the preset back', async () => {
    const { ctx, controller } = makeCtx()
    controller.create.mockResolvedValueOnce({
      sessionId: 'sess-42' as SessionCreateValue['sessionId'],
    })
    const bridge = new SessionBridge(ctx)

    await expect(bridge.createWorkerSession('task-b', 'worker-preset', '/w/task-b')).resolves.toBe(
      'sess-42',
    )
  })

  // Defensive guard, not a contract claim: SessionCreateValue guarantees
  // `sessionId`, so this only fires on Host/version skew.
  it('fails loudly when the host create returns no session id', async () => {
    const { ctx, controller } = makeCtx()
    controller.create.mockResolvedValueOnce({} as unknown as SessionCreateValue)
    const bridge = new SessionBridge(ctx)

    await expect(bridge.createWorkerSession('task-c', 'worker-preset', '/w/task-c')).rejects.toThrow(
      /no sessionId/i,
    )
  })

  it('fails with an actionable error when the deployment has no sessionController', async () => {
    // Deliberately a profile without the service, i.e. a partial Context.
    const bridge = new SessionBridge({} as unknown as Context)

    await expect(bridge.createWorkerSession('task-a', 'worker-preset', '/w/task-a')).rejects.toThrow(
      /sessionController/,
    )
  })

  it('rejects an empty cwd instead of creating a misplaced session', async () => {
    const { ctx, controller } = makeCtx()
    const bridge = new SessionBridge(ctx)

    await expect(bridge.createWorkerSession('task-a', 'worker-preset', '  ')).rejects.toThrow(/cwd/i)
    expect(controller.create).not.toHaveBeenCalled()
  })

  it('rejects an empty agentPreset instead of falling back to the deployment default', async () => {
    const { ctx, controller } = makeCtx()
    const bridge = new SessionBridge(ctx)

    await expect(bridge.createWorkerSession('task-a', '', '/w/task-a')).rejects.toThrow(
      /agentPreset/i,
    )
    expect(controller.create).not.toHaveBeenCalled()
  })
})

describe('SessionBridge.inject', () => {
  it('injects a text part into an arbitrary session inbox', async () => {
    const { ctx, controller } = makeCtx()
    const bridge = new SessionBridge(ctx)

    await bridge.inject('sess-1', 'hello')

    expect(controller.prompt).toHaveBeenCalledTimes(1)
    // `mock.calls` is nominally typed, so no cast is needed here.
    const request = controller.prompt.mock.calls[0][0]
    expect(request).toMatchObject({
      sessionId: 'sess-1',
      mode: 'queue',
      content: [{ type: 'text', text: 'hello' }],
    })
    expect(typeof request.requestId).toBe('string')
    expect(request.requestId.length).toBeGreaterThan(0)
    // The Host requires an AbortSignal as the second argument.
    expect(controller.prompt.mock.calls[0][1]).toBeInstanceOf(AbortSignal)
  })

  it('wraps the plain string content as a single text content part', async () => {
    const { ctx, controller } = makeCtx()
    const bridge = new SessionBridge(ctx)

    await bridge.inject('sess-1', 'multi\nline 内容')

    const request = controller.prompt.mock.calls[0][0]
    expect(request.content).toEqual([{ type: 'text', text: 'multi\nline 内容' }])
    expect(Array.isArray(request.content)).toBe(true)
  })

  it('mints a fresh requestId for every inject call', async () => {
    const { ctx, controller } = makeCtx()
    const bridge = new SessionBridge(ctx)

    await bridge.inject('sess-1', 'first')
    await bridge.inject('sess-1', 'second')

    const first = controller.prompt.mock.calls[0][0].requestId
    const second = controller.prompt.mock.calls[1][0].requestId
    expect(first).not.toBe(second)
  })

  it('defaults to queue mode so a running turn is never interrupted', async () => {
    const { ctx, controller } = makeCtx()
    const bridge = new SessionBridge(ctx)

    await bridge.inject('sess-1', 'hello')

    expect(controller.prompt.mock.calls[0][0].mode).toBe('queue')
  })

  it('passes steer through when the caller asks to redirect a running turn', async () => {
    const { ctx, controller } = makeCtx()
    const bridge = new SessionBridge(ctx)

    await bridge.inject('sess-1', 'x', 'steer')

    expect(controller.prompt).toHaveBeenCalledTimes(1)
    const request = controller.prompt.mock.calls[0][0]
    expect(request.mode).toBe('steer')
    // The rest of the shape is identical to the queue path.
    expect(request).toMatchObject({
      sessionId: 'sess-1',
      content: [{ type: 'text', text: 'x' }],
    })
  })

  it('rejects an empty sessionId instead of prompting a blank target', async () => {
    const { ctx, controller } = makeCtx()
    const bridge = new SessionBridge(ctx)

    await expect(bridge.inject('', 'hello')).rejects.toThrow(/sessionId/i)
    expect(controller.prompt).not.toHaveBeenCalled()
  })

  it('rejects empty content instead of sending a whitespace-only prompt', async () => {
    const { ctx, controller } = makeCtx()
    const bridge = new SessionBridge(ctx)

    await expect(bridge.inject('sess-1', '   ')).rejects.toThrow(/non-whitespace/i)
    expect(controller.prompt).not.toHaveBeenCalled()
  })

  it('rejects when the host does not acknowledge the prompt', async () => {
    const { ctx, controller } = makeCtx()
    controller.prompt.mockResolvedValueOnce({ accepted: false } as unknown as SessionPromptValue)
    const bridge = new SessionBridge(ctx)

    await expect(bridge.inject('sess-1', 'hello')).rejects.toThrow(/prompt/i)
  })
})

describe('SessionBridge.cancel', () => {
  it('cancels a running turn by session id', () => {
    const { ctx, controller } = makeCtx()
    const bridge = new SessionBridge(ctx)

    bridge.cancel('sess-1')

    expect(controller.cancel).toHaveBeenCalledTimes(1)
    expect(controller.cancel).toHaveBeenCalledWith({ sessionId: 'sess-1' })
  })
})

describe('SessionBridge.resolveAgent', () => {
  it('unwraps the resolved agent from the host result', async () => {
    const { ctx, controller } = makeCtx()
    const bridge = new SessionBridge(ctx)

    await expect(bridge.resolveAgent('sess-1')).resolves.toEqual({ id: 'agent-1' })
    expect(controller.resolveAgent).toHaveBeenCalledWith('sess-1')
  })

  it('throws the host failure instead of returning a silent error result', async () => {
    const { ctx, controller } = makeCtx()
    controller.resolveAgent.mockResolvedValueOnce({
      error: { message: 'Session not found' },
    } as unknown as ApiSessionAgentResult)
    const bridge = new SessionBridge(ctx)

    await expect(bridge.resolveAgent('gone')).rejects.toThrow(/Session not found/)
  })
})

describe('SessionBridge.rename (title, since create has no title field)', () => {
  it('renames the session through a separate host call', async () => {
    const { ctx, controller } = makeCtx()
    const bridge = new SessionBridge(ctx)

    await bridge.rename('sess-1', 'Worker task-a')

    expect(controller.rename).toHaveBeenCalledWith({ sessionId: 'sess-1', title: 'Worker task-a' })
  })

  // A Worker session is listed in the GUI only through a Workspace. Creating it
  // with the per-task cwd alone left every Worker session unattached, so the
  // panel's "open Worker session" opened a blank conversation.
  it('attaches a new worker session to the owning workspace', async () => {
    const attachSession = vi.fn(async (_id: string) => undefined)
    const sessionIds: string[] = []
    const workspace = {
      attachSession: async (id: string) => {
        await attachSession(id)
        sessionIds.push(id)
      },
      get sessionIds() { return sessionIds },
    }
    const resolveByPath = vi.fn(async () => workspace)
    // `workspaceRegistry` must be a DECLARED service on the context: Cordis
    // refuses to read an undeclared one ("cannot get property ... without
    // inject"), so the fake exposes it as a property, not through ctx.get.
    const ctx = {
      sessionController: { create: vi.fn(async () => ({ sessionId: 'sess-new' })) },
      workspaceRegistry: { resolveByPath },
    } as never

    const bridge = new SessionBridge(ctx)
    const id = await bridge.createWorkerSession('task-1', 'preset-w', 'C:/ws/tasks/task-1', 'C:/ws')
    expect(id).toBe('sess-new')
    expect(resolveByPath).toHaveBeenCalledWith('C:/ws')
    expect(attachSession).toHaveBeenCalledWith('sess-new')

    // No workspace root supplied: nothing to attach (older callers/tests).
    resolveByPath.mockClear()
    await bridge.createWorkerSession('task-2', 'preset-w', 'C:/ws/tasks/task-2')
    expect(resolveByPath).not.toHaveBeenCalled()

    // A failing registry must NOT fail the launch.
    const broken = {
      sessionController: { create: vi.fn(async () => ({ sessionId: 'sess-3' })) },
      workspaceRegistry: { resolveByPath: async () => { throw new Error('registry down') } },
    } as never
    await expect(new SessionBridge(broken).createWorkerSession('task-3', 'p', 'C:/ws/tasks/3', 'C:/ws'))
      .resolves.toBe('sess-3')
  })
})
