// tests/session-bridge.spec.ts
//
// All tests use a FAKE ctx (vi.fn()) and never a real DSH session.
// Expected call arguments follow research/api-contract.md "最高风险结论":
//   SessionCreateRequest = { workspaceId?, cwd?, sessionId?, agentPreset? }  (NO title)
//   SessionPromptRequest = { requestId, sessionId, mode: 'queue'|'steer', content: PromptContentPart[] }
//   cancel({ sessionId })
import { describe, it, expect, vi } from 'vitest'
import { SessionBridge } from '../src/host/session-bridge.ts'

// Argument types are spelled out so `mock.calls` is tuple-typed and typechecks
// under `strict` without `any` casts at every assertion site.
type CreateRequest = Record<string, unknown>
type PromptRequest = {
  requestId: string
  sessionId: string
  mode: 'queue' | 'steer'
  content: readonly { type: 'text'; text: string }[]
}
type RenameRequest = { sessionId: string; title: string }
type AgentResult = { agent: unknown } | { error: unknown }

const makeCtx = () => {
  const controller = {
    // SessionCreateValue = { sessionId, agentPreset? }
    create: vi.fn(async (_request: CreateRequest) => ({
      sessionId: 'sess-1',
      agentPreset: 'worker-preset',
    })),
    // SessionPromptValue = { accepted: true }
    prompt: vi.fn(async (_request: PromptRequest, _signal: AbortSignal) => ({
      accepted: true as const,
    })),
    // SessionCancelValue = { accepted: true }
    cancel: vi.fn((_request: { sessionId: string }) => ({ accepted: true as const })),
    // SessionRenameValue = { title, seq }
    rename: vi.fn(async (request: RenameRequest) => ({ title: request.title, seq: 3 })),
    // ApiSessionAgentResult = { agent } | { error }
    resolveAgent: vi.fn(async (_sessionId: string): Promise<AgentResult> => ({
      agent: { id: 'agent-1' },
    })),
  }
  return { ctx: { sessionController: controller } as any, controller }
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

    const request = controller.create.mock.calls[0][0] as Record<string, unknown>
    expect(Object.keys(request).sort()).toEqual(['agentPreset', 'cwd'])
    expect(request).not.toHaveProperty('title')
  })

  it('surfaces the created session id even when the host reports the preset back', async () => {
    const { ctx, controller } = makeCtx()
    controller.create.mockResolvedValueOnce({ sessionId: 'sess-42' } as any)
    const bridge = new SessionBridge(ctx)

    await expect(bridge.createWorkerSession('task-b', 'worker-preset', '/w/task-b')).resolves.toBe(
      'sess-42',
    )
  })

  // Defensive guard, not a contract claim: SessionCreateValue guarantees
  // `sessionId`, so this only fires on Host/version skew.
  it('fails loudly when the host create returns no session id', async () => {
    const { ctx, controller } = makeCtx()
    controller.create.mockResolvedValueOnce({} as any)
    const bridge = new SessionBridge(ctx)

    await expect(bridge.createWorkerSession('task-c', 'worker-preset', '/w/task-c')).rejects.toThrow(
      /no sessionId/i,
    )
  })

  it('fails with an actionable error when the deployment has no sessionController', async () => {
    const bridge = new SessionBridge({} as any)

    await expect(bridge.createWorkerSession('task-a', 'worker-preset', '/w/task-a')).rejects.toThrow(
      /sessionController/,
    )
  })
})

describe('SessionBridge.inject', () => {
  it('injects a text part into an arbitrary session inbox', async () => {
    const { ctx, controller } = makeCtx()
    const bridge = new SessionBridge(ctx)

    await bridge.inject('sess-1', 'hello')

    expect(controller.prompt).toHaveBeenCalledTimes(1)
    const request = controller.prompt.mock.calls[0][0] as Record<string, unknown>
    expect(request).toMatchObject({
      sessionId: 'sess-1',
      mode: 'queue',
      content: [{ type: 'text', text: 'hello' }],
    })
    expect(typeof request.requestId).toBe('string')
    expect((request.requestId as string).length).toBeGreaterThan(0)
    // The Host requires an AbortSignal as the second argument.
    expect(controller.prompt.mock.calls[0][1]).toBeInstanceOf(AbortSignal)
  })

  it('wraps the plain string content as a single text content part', async () => {
    const { ctx, controller } = makeCtx()
    const bridge = new SessionBridge(ctx)

    await bridge.inject('sess-1', 'multi\nline 内容')

    const request = controller.prompt.mock.calls[0][0] as { content: unknown }
    expect(request.content).toEqual([{ type: 'text', text: 'multi\nline 内容' }])
    expect(Array.isArray(request.content)).toBe(true)
  })

  it('mints a fresh requestId for every inject call', async () => {
    const { ctx, controller } = makeCtx()
    const bridge = new SessionBridge(ctx)

    await bridge.inject('sess-1', 'first')
    await bridge.inject('sess-1', 'second')

    const first = (controller.prompt.mock.calls[0][0] as { requestId: string }).requestId
    const second = (controller.prompt.mock.calls[1][0] as { requestId: string }).requestId
    expect(first).not.toBe(second)
  })

  it('rejects empty content instead of sending a whitespace-only prompt', async () => {
    const { ctx, controller } = makeCtx()
    const bridge = new SessionBridge(ctx)

    await expect(bridge.inject('sess-1', '   ')).rejects.toThrow(/non-whitespace/i)
    expect(controller.prompt).not.toHaveBeenCalled()
  })

  it('rejects when the host does not acknowledge the prompt', async () => {
    const { ctx, controller } = makeCtx()
    controller.prompt.mockResolvedValueOnce({ accepted: false } as any)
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
    controller.resolveAgent.mockResolvedValueOnce({ error: { message: 'Session not found' } } as any)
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
})
