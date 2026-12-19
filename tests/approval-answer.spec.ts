import { describe, it, expect, vi } from 'vitest'
import { TaskStore } from '../src/core/store.ts'

/**
 * Deciding an approval from the panel.
 *
 * The shipped approval UI renders inside the conversation composer, so a Worker
 * session whose transcript cannot be opened has NO way to answer — the Task
 * stalls forever. The plugin therefore answers `approval/request` itself and
 * exposes that decision to the panel, racing the native answerer so both remain
 * usable.
 *
 * These tests drive the real plugin activation and the real event dispatch, so
 * the ledger/wiring is exercised, not a mock of it.
 */
import * as plugin from '../src/index.ts'
import { makeTestCtx } from './fake-ctx.ts'

const bootWithApprovals = async () => {
  const fake = makeTestCtx()
  await plugin.apply(fake.ctx, {}, { onRuntime: (r) => { fake.ctx.__runtime = r } })
  return fake
}

/**
 * Fire `approval/request` the way the host does.
 *
 * The chain is built bottom-up: `bottom` is the innermost fallback (what the
 * approval service supplies when no listener claims the request), and each
 * listener wraps the previous one so its `next()` calls downstream.
 *
 * @returns the outermost promise, i.e. the outcome the service would receive.
 */
const fireApproval = (
  fake: ReturnType<typeof makeTestCtx>,
  sessionId: string,
  toolName: string,
  bottom: (req?: Record<string, unknown>) => Promise<unknown> = async () => 'unavailable',
  extra: Record<string, unknown> = {},
): Promise<unknown> => {
  const listeners = fake.ctx.__listeners.get('approval/request') ?? []
  const req: Record<string, unknown> = { agent: { id: sessionId }, toolName, ...extra }
  let downstream: () => Promise<unknown> = () => bottom(req)
  for (const fn of listeners) {
    const previous = downstream
    downstream = () => Promise.resolve(fn(req, previous))
  }
  return downstream()
}

const firePreExecute = async (
  fake: ReturnType<typeof makeTestCtx>,
  sessionId: string,
  toolName: string,
  callId: string,
  args: unknown,
): Promise<unknown> => {
  const listeners = fake.ctx.__listeners.get('tools/pre-execute') ?? []
  let downstream: () => Promise<unknown> = async () => ({ kind: 'ask' })
  for (const fn of listeners) {
    const previous = downstream
    downstream = () => Promise.resolve(fn({ agent: { session: { id: sessionId } }, name: toolName, callId, arguments: args }, previous))
  }
  return downstream()
}

const fireToolResult = (
  fake: ReturnType<typeof makeTestCtx>,
  sessionId: string,
  toolName: string,
  callId: string,
): void => {
  for (const fn of fake.ctx.__listeners.get('tools/result') ?? []) {
    fn({ agent: { session: { id: sessionId } }, name: toolName, callId })
  }
}

