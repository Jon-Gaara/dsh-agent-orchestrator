import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import * as plugin from '../src/index.ts'
import { matchTaskFromSessionHeader } from '../src/host/session-index.ts'
import { TaskStore } from '../src/core/store.ts'
import { makeTestCtx, mapKv, persisted, seedStore } from './fake-ctx.ts'

const fireAgentCreated = (fake: ReturnType<typeof makeTestCtx>, sessionId: string): void => {
  const ctx = fake.ctx
  ctx.__listeners.get('agent/created').forEach((fn: any) =>
    fn({ agent: { session: { id: sessionId }, ctx: fake.agentCtxFor(sessionId) } }))
}

/**
 * Fire the `agent-preset/selected` commit listener for a session id.
 *
 * The real emit path is the `agentPresets` service (the preset-registry plugin,
 * a base row active in every preset composition) re-emitting on the global
 * ctx when a session commits the selection to its durable log. A plain
 * `ctx.on` in the plugin therefore reaches it through the context filter —
 * the test drives the SAME event name the plugin listens on.
 */
const firePresetSelected = (fake: ReturnType<typeof makeTestCtx>, sessionId: string, preset: string): void => {
  const ctx = fake.ctx
  ctx.__listeners.get('agent-preset/selected').forEach((fn: any) => fn(sessionId, preset))
}

/**
 * Fire the `agent/pre-step` safety net for one agent.
 *
 * The real event is a waterfall whose final argument is `next`; the listener
 * must always continue the chain, so the fake supplies a pass-through `next`
 * and asserts nothing about the decision here.
 */
const firePreStep = (fake: ReturnType<typeof makeTestCtx>, agent: unknown): void => {
  const ctx = fake.ctx
  // The listener is async and returns a decision, so the fire-and-forget call
  // must swallow the promise (the assertions below read the runtime outcome).
  const next = () => Promise.resolve({ kind: 'continue' })
  ctx.__listeners.get('agent/pre-step').forEach((fn: any) => { void fn({ agent }, next) })
}

/**
 * Run the pre-step chain and return the decision it produced.
 *
 * `next` yields the decision the listener chain has reached so far, so a
 * listener that filters messages is exercised exactly as in a real turn.
 */
const runPreStep = async (
  fake: ReturnType<typeof makeTestCtx>,
  agent: unknown,
  messages: unknown[],
): Promise<any> => {
  const ctx = fake.ctx
  let decision: any = { kind: 'enter', messages }
  const next = () => Promise.resolve(decision)
  for (const fn of ctx.__listeners.get('agent/pre-step') ?? []) {
    decision = await fn({ agent }, next)
  }
  return decision
}

