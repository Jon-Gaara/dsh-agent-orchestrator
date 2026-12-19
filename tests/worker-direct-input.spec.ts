import { describe, it, expect, vi } from 'vitest'
import * as plugin from '../src/index.ts'
import { rememberInjectedRequest, isInjectedRequest, markPluginCancel, consumePluginCancel } from '../src/host/session-bridge.ts'
import { ASK_TEXT } from '../src/host/turn-report-watch.ts'
import { REVIEW_ASK_TEXT } from '../src/host/review-manager.ts'
import { makeTestCtx } from './fake-ctx.ts'

const ROUTER_PRESET = 'dsh-agent-orchestrator-router'
const WORKER_PRESET = 'dsh-agent-orchestrator-worker'

const boot = async (opts: Parameters<typeof makeTestCtx>[0] = {}) => {
  const fake = makeTestCtx(opts)
  await plugin.apply(fake.ctx, opts.cfg ?? {}, { onRuntime: (r) => { fake.ctx.__runtime = r } })
  return { fake, runtime: fake.ctx.__runtime as any }
}

const registerAgent = (
  fake: ReturnType<typeof makeTestCtx>,
  sessionId: string,
  extraSession: Record<string, unknown> = {},
) => {
  const agent = {
    session: { id: sessionId, ...extraSession },
    ctx: fake.agentCtxFor(sessionId),
  }
  for (const fn of fake.ctx.__listeners.get('agent/created') ?? []) {
    fn({ agent })
  }
  return agent
}

const runPreStep = async (
  fake: ReturnType<typeof makeTestCtx>,
  agent: unknown,
  messages: unknown[],
): Promise<{ kind: string; messages?: unknown[] }> => {
  let decision: { kind: string; messages?: unknown[] } = { kind: 'enter', messages }
  const next = () => Promise.resolve(decision)
  for (const fn of fake.ctx.__listeners.get('agent/pre-step') ?? []) {
    decision = await fn({ agent }, next)
  }
  return decision
}

const sentNotices = (fake: ReturnType<typeof makeTestCtx>, targetSessionId: string): string[] =>
  ((fake.ctx.sessionController.prompt as ReturnType<typeof vi.fn>).mock.calls as Array<[Record<string, any>]>)
    .filter(([req]) => req.sessionId === targetSessionId)
    .map(([req]) => String(req.content?.[0]?.text ?? ''))

const userMsg = (text: string, id = `m-${Math.random().toString(36).slice(2, 8)}`) => ({
  id,
  role: 'user',
  source: { kind: 'user' },
  content: [{ type: 'text', text }],
})