describe('panel approval answers', () => {
  it('answers an open request from the panel and clears the flag', async () => {
    const fake = await bootWithApprovals()
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r1' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments.length = 0
    task.assignments.push({ id: 'a1', taskId: task.id, state: 'running', workerSessionId: 'worker-1' } as never)

    // The approval hangs (the native UI nobody can reach never answers).
    let settled: string | undefined
    const pending = fireApproval(fake, 'worker-1', 'write').then((outcome) => {
      settled = String(outcome)
    })

    // The projection says a human is needed in the meantime.
    const snapshot = await fake.ctx.remote.routerWorkerPanel.snapshot()
    expect(snapshot.tasks[0].pendingApprovalTool).toBe('write')
    expect(snapshot.tasks[0].needsHuman).toBe(true)

    // The panel approves.
    const answer = await fake.ctx.remote.routerWorkerPanel.answerApproval(task.id, 'allow')
    expect(answer.answered).toBe(true)
    await pending
    expect(settled).toBe('allowed-once')

    // Settled: nothing is pending any more.
    const after = await fake.ctx.remote.routerWorkerPanel.snapshot()
    expect(after.tasks[0].pendingApprovalTool).toBeUndefined()
    expect(after.tasks[0].needsHuman).toBe(false)
  })

  it('rejects from the panel', async () => {
    const fake = await bootWithApprovals()
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r2' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments.length = 0
    task.assignments.push({ id: 'a2', taskId: task.id, state: 'running', workerSessionId: 'worker-2' } as never)

    let settled: string | undefined
    const pending = fireApproval(fake, 'worker-2', 'bash').then((outcome) => { settled = String(outcome) })
    await fake.ctx.remote.routerWorkerPanel.answerApproval(task.id, 'deny')
    await pending
    expect(settled).toBe('rejected')
  })

  it('reports that no request is open when the task has none', async () => {
    const fake = await bootWithApprovals()
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r3' }, 'general')

    const answer = await fake.ctx.remote.routerWorkerPanel.answerApproval(task.id, 'allow')
    expect(answer.answered).toBe(false)
  })

  it('leaves a Router approval to the shipped answerer', async () => {
    const fake = await bootWithApprovals()
    // No task owns this session, so the native path decides.
    const native = vi.fn(async () => 'allowed-once' as const)
    const outcome = await fireApproval(fake, 'router-session', 'write', native)
    expect(outcome).toBe('allowed-once')
    expect(native).toHaveBeenCalled()
  })
})
describe('approval timeout lifecycle', () => {
  // Each approval used to register a 10-minute timer and never cancel it, so a
  // request answered in one second still held a timer for ten minutes.
  it('cancels the timeout once the request is answered', async () => {
    const fake = makeTestCtx()
    await plugin.apply(fake.ctx, {}, { onRuntime: (r) => { fake.ctx.__runtime = r } })
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r-timer' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments.length = 0
    task.assignments.push({ id: 'a', taskId: task.id, state: 'running', workerSessionId: 'w-timer' } as never)

    const before = fake.timeouts.length
    let settled: string | undefined
    const pending = fireApproval(fake, 'w-timer', 'write').then((o) => { settled = String(o) })

    await runtime.relay ? undefined : undefined
    await fake.ctx.remote.routerWorkerPanel.answerApproval(task.id, 'deny')
    await pending

    expect(settled).toBe('rejected')
    const scheduled = fake.timeouts[before]
    expect(scheduled, 'a timeout was scheduled').toBeTruthy()
    expect(scheduled.canceled, 'and cancelled when the request settled').toBe(true)
  })
})