describe('plugin entry', () => {
  /** Boot the plugin over the fake context and keep the runtime it built. */
  const boot = async (opts: { kv?: ReturnType<typeof mapKv> } = {}) => {
    const fake = makeTestCtx()
    await plugin.apply(fake.ctx, {}, { ...opts, onRuntime: (r) => { fake.ctx.__runtime = r } })
    return fake
  }

  it('exports the plugin identity, inject list and Config', () => {
    expect(plugin.name).toBe('dsh-agent-orchestrator')
    expect(typeof plugin.apply).toBe('function')
    expect(typeof plugin.Config).toBe('function')
    // `workspaceRegistry` is load-bearing: Cordis refuses to READ an undeclared
    // service (“cannot get property ... without inject”), which silently broke
    // adopting Worker sessions into a workspace.
    //  is deliberately absent: nothing read it, and an inject entry blocks
    // activation on a service the plugin never uses.
    for (const dep of ['agents', 'tools', 'systemPrompt', 'llm', 'sessionPersistence', 'sessionProjections', 'storageDomain', 'webServer', 'sessionController', 'workingDirectory', 'agentPresets', 'workspaceRegistry', 'std:timer']) {
      expect(plugin.inject).toContain(dep)
    }
  })

  it('registers 6 tools, the panel Remote and scoped prompt sections', async () => {
    const fake = await boot()
    const { ctx } = fake
    expect(ctx.tools.register).toHaveBeenCalledTimes(6)
    // Prompt sections are registered PER AGENT on the agent's own scoped ctx,
    // never on the plugin-global ctx (a global registration would put both
    // the Router and the Worker instructions in front of every Agent).
    expect(ctx.systemPrompt.section).not.toHaveBeenCalled()
    // 6 tools + panel Remote (which now also registers the HTTP route) +
    // slot-free listener + Watchdog timer = 9 effects (prompt no longer global).
    expect(ctx.effect).toHaveBeenCalledTimes(10)
    expect(ctx.remote.routerWorkerPanel).toBeDefined()
    // Router-preset agent gets the router section ONLY; worker gets worker ONLY.
    fireAgentCreated(fake, 'router-1')
    const routerScope = fake.agentCtxFor('router-1')
    const routerSections = routerScope.systemPrompt!.section.mock.calls.map((c: any[]) => c[0])
    expect(routerSections.map((s: any) => s.name)).toEqual(['dsh-router'])
    expect(routerSections[0].text).toContain('只评估与路由')
    fireAgentCreated(fake, 'worker-1')
    const workerScope = fake.agentCtxFor('worker-1')
    const workerSections = workerScope.systemPrompt!.section.mock.calls.map((c: any[]) => c[0])
    expect(workerSections.map((s: any) => s.name)).toEqual(['dsh-worker'])
    expect(workerSections[0].text).toContain('worker_report')
  })
  it('exposes the four panel Remote methods over a real snapshot', async () => {
    const { ctx } = await boot()
    const panel = ctx.remote.routerWorkerPanel
    for (const method of ['snapshot', 'selectTarget', 'stopTask', 'openWorker']) {
      expect(typeof panel[method]).toBe('function')
    }
    const snapshot = await panel.snapshot()
    expect(snapshot.maxWorkers).toBe(3)
    expect(snapshot.needsHuman).toBe(0)
    expect(snapshot.tasks).toEqual([])
  })

  it('binds the panel Remote service to the typert remote namespace', async () => {
    // The Gateway's source-mode discovery only finds services that expose a
    // `typertRemote` binding; a plain Cordis Service registers fine but the
    // endpoint is refused and every Client call returns null.
    const { ctx } = await boot()
    const panel = ctx.remote.routerWorkerPanel
    expect(panel.typertRemote).toBeDefined()
    expect(panel.typertRemote.serviceKey).toBe('routerWorkerPanel')
    // The Client calls `ctx.remote.routerWorkerPanel` — the namespace MUST
    // match the service key exactly.
    expect(panel.typertRemote.namespace).toBe('routerWorkerPanel')
  })

  it('exposes the original request through a read-only Remote method', async () => {
    const { ctx } = await boot()
    const panel = ctx.remote.routerWorkerPanel
    expect(typeof panel.viewSource).toBe('function')
    // An unknown task has no original request.
    expect(await panel.viewSource('no-such-task')).toBeNull()
  })

  it('restores the store and marks unconfirmable running tasks blocked', async () => {
    const seed = new TaskStore()
    const t = seed.createTask({ text: 'x', ref: 'r1' }, 'general')
    seed.transition(t.id, 'running', 'router')
    const kv = await seedStore(seed)

    await boot({ kv: mapKv(kv) })
    const task = persisted(kv).tasks.find((x: any) => x.id === t.id)!
    // No worker session to confirm → blocked (spec §11 简单恢复).
    expect(task.state).toBe('blocked')
    // Blocked means the work STOPPED, so it records when — while staying
    // revivable (no human stop, and the ended marker clears on revival).
    expect(task.ended?.outcome).toBe('blocked')
    expect(task.stoppedByHuman).toBe(false)
  })

  it('identifies the Router session from agent/created by preset, not a hardcoded id', async () => {
    const fake = await boot()
    const ctx = fake.ctx
    const runtime = fake.runtime
    expect(ctx.__listeners.get('agent/created')).toHaveLength(1)
    // A worker-preset agent must NOT be taken as the Router session.
    fireAgentCreated(fake, 'ws-1')
    expect(runtime()!.routerSessionId).toBe('')
    // A router-preset agent is: the id comes from the session, never hardcoded.
    fireAgentCreated(fake, 'router-42')
    expect(runtime()!.routerSessionId).toBe('router-42')
    // EVERY router-preset session is a Router now. `routerSessionId` is the
    // compatibility view and answers with the most recently registered one;
    // both are live, which is what lets two workspaces route independently.
    fireAgentCreated(fake, 'router-99')
    expect(runtime()!.routerSessionId).toBe('router-99')
    expect(runtime()!.routerRegistry.isRouter('router-42')).toBe(true)
    expect(runtime()!.routerRegistry.isRouter('router-99')).toBe(true)
  })

  it('scopes tools per preset with tools.restrict on the agent own context', async () => {
    const fake = await boot()
    // The mask is applied on the AGENT's own scoped context: the runtime
    // resolves `restrict`'s scope from the context the service is read through,
    // so a plugin-global read would be rejected outright.
    fireAgentCreated(fake, 'ws-2')
    expect(fake.agentCtxFor('ws-2').tools.restrict)
      .toHaveBeenCalledWith({ deny: ['router_route', 'router_read', 'router_reply'] })
    fireAgentCreated(fake, 'router-7')
    expect(fake.agentCtxFor('router-7').tools.restrict)
      .toHaveBeenCalledWith({ deny: ['worker_ack', 'worker_report', 'worker_handback'] })
    // The plugin never restricts through its own (global) context.
    expect(fake.restrict).not.toHaveBeenCalled()
  })

  // Regression: the GUI race. For a GUI-created session the preset selection is
  // committed to the projection AFTER the agent announces (the `agentPreset`
  // row lands at the end of the first turn), so `agent/created` alone reads a
  // not-yet-committed projection and classifies nothing. The
  // `agent-preset/selected` commit must pick up every session the creation
  // hook missed — identify, restrict, and register the prompt section.
  it('classifies a session from agent-preset/selected when agent/created read an uncommitted preset', async () => {
    // `presets` (a session-id → preset Map) drives `presetForSession` with
    // REAL projection semantics: no entry = no committed preset yet.
    const fake = makeTestCtx({
      presets: new Map<string, string>(),
    })
    await plugin.apply(fake.ctx, {}, { onRuntime: (r) => { fake.ctx.__runtime = r } })
    const ctx = fake.ctx
    const runtime = fake.runtime

    // The session exists (agent announced) but its preset is NOT committed yet:
    // `agent/created` reads an empty projection → no identification.
    fireAgentCreated(fake, 'gui-1')
    expect(runtime()!.routerSessionId).toBe('')
    const scope = fake.agentCtxFor('gui-1')
    expect(scope.tools.restrict).not.toHaveBeenCalled()
    expect(scope.systemPrompt!.section).not.toHaveBeenCalled()

    // The preset selection commits (turn end). The commit listener classifies.
    firePresetSelected(fake, 'gui-1', 'dsh-agent-orchestrator-router')
    expect(runtime()!.routerSessionId).toBe('gui-1')
    expect(scope.tools.restrict)
      .toHaveBeenCalledWith({ deny: ['worker_ack', 'worker_report', 'worker_handback'] })
    const sections = scope.systemPrompt!.section.mock.calls.map((c: any[]) => c[0])
    expect(sections.map((s: any) => s.name)).toEqual(['dsh-router'])

    // A worker-preset commit through the same path scopes the other way.
    fireAgentCreated(fake, 'gui-2')
    firePresetSelected(fake, 'gui-2', 'dsh-agent-orchestrator-worker')
    const wScope = fake.agentCtxFor('gui-2')
    expect(wScope.tools.restrict)
      .toHaveBeenCalledWith({ deny: ['router_route', 'router_read', 'router_reply'] })
    const wSections = wScope.systemPrompt!.section.mock.calls.map((c: any[]) => c[0])
    expect(wSections.map((s: any) => s.name)).toEqual(['dsh-worker'])
    // The first Router session keeps the role; the worker never steals it.
    expect(runtime()!.routerSessionId).toBe('gui-1')
  })

  it('ignores a preset commit for a session with no live agent', async () => {
    const fake = makeTestCtx({ presets: new Map<string, string>([
      ['res-1', 'dsh-agent-orchestrator-router'],
    ]) })
    await plugin.apply(fake.ctx, {}, { onRuntime: (r) => { fake.ctx.__runtime = r } })
    // The commit arrives for a session whose agent is gone (nothing to register
    // a section or scope a tool on): a safe no-op, never a crash.
    firePresetSelected(fake, 'res-1', 'dsh-agent-orchestrator-router')
    expect(fake.runtime()!.routerSessionId).toBe('')
    // Once the agent is live, the pre-step safety net classifies it.
    firePreStep(fake, fake.agentCtxFor('res-1') && { session: { id: 'res-1' }, ctx: fake.agentCtxFor('res-1') })
    expect(fake.runtime()!.routerSessionId).toBe('res-1')
    const scope = fake.agentCtxFor('res-1')
    const names = scope.systemPrompt!.section.mock.calls.map((c: any[]) => c[0].name)
    expect(names).toEqual(['dsh-router'])
  })

  // Regression: a creation trigger can fire before the agent's scoped services
  // are reachable. The classification must then be REPAIRED by a later trigger
  // (the per-step safety net) instead of being abandoned — the failure mode
  // that left a real Router session with no `dsh-router` section at all, so the
  // model wrote files directly instead of routing.
  it('repairs an unclassified session on agent/pre-step', async () => {
    const fake = makeTestCtx({ presets: new Map<string, string>([
      ['late-1', 'dsh-agent-orchestrator-router'],
    ]) })
    await plugin.apply(fake.ctx, {}, { onRuntime: (r) => { fake.ctx.__runtime = r } })

    // First trigger: an agent context WITHOUT the scoped services (the runtime
    // fact that breaks the tool/prompt half of classification in a real
    // session). Identification itself only needs the preset, so the Router is
    // already known — but no prompt section and no tool mask were applied.
    firePreStep(fake, { session: { id: 'late-1' }, ctx: {} })
    expect(fake.runtime()!.routerSessionId).toBe('late-1')
    const scope = fake.agentCtxFor('late-1')
    expect(scope.tools.restrict).not.toHaveBeenCalled()
    expect(scope.systemPrompt!.section).not.toHaveBeenCalled()

    // A later step carries the real, scoped context: the missing effects are
    // applied now, and only those (no duplicate identification side effects).
    firePreStep(fake, { session: { id: 'late-1' }, ctx: scope })
    expect(scope.tools.restrict)
      .toHaveBeenCalledWith({ deny: ['worker_ack', 'worker_report', 'worker_handback'] })
    expect(scope.systemPrompt!.section.mock.calls.map((c: any[]) => c[0].name)).toEqual(['dsh-router'])
  })

  it('applies each classification effect at most once per session', async () => {
    const fake = makeTestCtx({ presets: new Map<string, string>([
      ['once-1', 'dsh-agent-orchestrator-router'],
    ]) })
    await plugin.apply(fake.ctx, {}, { onRuntime: (r) => { fake.ctx.__runtime = r } })
    const scope = fake.agentCtxFor('once-1')
    const agent = { session: { id: 'once-1' }, ctx: scope }

    // Every step fires the safety net; a duplicate section would be assembled
    // into the prompt twice and a second restrict would stack masks.
    firePreStep(fake, agent)
    firePreStep(fake, agent)
    firePreStep(fake, agent)
    expect(scope.systemPrompt!.section).toHaveBeenCalledTimes(1)
    expect(scope.tools.restrict).toHaveBeenCalledTimes(1)
    expect(fake.runtime()!.routerSessionId).toBe('once-1')
  })

  // Regression: `agent/created`, `agent/pre-step` and `agent/inbox/inserted` are
  // dispatched with an agent scope carrier as `this`. Cordis asks that carrier's
  // filter whether a listener belongs to the agent's scope, so a
  // plugin-global listener is dropped unless it is registered GLOBAL. A fake
  // ctx never applies that filter, which is exactly why the missing option went
  // unnoticed while every hook stayed silent in a real session.
  it('registers the agent-scoped host listeners as global', async () => {
    const fake = await boot()
    for (const event of ['agent/created', 'agent/pre-step', 'agent/inbox/inserted']) {
      expect(fake.listenerOptions.get(event), `${event} must be global`)
        .toEqual({ global: true })
    }
  })

  // Regression: the Fast Path is an EXTRA delivery, not a redirect. The message
  // stayed in the Router's inbox, the Router judged it too, and a NEW task was
  // created — which made "set as follow-up target" look broken. `pre-step` can
  // replace the messages entering a step, so a delivered message is dropped
  // there and an all-delivered step is rejected (no model call at all).
  it('drops a Fast-Path-delivered message from the Router step', async () => {
    const fake = await boot()
    const ctx = fake.ctx
    const runtime = fake.runtime()!
    fireAgentCreated(fake, 'router-1')

    const t = runtime.store.createTask({ text: 'x', ref: 'r1' }, 'general')
    runtime.store.transition(t.id, 'running', 'router')
    // Arm the panel selection: this is the path the user reported.
    await ctx.remote.routerWorkerPanel.selectTarget(t.id)

    const fireInbox = (id: string, text: string): void => {
      ctx.__listeners.get('agent/inbox/inserted').forEach((fn: any) =>
        fn({
          agent: { session: { id: 'router-1' } },
          message: { role: 'user', source: { kind: 'user' }, id, content: [{ type: 'text', text }] },
        }))
    }
    const workerPrompts = (): number => ((ctx.sessionController.prompt as any).mock.calls as any[])
      .filter(([r]: any[]) => r.sessionId?.startsWith?.('sess-')).length

    fireInbox('m-delivered', '创建 smoke13.txt，内容写 hello')
    await vi.waitFor(() => { expect(workerPrompts()).toBeGreaterThan(0) })

    const agent = { session: { id: 'router-1' }, ctx: fake.agentCtxFor('router-1') }
    const own = { id: 'm-delivered', role: 'user', source: { kind: 'user' }, content: [] }
    const other = { id: 'm-other', role: 'user', source: { kind: 'user' }, content: [] }

    // The delivered message alone leaves nothing for the Router: reject the step
    // so the model is never asked (that ask is what created a second task).
    const onlyDelivered = await runPreStep(fake, agent, [own])
    expect(onlyDelivered.kind).toBe('reject')

    // A mixed batch keeps the undelivered message and drops only the delivered one.
    // The Task stays `running` (a delivery does not end it), so the selection
    // is armed again without a state change.
    await ctx.remote.routerWorkerPanel.selectTarget(t.id)
    fireInbox('m-delivered-2', `@${t.id} 再补两句`)
    await vi.waitFor(() => { expect(workerPrompts()).toBeGreaterThan(1) })
    const delivered2 = { id: 'm-delivered-2', role: 'user', source: { kind: 'user' }, content: [] }
    const mixed = await runPreStep(fake, agent, [delivered2, other])
    expect(mixed.kind).toBe('enter')
    expect(mixed.messages.map((m: any) => m.id)).toEqual(['m-other'])

    // A message the Fast Path never touched passes through unchanged.
    const untouched = await runPreStep(fake, agent, [other])
    expect(untouched.messages.map((m: any) => m.id)).toEqual(['m-other'])
  })

  // The Watchdog is only useful if it actually runs. Booting the plugin must
  // install its sweep timer (and a disabled Watchdog must install nothing).
  it('installs the Watchdog sweep when enabled and skips it when disabled', async () => {
    // The plugin's Config comes from `apply`'s second argument, not from the
    // fake context: pass the watchdog block there.
    const enabled = makeTestCtx()
    await plugin.apply(
      enabled.ctx,
      { watchdog: { enabled: true, sweepMs: 60000, silenceMs: 900000, queueRemindMs: 1800000 } },
      { onRuntime: (r) => { enabled.ctx.__runtime = r } },
    )
    expect(enabled.runtime()!.watchdog.enabled).toBe(true)
    expect(enabled.intervals).toHaveLength(1)
    expect(enabled.intervals[0].ms).toBe(60000)

    const off = makeTestCtx()
    await plugin.apply(
      off.ctx,
      { watchdog: { enabled: false, sweepMs: 60000, silenceMs: 900000, queueRemindMs: 1800000 } },
      { onRuntime: (r) => { off.ctx.__runtime = r } },
    )
    expect(off.runtime()!.watchdog.enabled).toBe(false)
    expect(off.intervals).toHaveLength(0)
  })

  // A Worker's own activity is the heartbeat: `session/event` for its session
  // must reach the Watchdog, or a streaming Worker would look silent and be
  // killed mid-reply.
  it('feeds Worker activity to the Watchdog from session/event', async () => {
    const fake = await boot()
    const ctx = fake.ctx
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r1' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments.length = 0
    task.assignments.push({ id: 'a1', taskId: task.id, state: 'running', workerSessionId: 'sess-hb' } as never)

    const touch = vi.spyOn(runtime.watchdog, 'touch')
    ctx.__listeners.get('session/event').forEach((fn: any) => fn({ id: 'sess-hb' }, { type: 'turn/start' }))

    expect(touch).toHaveBeenCalledWith('sess-hb')
  })
  // Reports submitted before the Router session is identified are DEFERRED,
  // not dropped: identifying the Router must flush them.
  it('flushes deferred report notifications when the Router is identified', async () => {
    const fake = await boot()
    const ctx = fake.ctx
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'x', ref: 'r1' }, 'general')

    // No Router yet: the notification cannot be injected, so it waits.
    // (`progress` would be recorded silently — it is never announced.)
    await runtime.relay.submit(task.id, { kind: 'ready', summary: 'done', producedAt: 1 })
    expect((ctx.sessionController.prompt as any).mock.calls.length).toBe(0)
    expect(runtime.relay.pendingCount).toBe(1)

    // The Router appears: the deferred notification goes out.
    fireAgentCreated(fake, 'router-1')
    await vi.waitFor(() => {
      expect(runtime.relay.pendingCount).toBe(0)
      expect((ctx.sessionController.prompt as any).mock.calls.length).toBeGreaterThan(0)
    })
  })
  // `roleMap[type].toolAllowList` decides which GLOBAL tools a Worker may see,
  // on top of the preset mask. The two intersect: an allow list can never
  // re-enable a tool the preset denied.
  it('applies the task type tool allow list to a worker session', async () => {
    const fake = makeTestCtx()
    // The plugin's Config comes from `apply`, not from the fake context.
    await plugin.apply(
      fake.ctx,
      {
        roleMap: {
          research: { promptFragment: '', toolAllowList: ['read', 'grep'], modelTier: 'light' },
          plain: { promptFragment: '', toolAllowList: [], modelTier: 'strong' },
        },
      },
      { onRuntime: (r) => { fake.ctx.__runtime = r } },
    )
    const ctx = fake.ctx
    const runtime = fake.runtime()!

    // A Task of type `research` owns the worker session 'worker-research'.
    const task = runtime.store.createTask({ text: 'x', ref: 'r1' }, 'research')
    task.assignments.length = 0
    task.assignments.push({ id: 'a1', taskId: task.id, state: 'running', workerSessionId: 'worker-research' } as never)

    fireAgentCreated(fake, 'worker-research')
    const scope = fake.agentCtxFor('worker-research')
    // Two restrictions, not one: the preset mask is applied at creation, the
    // per-type allow list once the Task link exists (it does not at
    // `agent/created` — the session is created, then attached). `restrict`
    // intersects, so the preset mask still holds.
    expect(scope.tools.restrict).toHaveBeenCalledWith({
      deny: ['router_route', 'router_read', 'router_reply'],
    })
    expect(scope.tools.restrict).toHaveBeenCalledWith({
      allow: ['read', 'grep', 'worker_ack', 'worker_report', 'worker_handback'],
    })

    // A type with no allow list keeps the preset-only mask.
    const plainTask = runtime.store.createTask({ text: 'y', ref: 'r2' }, 'plain')
    plainTask.assignments.length = 0
    plainTask.assignments.push({ id: 'a2', taskId: plainTask.id, state: 'running', workerSessionId: 'worker-plain' } as never)
    fireAgentCreated(fake, 'worker-plain')
    expect(fake.agentCtxFor('worker-plain').tools.restrict)
      .toHaveBeenCalledWith({ deny: ['router_route', 'router_read', 'router_reply'] })
  })
  // `approval/request` is a waterfall: a listener that awaits the user without
  // calling `next()` hides every listener after it, and the shipped approval UI
  // does exactly that. Without `prepend` this plugin never saw a single request
  // in a live session (two hours, zero log lines), so the panel had nothing to
  // show and no way to answer.
  it('registers the approval listener ahead of the shipped answerer', async () => {
    const fake = await boot()
    const options = fake.listenerOptions.get('approval/request')
    expect(options).toEqual({ global: true, prepend: true })
  })
  // The startup repair: a Task whose link was lost gets it back from the session
  // table, because each Worker session lives in `<workspace>/tasks/<taskId>`.
  // Without it the panel can never open that transcript and the Watchdog thinks
  // the task was never launched.
  it('relinks a task from the session whose cwd names it', async () => {
    const store = new TaskStore()
    const orphan = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(orphan.id, 'running', 'router')

    const fake = makeTestCtx()
    // A stored session whose cwd is this task's directory.
    ;(fake.ctx as any).sessionPersistence = {
      list: async () => [{
        header: {
          id: 'sess-recovered',
          cwd: `C:/ws/tasks/${orphan.id}`,
          createdAt: 1,
        },
      }],
    }
    await plugin.apply(fake.ctx, {}, {
      kv: {
        get: () => JSON.stringify({ tasks: store.listTasks(), dispositions: [] }),
        set: () => {},
      },
      onRuntime: (r) => { fake.ctx.__runtime = r },
    })

    const restored = fake.runtime()!.store.getTask(orphan.id)!
    expect(restored.assignments[0].workerSessionId).toBe('sess-recovered')
  })
  // A Worker's relative paths must land in its own task directory. The session
  // cwd is the workspace root (for sidebar grouping), so a real run wrote
  // `smoke19.txt` into the root and concurrent Workers would collide there.
  it('guards a worker session file tools with its task directory', async () => {
    const fake = makeTestCtx()
    await plugin.apply(fake.ctx, {}, { onRuntime: (r) => { fake.ctx.__runtime = r } })
    const runtime = fake.runtime()!

    const task = runtime.store.createTask({ text: 'x', ref: 'r1' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments.length = 0
    task.assignments.push({ id: 'a1', taskId: task.id, state: 'running', workerSessionId: 'worker-g' } as never)

    // The manager reports where the Task works; the guard reads it from there.
    const workDir = join(process.cwd(), 'ws', 'tasks', task.id)
    runtime.workDirs.set(task.id, workDir)

    // A shipped file tool the Worker can shadow.
    const execute = vi.fn(async () => 'ok')
    ;(fake.ctx as any).tools = {
      get: (name: string) => name === 'write'
        ? { name: 'write', description: '', inputSchema: { type: 'object' }, execute }
        : undefined,
    }

    fireAgentCreated(fake, 'worker-g')
    const scope = fake.agentCtxFor('worker-g')

    // The scoped registration is the wrapper; run it and check the rewrite.
    const registered = (scope.tools.register as any).mock.calls
      .map(([def]: [any]) => def)
      .find((def: any) => def?.name === 'write')
    expect(registered, 'write is shadowed for this worker').toBeTruthy()
    await registered.execute({ path: 'smoke19.txt', content: 'hi' })
    expect(execute).toHaveBeenCalledWith({ path: join(workDir, 'smoke19.txt'), content: 'hi' })
  })
  it('the panel selection becomes the Fast Path target', async () => {
    const fake = await boot()
    const ctx = fake.ctx
    const runtime = fake.runtime
    await ctx.remote.routerWorkerPanel.selectTarget('task-abc')
    expect(runtime()!.selectedTaskId).toBe('task-abc')
  })

  // CRITICAL #2: the Fast Path is wired from `agent/inbox/inserted`. A message
  // arriving in the identified Router session that carries an explicit
  // `@task-…` reference goes straight to the Worker (no router tool runs) and
  // CLEARS the panel selection; a message without one stays on the Slow Path.
  it('wires the Fast Path from an inbox message in the Router session', async () => {
    const fake = await boot()
    const ctx = fake.ctx
    const runtime = fake.runtime()!
    fireAgentCreated(fake, 'router-1')
    // A task that exists and is running, referenced explicitly.
    const t = runtime.store.createTask({ text: 'x', ref: 'r1' }, 'general')
    runtime.store.transition(t.id, 'running', 'router')
    const registered = ctx.tools.register.mock.calls.map(([d]: any[]) => d)
    const launch = registered.find((d: any) => d.name === 'router_route')
    expect(launch).toBeDefined()
    const launchSpy = vi.spyOn(launch, 'execute')

    const fire = (message: unknown): void => {
      ctx.__listeners.get('agent/inbox/inserted').forEach((fn: any) =>
        fn({
          agent: { session: { id: 'router-1' } },
          message: {
            role: 'user',
            source: { kind: 'user' },
            id: 'm1',
            content: [(message as any).content?.[0] ?? message],
          },
        }))
    }

    // A user message with an explicit reference takes the Fast Path: the
    // Worker's session receives it and NO router tool executes.
    fire({ content: [{ type: 'text', text: `@${t.id} 请继续` }] })
    await vi.waitFor(() => {
      const calls = (ctx.sessionController.prompt as any).mock.calls as any[]
      expect(calls.some(([r]: any[]) => r.sessionId?.startsWith?.('sess-'))).toBe(true)
    })
    expect(launchSpy).not.toHaveBeenCalled()
    // The selection was consumed/cleared after a successful Fast Path.
    expect(runtime.selectedTaskId).toBeUndefined()

    // A plain message stays on the Slow Path: no Worker prompt, no tool run.
    const promptCallsBefore = (ctx.sessionController.prompt as any).mock.calls.length
    fire({ content: [{ type: 'text', text: '普通消息' }] })
    await new Promise(r => setTimeout(r, 10))
    expect((ctx.sessionController.prompt as any).mock.calls.length).toBe(promptCallsBefore)
    expect(launchSpy).not.toHaveBeenCalled()

    // The PANEL selection is the other Fast Path trigger, and it is consumed:
    // the next message goes to the selected task and the selection is cleared.
    await ctx.remote.routerWorkerPanel.selectTarget(t.id)
    expect(runtime.selectedTaskId).toBe(t.id)
    const callsBeforeSelection = (ctx.sessionController.prompt as any).mock.calls.length
    fire({ content: [{ type: 'text', text: '接着做' }] })
    await vi.waitFor(() => {
      expect((ctx.sessionController.prompt as any).mock.calls.length).toBeGreaterThan(callsBeforeSelection)
    })
    await vi.waitFor(() => { expect(runtime.selectedTaskId).toBeUndefined() })
    expect(launchSpy).not.toHaveBeenCalled()
  })

  it('a message in a non-Router session never takes the Fast Path', async () => {
    const fake = await boot()
    const ctx = fake.ctx
    const runtime = fake.runtime()!
    fireAgentCreated(fake, 'router-1')
    const t = runtime.store.createTask({ text: 'x', ref: 'r1' }, 'general')
    runtime.store.transition(t.id, 'running', 'router')
    ctx.__listeners.get('agent/inbox/inserted').forEach((fn: any) =>
      fn({
        agent: { session: { id: 'worker-9' } },
        message: {
          role: 'user', source: { kind: 'user' }, id: 'm2',
          content: [{ type: 'text', text: `@${t.id} from a worker session` }],
        },
      }))
    await new Promise(r => setTimeout(r, 10))
    expect((ctx.sessionController.prompt as any).mock.calls).toHaveLength(0)
  })

  // IMPORTANT #5: when NO Router-preset Agent ever appears, the plugin emits
  // ONE explicit diagnostic instead of staying silent (no session id → no
  // replies, nothing relayed).
  it('diagnoses once when no router-preset agent is ever seen', async () => {
    const fake = await boot()
    const ctx = fake.ctx
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    errSpy.mockClear()
    // A worker-preset agent is announced but never a router-preset one.
    fireAgentCreated(fake, 'ws-1')
    expect(errSpy).toHaveBeenCalledTimes(1)
    expect(String(errSpy.mock.calls[0])).toMatch(/router preset.*unidentified/i)
    // A second worker agent does NOT repeat the warning.
    fireAgentCreated(fake, 'ws-2')
    expect(errSpy).toHaveBeenCalledTimes(1)
    // A late router-preset agent identifies the session and stops further warns.
    fireAgentCreated(fake, 'router-1')
    fireAgentCreated(fake, 'ws-3')
    expect(errSpy).toHaveBeenCalledTimes(1)
    errSpy.mockRestore()
  })

  // IMPORTANT #7: a handed-back message that arrives before Router
  // identification is QUEUED and flushed once the session is known, never
  // dropped; and an inject that throws is observed (no unhandled rejection).
  it('queues a slow-path message until the Router session is identified', async () => {
    const fake = await boot()
    const ctx = fake.ctx
    const runtime = fake.runtime()!
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    errSpy.mockClear()
    // A Worker session exists and hands a message back BEFORE the Router is up.
    const t = runtime.store.createTask({ text: 'x', ref: 'r1' }, 'general')
    runtime.store.transition(t.id, 'running', 'router')
    runtime.store.getTask(t.id)!.assignments[0].workerSessionId = 'ws-1'
    const workerDefs = Object.fromEntries(
      ctx.tools.register.mock.calls.map(([d]: any[]) => d).filter((d: any) => d.name?.startsWith('worker_'))
        .map((d: any) => [d.name, d]),
    )
    const input = runtime.store.addInput(t.id, 'fan-out', 'the original')
    // onSlowPath fires with the Router session still unknown.
    await workerDefs.worker_handback.execute(
      { taskId: t.id, inputId: input.id, reason: 'not mine' },
      { agent: { session: { id: 'ws-1' } } } as never,
    )
    // Nothing was injected yet (no Router session).
    expect((ctx.sessionController.prompt as any).mock.calls).toHaveLength(0)
    // The Router session is identified; the queued message is flushed.
    fireAgentCreated(fake, 'router-1')
    await vi.waitFor(() => {
      expect((ctx.sessionController.prompt as any).mock.calls.length).toBeGreaterThan(0)
    })
    const payload = JSON.parse(
      (ctx.sessionController.prompt as any).mock.calls[0][0].content[0].text as string,
    )
    expect(payload.type).toBe('slow-path')
    expect(payload.sourceRef).toBe(input.id)
    errSpy.mockRestore()
  })
})