const flushAsync = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('direct human input guard for Worker / Reviewer sessions', () => {
  it('adopts direct input on a bound ready Worker, revives state, clears dedup, marks review stale, holds slot, and notifies Router', async () => {
    const { fake, runtime } = await boot({
      presets: new Map([
        ['router-1', ROUTER_PRESET],
        ['worker-1', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-1')
    const workerAgent = registerAgent(fake, 'worker-1')

    const task = runtime.store.createTask({ text: 'initial task', ref: 'r1' }, 'general', undefined, 'router-1')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'worker-1'
    task.assignments[0].state = 'running'

    // First ready report populates ReportRelay terminal dedup table.
    await runtime.coordinator.report(task.id, { kind: 'ready', summary: 'done v1', producedAt: 10 })
    runtime.store.setReview(task.id, {
      runId: 'rev-1',
      state: 'passed',
      report: {
        runId: 'rev-1',
        verdict: 'passed',
        summary: 'looks good',
        findings: [],
        heterogeneous: true,
        producedAt: 11,
      },
    })
    expect(runtime.slots.runningCount()).toBe(0)

    const msg = {
      id: 'u-direct-1',
      role: 'user',
      source: { kind: 'user' },
      content: [
        { type: 'text', text: '再补一个边界测试' },
        { type: 'image', attachmentId: 'img-1' },
      ],
    }
    const decision = await runPreStep(fake, workerAgent, [msg])
    await flushAsync()

    // Original message (including attachment parts) stays untouched in place.
    expect(decision.kind).toBe('enter')
    expect(decision.messages).toEqual([msg])

    const updated = runtime.store.getTask(task.id)!
    expect(updated.state).toBe('running')
    expect(updated.inputs).toHaveLength(1)
    expect(updated.inputs[0].kind).toBe('fan-out')
    expect(updated.inputs[0].content).toBe('再补一个边界测试')
    expect(updated.review?.state).toBe('stale')
    expect(runtime.slots.runningCount()).toBe(1)

    // Router receives sync notice so it will not duplicate dispatch or attach.
    const routerNotices = sentNotices(fake, 'router-1')
    expect(routerNotices.some((t) => t.includes('[直连 Worker 同步]') && t.includes(task.id) && t.includes('再补一个边界测试'))).toBe(true)

    // Second ready report MUST reach Router (terminal dedup was cleared).
    const beforeReports = sentNotices(fake, 'router-1').length
    await runtime.coordinator.report(task.id, { kind: 'ready', summary: 'done v2', producedAt: 20 })
    await flushAsync()
    const afterNotices = sentNotices(fake, 'router-1').slice(beforeReports)
    expect(afterNotices.some((t) => t.includes(`[Worker] ${task.id} · ready`))).toBe(true)
  })

  it('records journal decision on waiting Worker and does not double-borrow an already held slot', async () => {
    const { fake, runtime } = await boot({
      presets: new Map([
        ['router-1', ROUTER_PRESET],
        ['worker-w', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-1')
    const workerAgent = registerAgent(fake, 'worker-w')

    const task = runtime.store.createTask({ text: 'wait task', ref: 'rw' }, 'general', undefined, 'router-1')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'worker-w'
    task.assignments[0].state = 'running'
    expect(runtime.workerManager.ensureSlotForDirectInput(task.id)).toBe(true)
    expect(runtime.slots.runningCount()).toBe(1)
    runtime.store.setReport(task.id, {
      kind: 'waiting',
      summary: 'need choice',
      attention: { question: 'A or B?' },
      producedAt: 10,
    })

    const journalSpy = vi.spyOn(runtime.journal, 'recordDecision')
    const decision = await runPreStep(fake, workerAgent, [userMsg('选 A')])
    await flushAsync()

    expect(decision.kind).toBe('enter')
    expect(runtime.store.getTask(task.id)!.state).toBe('running')
    expect(runtime.slots.runningCount()).toBe(1)
    expect(journalSpy).toHaveBeenCalledTimes(1)
    expect(journalSpy.mock.calls[0][0]).toMatchObject({ taskId: task.id, content: '选 A' })
  })

  it('queues direct text input behind full slots and allows drained injected message through; rejects attachment-only when full', async () => {
    const { fake, runtime } = await boot({
      cfg: { maxWorkers: 1 },
      presets: new Map([
        ['router-1', ROUTER_PRESET],
        ['worker-a', WORKER_PRESET],
        ['worker-b', WORKER_PRESET],
        ['worker-c', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-1')
    registerAgent(fake, 'worker-a')
    registerAgent(fake, 'worker-b')
    const workerC = registerAgent(fake, 'worker-c')

    const mk = (ref: string, sessionId: string) => {
      const t = runtime.store.createTask({ text: ref, ref }, 'general', undefined, 'router-1')
      runtime.store.transition(t.id, 'running', 'router')
      t.assignments[0].workerSessionId = sessionId
      t.assignments[0].state = 'running'
      return t
    }
    const tA = mk('task-a', 'worker-a')
    const tB = mk('task-b', 'worker-b')
    const tC = mk('task-c', 'worker-c')

    // Fill the 1 normal slot and the +1 human slot.
    expect(runtime.workerManager.ensureSlotForDirectInput(tA.id)).toBe(true)
    expect(runtime.workerManager.ensureSlotForDirectInput(tB.id)).toBe(true)
    runtime.store.setReport(tC.id, { kind: 'ready', summary: 'done', producedAt: 10 })

    // Attachment-only under saturated slots cannot be queued via text-only pendingDeliveries.
    const imgOnly = {
      id: 'm-img',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'image', attachmentId: 'att-1' }],
    }
    const imgDecision = await runPreStep(fake, workerC, [imgOnly])
    await flushAsync()
    expect(imgDecision.kind).toBe('reject')
    expect(sentNotices(fake, 'router-1').some((t) => t.includes('[系统拦截]') && t.includes('非文本'))).toBe(true)

    // Text input queues and returns reject so it does not run immediately over capacity.
    const qDecision = await runPreStep(fake, workerC, [userMsg('排队执行这一步')])
    await flushAsync()
    expect(qDecision.kind).toBe('reject')
    expect(runtime.workerManager.pendingDeliveryCount).toBe(1)
    expect(runtime.workerManager.pendingCount()).toBe(1)
    expect(sentNotices(fake, 'router-1').some((t) => t.includes('[直连 Worker 同步]') && t.includes('排队'))).toBe(true)

    // Freeing a slot drains pending delivery via bridge.inject (which marks rpcId as injected).
    runtime.workerManager.complete(tA.id)
    runtime.workerManager.complete(tB.id)
    await flushAsync()
    const drainedPrompts = ((fake.ctx.sessionController.prompt as ReturnType<typeof vi.fn>).mock.calls as Array<[Record<string, any>]>)
      .filter(([req]) => req.sessionId === 'worker-c')
    expect(drainedPrompts).toHaveLength(1)
    const drainedRpcId = String(drainedPrompts[0][0].requestId)
    expect(drainedPrompts[0][0].content[0].text).toBe('排队执行这一步')

    // The drained message re-enters pre-step with its injected rpcId and passes straight through.
    const noticeCountBefore = sentNotices(fake, 'router-1').length
    const passDecision = await runPreStep(fake, workerC, [{
      id: 'm-drained',
      role: 'user',
      source: { kind: 'user', rpcId: drainedRpcId },
      content: [{ type: 'text', text: '排队执行这一步' }],
    }])
    await flushAsync()
    expect(passDecision.kind).toBe('enter')
    expect(sentNotices(fake, 'router-1')).toHaveLength(noticeCountBefore)
  })

  it('rejects direct input on stopped Task Worker and warns Router', async () => {
    const { fake, runtime } = await boot({
      presets: new Map([
        ['router-1', ROUTER_PRESET],
        ['worker-s', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-1')
    const workerAgent = registerAgent(fake, 'worker-s')

    const task = runtime.store.createTask({ text: 'stop me', ref: 'rs' }, 'general', undefined, 'router-1')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'worker-s'
    runtime.coordinator.stop(task.id, 'human')

    const decision = await runPreStep(fake, workerAgent, [userMsg('继续做')])
    await flushAsync()

    expect(decision.kind).toBe('reject')
    expect(runtime.store.getTask(task.id)!.state).toBe('stopped')
    expect(sentNotices(fake, 'router-1').some((t) => t.includes('[系统拦截]') && t.includes('已停止'))).toBe(true)
  })

  it('revives a watchdog-ended assignment cleanly and rejects superseded stale worker sessions', async () => {
    const { fake, runtime } = await boot({
      presets: new Map([
        ['router-1', ROUTER_PRESET],
        ['worker-old', WORKER_PRESET],
        ['worker-new', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-1')
    const oldAgent = registerAgent(fake, 'worker-old')

    const task = runtime.store.createTask({ text: 'watchdog task', ref: 'rwd' }, 'general', undefined, 'router-1')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'worker-old'
    runtime.store.setReport(task.id, { kind: 'blocked', summary: 'silent', producedAt: 10 })
    runtime.store.endAssignment(task.id)
    expect(runtime.store.getTask(task.id)!.assignments[0].state).toBe('ended')

    const revivedDecision = await runPreStep(fake, oldAgent, [userMsg('唤醒继续')])
    await flushAsync()
    expect(revivedDecision.kind).toBe('enter')
    expect(runtime.store.getTask(task.id)!.assignments[0].state).toBe('running')
    expect(runtime.store.getTask(task.id)!.state).toBe('running')

    // Now simulate a newer live assignment superseding worker-old.
    runtime.store.getTask(task.id)!.assignments[0].state = 'ended'
    runtime.store.getTask(task.id)!.assignments.push({
      id: 'asgn-2',
      taskId: task.id,
      workerSessionId: 'worker-new',
      state: 'running',
      startedAt: 20,
    })

    const staleDecision = await runPreStep(fake, oldAgent, [userMsg('旧会话继续')])
    await flushAsync()
    expect(staleDecision.kind).toBe('reject')
    expect(sentNotices(fake, 'router-1').some((t) => t.includes('[系统拦截]') && t.includes('已失效'))).toBe(true)
  })

  it('rejects direct input in Reviewer session while allowing plugin-injected review prompt', async () => {
    const { fake, runtime } = await boot({
      presets: new Map([
        ['router-1', ROUTER_PRESET],
        ['rev-sess', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-1')

    const task = runtime.store.createTask({ text: 'review me', ref: 'rr' }, 'general', undefined, 'router-1')
    runtime.store.transition(task.id, 'running', 'router')
    runtime.store.setReport(task.id, { kind: 'ready', summary: 'done', producedAt: 10 })

    // Register rev-sess as an active review session and classify it so it is scoped.
    runtime.reviewManager.restoreSession('rev-sess', task.id, 'run-1')
    const revAgent = registerAgent(fake, 'rev-sess')

    // Plugin-injected review prompt passes through cleanly.
    rememberInjectedRequest('req-rev-prompt')
    const promptDecision = await runPreStep(fake, revAgent, [{
      id: 'm-rev-init',
      role: 'user',
      source: { kind: 'user', rpcId: 'req-rev-prompt' },
      content: [{ type: 'text', text: 'review assignment' }],
    }])
    expect(promptDecision.kind).toBe('enter')

    // Direct human input is blocked and Router is notified.
    const humanDecision = await runPreStep(fake, revAgent, [userMsg('帮我直接改代码')])
    await flushAsync()
    expect(humanDecision.kind).toBe('reject')
    expect(sentNotices(fake, 'router-1').some((t) => t.includes('[系统拦截]') && t.includes('独立终审'))).toBe(true)
  })

  it('rejects unbound manual worker preset sessions, matches workspace Router, and ignores non-plugin presets', async () => {
    const { fake } = await boot({
      presets: new Map([
        ['router-a', ROUTER_PRESET],
        ['router-b', ROUTER_PRESET],
        ['manual-worker', WORKER_PRESET],
        ['plain-std', 'standard'],
      ]),
    })
    registerAgent(fake, 'router-a', { cwd: 'E:/repo-a' })
    registerAgent(fake, 'router-b', { cwd: 'E:/repo-b' })
    const manualWorker = registerAgent(fake, 'manual-worker', { cwd: 'E:/repo-a' })
    const stdAgent = registerAgent(fake, 'plain-std', { cwd: 'E:/repo-a' })

    // Mock ctx.agents.get so resolveSessionWorkspace reads Router cwds.
    const agentsMap = new Map<string, any>([
      ['router-a', { session: { id: 'router-a', cwd: 'E:/repo-a' }, ctx: fake.agentCtxFor('router-a') }],
      ['router-b', { session: { id: 'router-b', cwd: 'E:/repo-b' }, ctx: fake.agentCtxFor('router-b') }],
    ])
    fake.ctx.agents.get = (id: string) => agentsMap.get(id)

    const blocked = await runPreStep(fake, manualWorker, [userMsg('绕过 Router 干活')])
    await flushAsync()
    expect(blocked.kind).toBe('reject')
    expect(sentNotices(fake, 'router-a').some((t) => t.includes('[系统拦截]') && t.includes('未绑定任务'))).toBe(true)
    expect(sentNotices(fake, 'router-b')).toHaveLength(0)

    const stdDecision = await runPreStep(fake, stdAgent, [userMsg('正常对话')])
    expect(stdDecision.kind).toBe('enter')
  })

  it('strips only direct human messages when mixed with non-user or injected messages', async () => {
    const { fake } = await boot({
      presets: new Map([
        ['router-1', ROUTER_PRESET],
        ['manual-w', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-1')
    const manualWorker = registerAgent(fake, 'manual-w')

    rememberInjectedRequest('req-internal')
    const approvalNotice = { id: 'm-apr', role: 'user', source: { kind: 'user-approval' }, content: [{ type: 'text', text: 'policy changed' }] }
    const injected = { id: 'm-inj', role: 'user', source: { kind: 'user', rpcId: 'req-internal' }, content: [{ type: 'text', text: 'internal' }] }
    const human = userMsg('直接输入被剔除', 'm-human')

    const decision = await runPreStep(fake, manualWorker, [approvalNotice, injected, human])
    await flushAsync()

    expect(decision.kind).toBe('enter')
    expect(decision.messages).toEqual([approvalNotice, injected])
    expect(sentNotices(fake, 'router-1').some((t) => t.includes('[系统拦截]'))).toBe(true)
  })
})

const emitSessionEvent = (
  fake: ReturnType<typeof makeTestCtx>,
  sessionId: string,
  event: Record<string, unknown>,
) => {
  for (const fn of fake.ctx.__listeners.get('session/event') ?? []) {
    fn({ id: sessionId }, event)
  }
}

const abortedTurnEnd = (cause: string) => ({
  type: 'turn/end',
  data: { turn: 1, reason: { kind: 'aborted', reason: { kind: cause } } },
})

describe('user stop synchronization from Worker / Reviewer sessions', () => {
  it('syncs a user Stop click in a running Worker session to recoverable blocked, frees the slot, allows resume, and notifies Router', async () => {
    const { fake, runtime } = await boot({
      presets: new Map([
        ['router-1', ROUTER_PRESET],
        ['worker-stop', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-1')
    const workerAgent = registerAgent(fake, 'worker-stop')

    const task = runtime.store.createTask({ text: 'long job', ref: 'r-stop' }, 'general', undefined, 'router-1')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'worker-stop'
    task.assignments[0].state = 'running'
    expect(runtime.workerManager.ensureSlotForDirectInput(task.id)).toBe(true)
    expect(runtime.slots.runningCount()).toBe(1)

    emitSessionEvent(fake, 'worker-stop', abortedTurnEnd('user'))
    await flushAsync()

    const updated = runtime.store.getTask(task.id)!
    expect(updated.state).toBe('blocked')
    expect(updated.stoppedByHuman).toBe(false)
    expect(updated.latestReport?.kind).toBe('blocked')
    expect(updated.assignments[0].state).toBe('running')
    expect(runtime.slots.runningCount()).toBe(0)
    expect(sentNotices(fake, 'router-1').some((t) => t.includes('[系统同步]') && t.includes(task.id) && t.includes('可恢复'))).toBe(true)

    // Because it is `blocked` (not `stopped`), the user can resume it directly or via panel follow-up target.
    const resumed = await runPreStep(fake, workerAgent, [userMsg('改一下方案继续执行')])
    await flushAsync()
    expect(resumed.kind).toBe('enter')
    expect(runtime.store.getTask(task.id)!.state).toBe('running')
    expect(runtime.slots.runningCount()).toBe(1)
  })

  it('ignores plugin-initiated cancels (e.g. Watchdog) and clears stale markers on the next turn/start', async () => {
    const { fake, runtime } = await boot({
      presets: new Map([
        ['router-1', ROUTER_PRESET],
        ['worker-wd', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-1')
    registerAgent(fake, 'worker-wd')

    const task = runtime.store.createTask({ text: 'wd job', ref: 'r-wd' }, 'general', undefined, 'router-1')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'worker-wd'
    task.assignments[0].state = 'running'

    // Simulate plugin calling bridge.cancel (Watchdog / cleanup).
    runtime.bridge.cancel('worker-wd')
    emitSessionEvent(fake, 'worker-wd', abortedTurnEnd('user'))
    await flushAsync()
    expect(runtime.store.getTask(task.id)!.state).toBe('running')
    expect(runtime.store.getTask(task.id)!.stoppedByHuman).toBe(false)

    // Leftover plugin cancel marker must be cleared by the next turn/start so a later human Stop still syncs.
    runtime.bridge.cancel('worker-wd')
    emitSessionEvent(fake, 'worker-wd', { type: 'turn/start', data: { turn: 2 } })
    emitSessionEvent(fake, 'worker-wd', abortedTurnEnd('user'))
    await flushAsync()
    expect(runtime.store.getTask(task.id)!.state).toBe('blocked')
    expect(runtime.store.getTask(task.id)!.stoppedByHuman).toBe(false)
  })

  it('ignores non-user abort causes and does not overwrite already-ready tasks', async () => {
    const { fake, runtime } = await boot({
      presets: new Map([
        ['router-1', ROUTER_PRESET],
        ['worker-n', WORKER_PRESET],
        ['worker-r', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-1')
    registerAgent(fake, 'worker-n')
    registerAgent(fake, 'worker-r')

    const tRunning = runtime.store.createTask({ text: 'still running', ref: 'r-n' }, 'general', undefined, 'router-1')
    runtime.store.transition(tRunning.id, 'running', 'router')
    tRunning.assignments[0].workerSessionId = 'worker-n'
    tRunning.assignments[0].state = 'running'

    for (const cause of ['disposed', 'hook', 'parent']) {
      emitSessionEvent(fake, 'worker-n', abortedTurnEnd(cause))
    }
    await flushAsync()
    expect(runtime.store.getTask(tRunning.id)!.state).toBe('running')

    const tReady = runtime.store.createTask({ text: 'already done', ref: 'r-r' }, 'general', undefined, 'router-1')
    runtime.store.transition(tReady.id, 'running', 'router')
    tReady.assignments[0].workerSessionId = 'worker-r'
    runtime.store.setReport(tReady.id, { kind: 'ready', summary: 'ok', producedAt: 10 })

    emitSessionEvent(fake, 'worker-r', abortedTurnEnd('user'))
    await flushAsync()
    expect(runtime.store.getTask(tReady.id)!.state).toBe('ready')
    expect(runtime.store.getTask(tReady.id)!.stoppedByHuman).toBe(false)
  })

  it('cancels a running independent final review when the user clicks Stop inside the Reviewer session', async () => {
    const { fake, runtime } = await boot({
      presets: new Map([
        ['router-1', ROUTER_PRESET],
        ['rev-stop', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-1')

    const task = runtime.store.createTask({ text: 'review target', ref: 'r-rev-stop' }, 'general', undefined, 'router-1')
    runtime.store.transition(task.id, 'running', 'router')
    runtime.store.setReport(task.id, { kind: 'ready', summary: 'done', producedAt: 10 })
    runtime.store.setReview(task.id, { runId: 'run-stop', state: 'running', reviewSessionId: 'rev-stop' })
    runtime.reviewManager.restoreSession('rev-stop', task.id, 'run-stop')
    runtime.slots.tryAcquire('launch')
    ;(runtime.reviewManager as any).heldSlots.set(task.id, 'run-stop')
    expect(runtime.slots.runningCount()).toBe(1)

    emitSessionEvent(fake, 'rev-stop', abortedTurnEnd('user'))
    await flushAsync()

    const updated = runtime.store.getTask(task.id)!
    expect(updated.state).toBe('ready')
    expect(updated.review?.state).toBe('cancelled')
    expect(runtime.slots.runningCount()).toBe(0)
    expect(sentNotices(fake, 'router-1').some((t) => t.includes('[系统同步]') && t.includes('终审'))).toBe(true)
  })
})

describe('v1.5.1 review fixes (High 1-3 & Medium 4-8)', () => {
  it('High #1: rejects text+attachment under full slots instead of silently dropping attachment', async () => {
    const { fake, runtime } = await boot({
      cfg: { maxWorkers: 1 },
      presets: new Map([
        ['router-1', ROUTER_PRESET],
        ['worker-a', WORKER_PRESET],
        ['worker-b', WORKER_PRESET],
        ['worker-c', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-1')
    const workerC = registerAgent(fake, 'worker-c')
    const mk = (ref: string, sid: string) => {
      const t = runtime.store.createTask({ text: ref, ref }, 'general', undefined, 'router-1')
      runtime.store.transition(t.id, 'running', 'router')
      t.assignments[0].workerSessionId = sid
      t.assignments[0].state = 'running'
      return t
    }
    const tA = mk('a', 'worker-a')
    const tB = mk('b', 'worker-b')
    const tC = mk('c', 'worker-c')
    expect(runtime.workerManager.ensureSlotForDirectInput(tA.id)).toBe(true)
    expect(runtime.workerManager.ensureSlotForDirectInput(tB.id)).toBe(true)
    runtime.store.setReport(tC.id, { kind: 'ready', summary: 'done', producedAt: 10 })

    const decision = await runPreStep(fake, workerC, [{
      id: 'm-mixed',
      role: 'user',
      source: { kind: 'user' },
      content: [
        { type: 'text', text: '看看这个报错图' },
        { type: 'image', attachmentId: 'att-img' },
      ],
    }])
    await flushAsync()

    expect(decision.kind).toBe('reject')
    expect(runtime.workerManager.pendingDeliveryCount).toBe(0)
    expect(sentNotices(fake, 'router-1').some((t) => t.includes('[系统拦截]') && t.includes('附件'))).toBe(true)
  })

  it('High #2: skips turn-stopping nudges when signal is aborted and drops stale ask prompts on stopped/cancelled sessions', async () => {
    const { fake, runtime } = await boot({
      presets: new Map([
        ['router-1', ROUTER_PRESET],
        ['worker-ab', WORKER_PRESET],
        ['rev-ab', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-1')
    const workerAgent = registerAgent(fake, 'worker-ab')
    const task = runtime.store.createTask({ text: 'job', ref: 'r-ab' }, 'general', undefined, 'router-1')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'worker-ab'
    task.assignments[0].state = 'running'

    const aborted = new AbortController()
    aborted.abort(new Error('user stop'))
    for (const fn of fake.ctx.__listeners.get('agent/turn-stopping') ?? []) {
      fn({ agent: workerAgent, turn: 1, signal: aborted.signal })
    }
    await flushAsync()
    expect(sentNotices(fake, 'worker-ab')).toHaveLength(0)

    // Even if a stale ASK_TEXT raced into a stopped Worker, pre-step drops it.
    runtime.coordinator.stop(task.id, 'human')
    const workerDrop = await runPreStep(fake, workerAgent, [{
      id: 'm-ask-stale',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: ASK_TEXT }],
    }])
    expect(workerDrop.kind).toBe('reject')

    // Same for a cancelled Reviewer receiving a stale REVIEW_ASK_TEXT.
    runtime.store.setReview(task.id, { runId: 'rev-c', state: 'cancelled', reviewSessionId: 'rev-ab' })
    runtime.reviewManager.restoreSession('rev-ab', task.id, 'rev-c')
    const revAgent = registerAgent(fake, 'rev-ab')
    const revDrop = await runPreStep(fake, revAgent, [{
      id: 'm-rev-ask-stale',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: REVIEW_ASK_TEXT }],
    }])
    expect(revDrop.kind).toBe('reject')
  })

  it('High #3 & Medium #7a: handles source:null / non-user role safely and keeps >512 injected ids + refreshes cancel recency', async () => {
    const { fake } = await boot({
      presets: new Map([
        ['router-1', ROUTER_PRESET],
        ['manual-null', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-1')
    const manual = registerAgent(fake, 'manual-null')

    const nullSrc = { id: 'm-null', role: 'system', source: null, content: [{ type: 'text', text: 'sys' }] }
    const noSrcSys = { id: 'm-sys', role: 'assistant', content: [{ type: 'text', text: 'asst' }] }
    const decision = await runPreStep(fake, manual, [nullSrc, noSrcSys])
    expect(decision.kind).toBe('enter')
    expect(decision.messages).toEqual([nullSrc, noSrcSys])

    // > 512 injected ids stay tracked (limit raised to 4096).
    rememberInjectedRequest('req-early-survivor')
    for (let i = 0; i < 600; i++) rememberInjectedRequest(`req-burst-${i}`)
    expect(isInjectedRequest('req-early-survivor')).toBe(true)

    // Re-marking a cancel refreshes recency so FIFO eviction past 512 does not drop it.
    markPluginCancel('s-refresh')
    for (let i = 0; i < 510; i++) markPluginCancel(`s-pad-${i}`)
    markPluginCancel('s-refresh')
    markPluginCancel('s-extra-1')
    markPluginCancel('s-extra-2')
    expect(consumePluginCancel('s-refresh')).toBe(true)
  })

  it('Medium #4: does not leak unbound worker alert to another Router when multiple Routers share the workspace', async () => {
    const { fake } = await boot({
      presets: new Map([
        ['router-a', ROUTER_PRESET],
        ['router-b', ROUTER_PRESET],
        ['router-other', ROUTER_PRESET],
        ['manual-ambig', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-a', { cwd: 'E:/shared-repo' })
    registerAgent(fake, 'router-b', { cwd: 'E:/shared-repo' })
    registerAgent(fake, 'router-other', { cwd: 'E:/other-repo' })
    const manual = registerAgent(fake, 'manual-ambig', { cwd: 'E:/shared-repo' })

    const agentsMap = new Map<string, any>([
      ['router-a', { session: { id: 'router-a', cwd: 'E:/shared-repo' }, ctx: fake.agentCtxFor('router-a') }],
      ['router-b', { session: { id: 'router-b', cwd: 'E:/shared-repo' }, ctx: fake.agentCtxFor('router-b') }],
      ['router-other', { session: { id: 'router-other', cwd: 'E:/other-repo' }, ctx: fake.agentCtxFor('router-other') }],
    ])
    fake.ctx.agents.get = (id: string) => agentsMap.get(id)

    const blocked = await runPreStep(fake, manual, [userMsg('ambiguous workspace')])
    await flushAsync()
    expect(blocked.kind).toBe('reject')
    expect(sentNotices(fake, 'router-other')).toHaveLength(0)
    expect(sentNotices(fake, 'router-a')).toHaveLength(0)
    expect(sentNotices(fake, 'router-b')).toHaveLength(0)
  })

  it('Medium #5 & #8: catches guard errors in pre-step and releases borrowed slot if revival throws', async () => {
    const { fake, runtime } = await boot({
      presets: new Map([
        ['router-1', ROUTER_PRESET],
        ['worker-err', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-1')
    const workerAgent = registerAgent(fake, 'worker-err')
    const task = runtime.store.createTask({ text: 'err job', ref: 'r-err' }, 'general', undefined, 'router-1')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'worker-err'
    runtime.store.setReport(task.id, { kind: 'ready', summary: 'done', producedAt: 10 })
    expect(runtime.slots.runningCount()).toBe(0)

    const origAddInput = runtime.store.addInput.bind(runtime.store)
    vi.spyOn(runtime.store, 'addInput').mockImplementationOnce(() => {
      throw new Error('disk full')
    })

    const msg = userMsg('trigger throw')
    const decision = await runPreStep(fake, workerAgent, [msg])
    // Guard must contain the throw and return original decision instead of breaking the waterfall.
    expect(decision.kind).toBe('enter')
    expect(decision.messages).toEqual([msg])
    // Borrowed slot must have been rolled back.
    expect(runtime.slots.runningCount()).toBe(0)

    vi.spyOn(runtime.store, 'addInput').mockImplementation(origAddInput)
  })

  it('Medium #6: rejects superseded older worker session even when both assignments are ended', async () => {
    const { fake, runtime } = await boot({
      presets: new Map([
        ['router-1', ROUTER_PRESET],
        ['worker-old2', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-1')
    const oldAgent = registerAgent(fake, 'worker-old2')
    const task = runtime.store.createTask({ text: 'two ended', ref: 'r-2e' }, 'general', undefined, 'router-1')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'worker-old2'
    task.assignments[0].state = 'ended'
    task.assignments.push({
      id: 'asgn-ended-2',
      taskId: task.id,
      workerSessionId: 'worker-new2',
      state: 'ended',
      startedAt: 20,
      endedAt: 30,
    })
    runtime.store.setReport(task.id, { kind: 'blocked', summary: 'silent', producedAt: 30 })

    const decision = await runPreStep(fake, oldAgent, [userMsg('旧会话还想跑')])
    await flushAsync()
    expect(decision.kind).toBe('reject')
    expect(sentNotices(fake, 'router-1').some((t) => t.includes('[系统拦截]') && t.includes('已失效'))).toBe(true)
  })

  it('Medium #7b: cancelFromUser returns undefined when setReview throws so Router is not misled', async () => {
    const { fake, runtime } = await boot({
      presets: new Map([
        ['router-1', ROUTER_PRESET],
        ['rev-fail', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-1')
    const task = runtime.store.createTask({ text: 'rev fail', ref: 'r-rf' }, 'general', undefined, 'router-1')
    runtime.store.transition(task.id, 'running', 'router')
    runtime.store.setReport(task.id, { kind: 'ready', summary: 'done', producedAt: 10 })
    runtime.store.setReview(task.id, { runId: 'run-fail', state: 'running', reviewSessionId: 'rev-fail' })
    runtime.reviewManager.restoreSession('rev-fail', task.id, 'run-fail')
    runtime.slots.tryAcquire('launch')
    ;(runtime.reviewManager as any).heldSlots.set(task.id, 'run-fail')

    vi.spyOn(runtime.store, 'setReview').mockImplementationOnce(() => {
      throw new Error('storage write failed')
    })

    emitSessionEvent(fake, 'rev-fail', abortedTurnEnd('user'))
    await flushAsync()

    // Slot is still released, but no deceptive "[系统同步] 已标为已取消" notice was emitted.
    expect(runtime.slots.runningCount()).toBe(0)
    expect(sentNotices(fake, 'router-1').some((t) => t.includes('[系统同步]') && t.includes('终审'))).toBe(false)
  })

  it('v1.5.2 High #1: interruptFromWorker purges queued deliveries and launch queue so drainQueue cannot revive it', async () => {
    const { fake, runtime } = await boot({
      cfg: { maxWorkers: 1 },
      presets: new Map([
        ['router-1', ROUTER_PRESET],
        ['worker-holder', WORKER_PRESET],
        ['worker-q', WORKER_PRESET],
      ]),
    })
    registerAgent(fake, 'router-1')
    registerAgent(fake, 'worker-holder')
    registerAgent(fake, 'worker-q')

    const holder = runtime.store.createTask({ text: 'holder', ref: 'r-h' }, 'general', undefined, 'router-1')
    runtime.store.transition(holder.id, 'running', 'router')
    holder.assignments[0].workerSessionId = 'worker-holder'
    expect(runtime.workerManager.ensureSlotForDirectInput(holder.id)).toBe(true)

    const queuedTask = runtime.store.createTask({ text: 'queued', ref: 'r-q' }, 'general', undefined, 'router-1')
    runtime.store.transition(queuedTask.id, 'running', 'router')
    queuedTask.assignments[0].workerSessionId = 'worker-q'
    runtime.workerManager.queuePendingDelivery(queuedTask.id, 'stale follow-up', 'fast-path')
    expect(runtime.workerManager.pendingDeliveryCount).toBe(1)
    expect(runtime.workerManager.pendingCount()).toBe(1)

    emitSessionEvent(fake, 'worker-q', abortedTurnEnd('user'))
    await flushAsync()
    expect(runtime.store.getTask(queuedTask.id)!.state).toBe('blocked')
    expect(runtime.workerManager.pendingDeliveryCount).toBe(0)
    expect(runtime.workerManager.pendingCount()).toBe(0)

    // Freeing holder's slot must NOT re-deliver stale follow-up or flip queuedTask back to running.
    runtime.workerManager.complete(holder.id)
    await flushAsync()
    expect(runtime.store.getTask(queuedTask.id)!.state).toBe('blocked')
    expect(sentNotices(fake, 'worker-q')).toHaveLength(0)

    // Pending (not-yet-launched) task queued in slots also stays blocked after interrupt.
    const pendingTask = runtime.store.createTask({ text: 'pending-q', ref: 'r-pq' }, 'general', undefined, 'router-1')
    pendingTask.assignments[0].workerSessionId = 'worker-pq'
    runtime.slots.enqueue(pendingTask.id)
    emitSessionEvent(fake, 'worker-pq', abortedTurnEnd('user'))
    await flushAsync()
    expect(runtime.store.getTask(pendingTask.id)!.state).toBe('blocked')
    expect(runtime.workerManager.pendingCount()).toBe(0)
  })
})