describe('parameter preview and concurrent approvals (v1.3)', () => {
  it('captures parameters across pre-execute -> approval/request (after waterfall ends) and serves preview on demand', async () => {
    const fake = await bootWithApprovals()
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r-pre' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments.length = 0
    task.assignments.push({ id: 'a', taskId: task.id, state: 'running', workerSessionId: 'w-pre' } as never)

    // Real DSH order: entire tools/pre-execute waterfall settles BEFORE approval/request fires.
    await firePreExecute(fake, 'w-pre', 'bash', 'call-1', {
      command: 'curl -H "Authorization: Bearer tok-secret-1" https://x.test?token=url-secret',
    })

    const pending = fireApproval(fake, 'w-pre', 'bash', async () => 'unavailable', {
      callId: 'call-1',
      displayReason: { en: 'Run shell command', 'zh-CN': '需要执行 shell 命令' },
    })

    const snap = await fake.ctx.remote.routerWorkerPanel.snapshot()
    const list = snap.tasks[0].pendingApprovals
    expect(list).toHaveLength(1)
    expect(list![0].toolName).toBe('bash')
    expect(list![0].reason).toBe('需要执行 shell 命令')
    expect(list![0].summary).toContain('Bearer ***')
    expect(list![0].summary).not.toContain('tok-secret-1')
    expect(list![0].hasPreview).toBe(true)
    // Snapshot itself must NOT carry the full preview payload.
    expect((list![0] as Record<string, unknown>).preview).toBeUndefined()

    const detail = await fake.ctx.remote.routerWorkerPanel.viewApprovalPreview(task.id, list![0].id)
    expect(detail).not.toBeNull()
    expect(detail!.preview).toContain('Bearer ***')
    expect(detail!.preview).toContain('token=***')
    expect(detail!.preview).not.toContain('url-secret')

    await fake.ctx.remote.routerWorkerPanel.answerApproval(task.id, 'allow', list![0].id)
    await pending
    fireToolResult(fake, 'w-pre', 'bash', 'call-1')
  })

  it('isolates identical provider callIds across different sessions', async () => {
    const fake = await bootWithApprovals()
    const runtime = fake.runtime()!
    const tA = runtime.store.createTask({ text: 'a', ref: 'ra' }, 'general')
    const tB = runtime.store.createTask({ text: 'b', ref: 'rb' }, 'general')
    runtime.store.transition(tA.id, 'running', 'router')
    runtime.store.transition(tB.id, 'running', 'router')
    tA.assignments[0].workerSessionId = 'w-A'
    tB.assignments[0].workerSessionId = 'w-B'

    await firePreExecute(fake, 'w-A', 'bash', 'shared-call-1', { command: 'echo sessionA' })
    await firePreExecute(fake, 'w-B', 'bash', 'shared-call-1', { command: 'echo sessionB' })

    const pA = fireApproval(fake, 'w-A', 'bash', async () => 'unavailable', { callId: 'shared-call-1' })
    const pB = fireApproval(fake, 'w-B', 'bash', async () => 'unavailable', { callId: 'shared-call-1' })

    const snap = await fake.ctx.remote.routerWorkerPanel.snapshot()
    const rowA = snap.tasks.find((t: any) => t.id === tA.id)!
    const rowB = snap.tasks.find((t: any) => t.id === tB.id)!
    expect(rowA.pendingApprovals![0].summary).toBe('echo sessionA')
    expect(rowB.pendingApprovals![0].summary).toBe('echo sessionB')

    await fake.ctx.remote.routerWorkerPanel.answerApproval(tA.id, 'allow', rowA.pendingApprovals![0].id)
    await fake.ctx.remote.routerWorkerPanel.answerApproval(tB.id, 'deny', rowB.pendingApprovals![0].id)
    expect(await pA).toBe('allowed-once')
    expect(await pB).toBe('rejected')
  })

  it('tracks concurrent approvals on the same Task independently and refuses blind answers without approvalId', async () => {
    const fake = await bootWithApprovals()
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r-conc' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'w-conc'

    await firePreExecute(fake, 'w-conc', 'bash', 'c1', { command: 'npm test' })
    await firePreExecute(fake, 'w-conc', 'write', 'c2', { file_path: 'out.txt', content: 'hi' })

    const p1 = fireApproval(fake, 'w-conc', 'bash', async () => 'unavailable', { callId: 'c1' })
    const p2 = fireApproval(fake, 'w-conc', 'write', async () => 'unavailable', { callId: 'c2' })

    const snap = await fake.ctx.remote.routerWorkerPanel.snapshot()
    const approvals = snap.tasks[0].pendingApprovals!
    expect(approvals).toHaveLength(2)
    expect(approvals.map((a: any) => a.toolName)).toEqual(['bash', 'write'])

    // Blind answer without approvalId is refused while 2 approvals are open.
    const blind = await fake.ctx.remote.routerWorkerPanel.answerApproval(task.id, 'allow')
    expect(blind.answered).toBe(false)

    // Answering the 2nd approval by its opaque id leaves the 1st open.
    const ans2 = await fake.ctx.remote.routerWorkerPanel.answerApproval(task.id, 'deny', approvals[1].id)
    expect(ans2.answered).toBe(true)
    expect(await p2).toBe('rejected')

    const mid = await fake.ctx.remote.routerWorkerPanel.snapshot()
    expect(mid.tasks[0].pendingApprovals).toHaveLength(1)
    expect(mid.tasks[0].pendingApprovals![0].id).toBe(approvals[0].id)

    const ans1 = await fake.ctx.remote.routerWorkerPanel.answerApproval(task.id, 'allow', approvals[0].id)
    expect(ans1.answered).toBe(true)
    expect(await p1).toBe('allowed-once')
  })

  it('cleans up captured call parameters on tools/result for calls without approval', async () => {
    const fake = await bootWithApprovals()
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r-clean' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'w-clean'

    await firePreExecute(fake, 'w-clean', 'bash', 'c-fast', { command: 'echo ok' })
    fireToolResult(fake, 'w-clean', 'bash', 'c-fast')

    // Subsequent approval with same callId (without a new pre-execute) must not see stale args.
    const pending = fireApproval(fake, 'w-clean', 'bash', async () => 'unavailable', { callId: 'c-fast' })
    const snap = await fake.ctx.remote.routerWorkerPanel.snapshot()
    expect(snap.tasks[0].pendingApprovals![0].hasPreview).toBe(false)
    expect(snap.tasks[0].pendingApprovals![0].summary).toBeUndefined()

    await fake.ctx.remote.routerWorkerPanel.answerApproval(task.id, 'allow', snap.tasks[0].pendingApprovals![0].id)
    await pending
  })

  it('does not build previews for non-approval calls in pre-execute and contains malformed arguments safely', async () => {
    const fake = await bootWithApprovals()
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r-lazy' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'w-lazy'

    // An argument object whose getter throws if eagerly traversed in pre-execute.
    const explosiveArgs = Object.defineProperty({}, 'command', {
      enumerable: true,
      get() { throw new Error('unexpected eager read') },
    })

    // Non-approval call: pre-execute must not throw or eagerly read arguments.
    await expect(firePreExecute(fake, 'w-lazy', 'bash', 'c-ok', explosiveArgs)).resolves.toEqual({ kind: 'ask' })
    fireToolResult(fake, 'w-lazy', 'bash', 'c-ok')

    // Even if approval/request runs with an unserializable/throwing getter, approval still proceeds.
    await firePreExecute(fake, 'w-lazy', 'bash', 'c-bad', explosiveArgs)
    const pending = fireApproval(fake, 'w-lazy', 'bash', async () => 'unavailable', { callId: 'c-bad' })
    const snap = await fake.ctx.remote.routerWorkerPanel.snapshot()
    expect(snap.tasks[0].pendingApprovals).toHaveLength(1)
    await fake.ctx.remote.routerWorkerPanel.answerApproval(task.id, 'allow', snap.tasks[0].pendingApprovals![0].id)
    expect(await pending).toBe('allowed-once')
  })

  it('aborts downstream signal to dismiss native session card when panel answers without aborting caller signal', async () => {
    const fake = await bootWithApprovals()
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r-dismiss' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'w-dismiss'

    const callerController = new AbortController()
    let reqRef: Record<string, unknown> | undefined
    let downstreamSignal: AbortSignal | undefined
    let downstreamRejected = false

    const pending = fireApproval(
      fake,
      'w-dismiss',
      'bash',
      (req) => new Promise((_resolve, reject) => {
        reqRef = req
        downstreamSignal = req?.signal as AbortSignal | undefined
        downstreamSignal?.addEventListener('abort', () => {
          downstreamRejected = true
          reject(new Error('Remote event was cancelled'))
        }, { once: true })
      }),
      { signal: callerController.signal },
    )

    expect(downstreamSignal).toBeInstanceOf(AbortSignal)
    expect(downstreamSignal).not.toBe(callerController.signal)
    expect(downstreamSignal?.aborted).toBe(false)

    const ans = await fake.ctx.remote.routerWorkerPanel.answerApproval(task.id, 'allow')
    expect(ans.answered).toBe(true)
    expect(await pending).toBe('allowed-once')
    expect(downstreamSignal?.aborted).toBe(true)
    expect((downstreamSignal?.reason as { name?: string } | undefined)?.name).toBe('AbortError')
    expect(downstreamRejected).toBe(true)
    expect(reqRef?.signal).toBe(callerController.signal)
    expect(callerController.signal.aborted).toBe(false)
  })

  it('short-circuits pre-aborted caller signal without entering pendingById or calling downstream', async () => {
    const fake = await bootWithApprovals()
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r-pre-abort' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'w-pre-abort'

    const callerController = new AbortController()
    callerController.abort(new Error('already cancelled'))
    const downstream = vi.fn(async () => 'allowed-once')

    const outcome = await fireApproval(fake, 'w-pre-abort', 'bash', downstream, {
      callId: 'c-pre-abort',
      signal: callerController.signal,
    })

    expect(outcome).toBe('cancelled')
    expect(downstream).not.toHaveBeenCalled()
    expect((await fake.ctx.remote.routerWorkerPanel.snapshot()).tasks[0].pendingApprovals ?? []).toHaveLength(0)
  })

  it('aborts downstream signal with AbortError on timeout and does not abort when native wins', async () => {
    const fake = await bootWithApprovals()
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r-timeout' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'w-timeout'

    // Timeout path
    const before = fake.timeouts.length
    const timeoutCaller = new AbortController()
    let timeoutReq: Record<string, unknown> | undefined
    let timeoutDownstream: AbortSignal | undefined
    const pTimeout = fireApproval(
      fake,
      'w-timeout',
      'bash',
      (req) => {
        timeoutReq = req
        timeoutDownstream = req?.signal as AbortSignal | undefined
        return new Promise(() => {})
      },
      { signal: timeoutCaller.signal },
    )
    fake.timeouts[before].fn()
    expect(await pTimeout).toBe('unavailable')
    expect(timeoutDownstream?.aborted).toBe(true)
    expect((timeoutDownstream?.reason as { name?: string } | undefined)?.name).toBe('AbortError')
    expect(timeoutReq?.signal).toBe(timeoutCaller.signal)

    // Native winner path
    const nativeCaller = new AbortController()
    let nativeReq: Record<string, unknown> | undefined
    let nativeDownstream: AbortSignal | undefined
    const pNative = fireApproval(
      fake,
      'w-timeout',
      'write',
      async (req) => {
        nativeReq = req
        nativeDownstream = req?.signal as AbortSignal | undefined
        return 'allowed-once'
      },
      { signal: nativeCaller.signal },
    )
    expect(await pNative).toBe('allowed-once')
    expect(nativeDownstream?.aborted).toBe(false)
    expect(nativeReq?.signal).toBe(nativeCaller.signal)
  })

  it('supports duck-typed AbortSignal and leaves unrecognized signal values untouched', async () => {
    const fake = await bootWithApprovals()
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r-duck' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'w-duck'

    // Duck-typed signal (not instanceof AbortSignal)
    const handlers = new Set<() => void>()
    const duckSignal = {
      aborted: false,
      reason: undefined as unknown,
      addEventListener: (_type: string, fn: () => void) => { handlers.add(fn) },
      removeEventListener: (_type: string, fn: () => void) => { handlers.delete(fn) },
    }
    let duckDownstream: AbortSignal | undefined
    let duckReq: Record<string, unknown> | undefined
    const pDuck = fireApproval(
      fake,
      'w-duck',
      'bash',
      (req) => {
        duckReq = req
        duckDownstream = req?.signal as AbortSignal | undefined
        return new Promise(() => {})
      },
      { signal: duckSignal },
    )
    duckSignal.aborted = true
    duckSignal.reason = new Error('cross-realm abort')
    for (const fn of [...handlers]) fn()
    expect(await pDuck).toBe('cancelled')
    expect(duckDownstream?.aborted).toBe(true)
    expect(duckReq?.signal).toBe(duckSignal)
    expect(handlers.size).toBe(0)

    // Unrecognized non-signal object must not be overwritten
    const opaqueSignal = { custom: true }
    let seenSignal: unknown
    const pOpaque = fireApproval(
      fake,
      'w-duck',
      'bash',
      (req) => {
        seenSignal = req?.signal
        return new Promise(() => {})
      },
      { signal: opaqueSignal },
    )
    expect(seenSignal).toBe(opaqueSignal)
    await fake.ctx.remote.routerWorkerPanel.answerApproval(task.id, 'deny')
    expect(await pOpaque).toBe('rejected')
  })

  it('propagates caller signal abort to both downstream card and panel pending state', async () => {
    const fake = await bootWithApprovals()
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r-cancel' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'w-cancel'

    const callerController = new AbortController()
    let downstreamSignal: AbortSignal | undefined

    const pending = fireApproval(
      fake,
      'w-cancel',
      'bash',
      (req) => {
        downstreamSignal = req?.signal as AbortSignal | undefined
        return new Promise(() => {})
      },
      { signal: callerController.signal },
    )

    expect((await fake.ctx.remote.routerWorkerPanel.snapshot()).tasks[0].pendingApprovals).toHaveLength(1)
    callerController.abort(new Error('user stopped'))
    expect(await pending).toBe('cancelled')
    expect(downstreamSignal?.aborted).toBe(true)
    expect((await fake.ctx.remote.routerWorkerPanel.snapshot()).tasks[0].pendingApprovals ?? []).toHaveLength(0)
  })
})