describe('watchdog wiring', () => {
  // A real-session review found the Watchdog constructed TWICE: `apply` started
  // the sweep inside a `ctx.effect` (which runs synchronously) against the
  // instance `buildRuntime` made, then replaced `runtime.watchdog` with a new
  // one carrying the reminder hook. The heartbeat fed the REPLACEMENT, so the
  // instance the timer scanned had an empty activity map and judged every Worker
  // by the "never spoke" window — cancelling live work after a few minutes.
  //
  // The invariant: the instance the timer scans is the one `session/event` feeds.
  it('feeds the heartbeat to the instance the sweep timer scans', async () => {
    const fake = makeTestCtx()
    await plugin.apply(fake.ctx, { watchdog: { sweepMs: 60000, silenceMs: 900_000, noResponseMs: 300_000 } } as never, {
      onRuntime: (r) => { fake.ctx.__runtime = r },
    })
    const runtime = fake.runtime()!
    const task = runtime.store.createTask({ text: 'slow', ref: 'r-slow' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments.length = 0
    task.assignments.push({ id: 'a1', taskId: task.id, state: 'running', workerSessionId: 'sess-slow' } as never)

    // A heartbeat arrives for that Worker (what `session/event` does).
    runtime.watchdog.touch('sess-slow')

    // Six minutes pass: past noResponseMs (5 min), inside silenceMs (15 min).
    const original = Date.now
    try {
      Date.now = () => original() + 6 * 60_000
      // The timer the plugin registered is what would fire in production.
      const sweep = fake.intervals.find((i) => i.ms === 60000)
      expect(sweep, 'the sweep interval is registered').toBeTruthy()
      sweep!.fn()
    } finally {
      Date.now = original
    }

    // With ONE instance the heartbeat was seen, so the short "never spoke"
    // window does not apply and the task keeps running.
    expect(runtime.store.getTask(task.id)!.state).toBe('running')
  })
})

describe('per-task masks retry', () => {
  // The Host announces the Agent DURING `createWorkerSession`, i.e. BEFORE
  // `attachSession` writes the Task→Session link. Doing the path guard (and the
  // per-type allow list) inside the one-shot `scoped` block meant they never
  // ran in a real launch — which is why a Worker still wrote into the workspace
  // root, and why `toolAllowList` looked applied but was not.
  it('applies the path guard on the classification AFTER the session is linked', async () => {
    const fake = makeTestCtx()
    await plugin.apply(fake.ctx, {}, { onRuntime: (r) => { fake.ctx.__runtime = r } })
    const runtime = fake.runtime()!
    const execute = vi.fn(async () => 'ok')
    ;(fake.ctx as any).tools = {
      get: (name: string) => name === 'write'
        ? { name: 'write', description: '', inputSchema: { type: 'object' }, execute }
        : undefined,
    }

    // 1. The Agent appears while the session is still being created: no link yet.
    fireAgentCreated(fake, 'worker-late')
    const scope = fake.agentCtxFor('worker-late')
    expect(
      (scope.tools.register as any).mock.calls.length,
      'nothing to guard yet: the Task link does not exist',
    ).toBe(0)

    // 2. `attachSession` runs, then a step begins — pre-step re-classifies.
    const task = runtime.store.createTask({ text: 'x', ref: 'r-late' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments.length = 0
    task.assignments.push({ id: 'a', taskId: task.id, state: 'running', workerSessionId: 'worker-late' } as never)
    const workDir = join(process.cwd(), 'ws', 'tasks', task.id)
    runtime.workDirs.set(task.id, workDir)

    firePreStep(fake, { session: { id: 'worker-late' }, ctx: fake.agentCtxFor('worker-late') })

    // 3. Now the guard registers, and the wrapper rewrites a relative path.
    const registered = (scope.tools.register as any).mock.calls
      .map(([def]: [any]) => def)
      .find((def: any) => def?.name === 'write')
    expect(registered, 'the guard is applied on the retried classification').toBeTruthy()
    await registered.execute({ path: 'smoke19.txt', content: 'hi' })
    expect(execute).toHaveBeenCalledWith({ path: join(workDir, 'smoke19.txt'), content: 'hi' })
  })
})

describe('fast path vs injected messages', () => {
  // A review reproduced this: an injected message re-enters
  // `agent/inbox/inserted`, so with a task selected in the panel a Worker's
  // report was delivered INTO that Worker and the Router never saw it. A
  // Worker's summary containing `@task-…` could also fan out into another task.
  it('does not treat a message the plugin injected as a human request', async () => {
    const fake = makeTestCtx()
    await plugin.apply(fake.ctx, {}, { onRuntime: (r) => { fake.ctx.__runtime = r } })
    const runtime = fake.runtime()!
    const router = runtime.store.createTask({ text: 'a', ref: 'r-a' }, 'general')
    const victim = runtime.store.createTask({ text: 'b', ref: 'r-b' }, 'general')
    runtime.routerSessionId = 'router-1'
    runtime.selectedTaskId = victim.id

    // The bridge mints and records the id when it injects.
    const { rememberInjectedRequest } = await import('../src/host/session-bridge.ts')
    const rpcId = 'req-injected-1'
    rememberInjectedRequest(rpcId)

    // Observable through the session controller: a delivery would prompt a Worker session.
    const prompts = (): number => (fake.ctx.sessionController.prompt as any).mock.calls.length
    // The message a report/reminder injection produces, carrying the minted id.
    fake.ctx.__listeners.get('agent/inbox/inserted').forEach((fn: any) =>
      fn({
        agent: { session: { id: 'router-1' } },
        message: {
          role: 'user',
          id: 'm-injected',
          source: { kind: 'user', rpcId },
          content: [{ type: 'text', text: '@' + router.id + ' the report is ready' }],
        },
      }))

    // The message is NOT fan-out material, so nothing was delivered to a Worker.
    expect(prompts(), "an injected message is not fan-out material").toBe(0)
  })
})

describe('report relay retry, wired through the plugin', () => {
  // The relay's retry ladder had no coverage at the ENTRY level: fake-ctx had no
  // `setTimeout`, so the scheduled retry could never run and a broken wiring
  // (or a missing scheduler) stayed invisible. This drives the real activation.
  it('schedules a retry when the Router injection fails, and delivers on the retry', async () => {
    const fake = makeTestCtx()
    await plugin.apply(fake.ctx, { relay: { enabled: true, delaysMs: [1000], maxAttempts: 3 } } as never, {
      onRuntime: (r) => { fake.ctx.__runtime = r },
    })
    const runtime = fake.runtime()!
    runtime.routerSessionId = 'router-1'

    // A task whose report must reach the Router.
    const task = runtime.store.createTask({ text: 'x', ref: 'r1' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')

    // The first injection throws; the retry succeeds.
    const prompt = fake.ctx.sessionController.prompt as unknown as ReturnType<typeof vi.fn>
    prompt.mockRejectedValueOnce(new Error('host refused'))

    await runtime.relay.submit(task.id, { kind: 'ready', summary: 'done', producedAt: 1 })

    // The failure scheduled a retry through ctx.setTimeout.
    expect(fake.timeouts.length, 'a retry was scheduled').toBeGreaterThan(0)
    // The caller never saw the transport failure.
    expect(runtime.store.getTask(task.id)!.latestReport?.kind).toBe('ready')

    // Run the scheduled attempt: this time the injection lands.
    const scheduled = fake.timeouts[0]
    expect(scheduled.ms).toBe(1000)
    scheduled.fn()
    await vi.waitFor(() => {
      expect(prompt.mock.calls.length).toBeGreaterThanOrEqual(2)
      // The queued delivery is retired once it lands.
      expect(runtime.relay.pendingCount).toBe(0)
    })
  })
})

describe('recovery: a Worker session that exists but lost its link', () => {
  // task-ff34af0fe1: the Session was created (63ms after the Task), the user
  // stopped the run while the Host was still creating it, and the Task was left
  // pointing at nothing while the conversation stayed visible in the sidebar.
  //
  // The rule that decides "which Task does this Session belong to" is what got
  // it wrong: it only accepted `<root>/tasks/<taskId>` cwds, and Worker Sessions
  // have had the WORKSPACE ROOT as their cwd since the grouping change.
  it('finds the task from a workspace-root session by its title', () => {
    expect(matchTaskFromSessionHeader({
      cwd: 'E:\\AIWork\\Deepseek\\SuperAgent',
      title: '新建 strome24.txt · task-ff34af0fe1',
    })).toBe('task-ff34af0fe1')
  })

  it('still understands the old task-directory cwd', () => {
    expect(matchTaskFromSessionHeader({
      cwd: 'E:\\AIWork\\Deepseek\\SuperAgent\\tasks\\task-abc123',
    })).toBe('task-abc123')
  })

  // The real shape of task-ff34af0fe1: a Session created inside the stop-race
  // never got the Task id in its title (rename runs after the race returns), so
  // DSH named it after the user's request. That makes the request text a usable
  // key — for a Task that owns no session of its own.
  it('falls back to the original request when the title carries no task id', () => {
    const unlinked = [{ id: 'task-111', source: { text: '帮我新建个strome24.txt文件，在文件里写hello world1234' } }]
    expect(matchTaskFromSessionHeader(
      { cwd: 'E:\\AIWork\\Deepseek\\SuperAgent', title: '帮我新建个strome24.txt文件，在文件里写hello world1234' },
      unlinked,
    )).toBe('task-111')
  })

  it('refuses the fallback when two Tasks asked the same thing', () => {
    const unlinked = [
      { id: 'task-111', source: { text: 'same request' } },
      { id: 'task-222', source: { text: 'same request' } },
    ]
    // A coin flip would attach the conversation to the wrong Task.
    expect(matchTaskFromSessionHeader({ title: 'same request' }, unlinked)).toBeUndefined()
  })

  // The header has NO title: `sessionPersistence.list()`/`stat()` return only the
  // log's first line, and the title is a later event whose projection sits in the
  // session cache. Without reading it, the title rule could never fire.
  it('accepts a title read from the projection cache', () => {
    const unlinked = [{ id: 'task-ff34af0fe1', source: { text: '帮我新建个strome24.txt文件，在文件里写hello world1234' } }]
    // Header carries neither a task id nor a title — exactly the broken shape.
    expect(matchTaskFromSessionHeader(
      { cwd: 'E:\\AIWork\\Deepseek\\SuperAgent' },
      unlinked,
      '帮我新建个strome24.txt文件，在文件里写hello world1234',
    )).toBe('task-ff34af0fe1')
  })

  it('prefers the task id in the title over the request text', () => {
    const unlinked = [{ id: 'task-111', source: { text: 'x' } }]
    expect(matchTaskFromSessionHeader({ title: 'x · task-999' }, unlinked)).toBe('task-999')
  })

  it('ignores a session that belongs to neither shape', () => {
    expect(matchTaskFromSessionHeader({ cwd: 'E:\\AIWork\\Deepseek\\SuperAgent' })).toBeUndefined()
    expect(matchTaskFromSessionHeader({ cwd: '/home/x', title: 'unrelated chat' })).toBeUndefined()
  })
})

describe('spec §11: a turn that ends without a report', () => {
  // The module has its own unit tests; this one proves the ENTRY subscribes the
  // event and reaches it. The listener is serial, so a throw here would fail the
  // turn — it must be contained.
  it('asks the worker for a report through the real activation', async () => {
    const fake = makeTestCtx()
    await plugin.apply(fake.ctx, {}, { onRuntime: (r) => { fake.ctx.__runtime = r } })
    const runtime = fake.runtime()!

    const task = runtime.store.createTask({ text: 'x', ref: 'r-turn' }, 'general')
    runtime.store.transition(task.id, 'running', 'router')
    task.assignments.length = 0
    task.assignments.push({ id: 'a', taskId: task.id, state: 'running', workerSessionId: 'worker-turn' } as never)

    const prompts = (fake.ctx.sessionController.prompt as any).mock.calls.length
    fake.ctx.__listeners.get('agent/turn-stopping')?.forEach((fn: any) =>
      fn({ agent: { session: { id: 'worker-turn' } }, turn: 1 }))

    // The ask is an injection into that worker session.
    await vi.waitFor(() => {
      expect((fake.ctx.sessionController.prompt as any).mock.calls.length).toBeGreaterThan(prompts)
    })
    expect(runtime.store.getTask(task.id)!.state).toBe('running')
  })

  it('does not disturb the turn when the handler fails internally', async () => {
    const fake = makeTestCtx()
    await plugin.apply(fake.ctx, {}, { onRuntime: (r) => { fake.ctx.__runtime = r } })
    // No task owns this session, so the watcher ignores it; the point is that the
    // serial listener completes without throwing either way.
    expect(() => {
      fake.ctx.__listeners.get('agent/turn-stopping')?.forEach((fn: any) =>
        fn({ agent: { session: { id: 'nobody' } }, turn: 1 }))
    }).not.toThrow()
  })
})

describe('router role follows the preset', () => {
  // Real session b550c28c: it started as the router preset, the user switched it
  // to `standard`, switched back, then to `standard` again. The plugin kept the
  // FIRST identification forever, so Worker reports were still injected into a
  // session the user considered ordinary — and that session, being `standard`,
  // also had an unrestricted tool surface.
  it('drops the router role when its session switches to another preset', async () => {
    const fake = makeTestCtx()
    await plugin.apply(fake.ctx, {}, { onRuntime: (r) => { fake.ctx.__runtime = r } })
    const runtime = fake.runtime()!

    fireAgentCreated(fake, 'router-a')
    expect(runtime.routerSessionId).toBe('router-a')

    // The user switches that session to `standard`; the preset-commit signal
    // carries the new preset.
    firePresetSelected(fake, 'router-a', 'standard')
    expect(runtime.routerSessionId, 'the role must not survive a preset change').toBe('')

    // Switching back re-identifies it.
    firePresetSelected(fake, 'router-a', 'dsh-agent-orchestrator-router')
    expect(runtime.routerSessionId).toBe('router-a')
  })

  it('keeps the role when an unrelated session changes preset', async () => {
    const fake = makeTestCtx()
    await plugin.apply(fake.ctx, {}, { onRuntime: (r) => { fake.ctx.__runtime = r } })
    const runtime = fake.runtime()!

    fireAgentCreated(fake, 'router-b')
    firePresetSelected(fake, 'someone-else', 'standard')
    expect(runtime.routerSessionId).toBe('router-b')
  })
})
