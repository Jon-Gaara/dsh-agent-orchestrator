// 只读探针 v3：验证三个可疑缺陷（不修改仓库任何文件）
//  A. Watchdog 双实例 → 心跳/巡检分离 + 队列提醒回调丢失
//  B. router_route kind:'stop' 只改状态，不取消 Worker、不释放槽位
//  C. Fast Path 的人类槽位 acquire/release 计数漂移
import { describe, it, expect } from 'vitest'
import * as plugin from '../../src/index.ts'
import { makeTestCtx } from '../../tests/fake-ctx.ts'
import { WorkerSlots } from '../../src/core/slots.ts'
import { TaskStore } from '../../src/core/store.ts'
import { routeDecision } from '../../src/core/routing.ts'

describe('A. watchdog double instance', () => {
  it('the sweep timer drives the FIRST instance; heartbeats and onQueueRemind go to the SECOND', async () => {
    const fake = makeTestCtx()
    let runtime: any
    await plugin.apply(
      fake.ctx,
      { watchdog: { enabled: true, sweepMs: 60000, silenceMs: 900000, queueRemindMs: 60000, noResponseMs: 300000 } },
      { onRuntime: (r) => { runtime = r; fake.ctx.__runtime = r } },
    )
    const store = runtime.store

    // A queued (pending) task waiting 10 minutes.
    const queued = store.createTask({ text: 'q', ref: 'rq' }, 'general')
    queued.updatedAt = Date.now() - 10 * 60 * 1000

    // One sweep tick.
    fake.intervals[0].fn()

    // onQueueRemind on the SECOND instance would have injected into the Router
    // session; nothing is injected because the timer drives the FIRST instance,
    // which was built without onQueueRemind.
    const injected = (fake.ctx.sessionController.prompt as any).mock.calls.length
    console.log(JSON.stringify({ queueReminderInjected: injected }))
    expect(injected).toBe(0)
  })
})

describe('B. router stop does not cancel the Worker or free the slot', () => {
  it('leaves the slot held and the session live', () => {
    const store = new TaskStore()
    const slots = new WorkerSlots(3)
    const task = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    store.transition(task.id, 'running', 'router')
    task.assignments[0].workerSessionId = 'sess-live'
    task.assignments[0].state = 'running'
    slots.tryAcquire('launch') // the launch took a slot

    const result = routeDecision({ sourceRef: 'r1', kind: 'stop', targetTaskId: task.id }, store, 'router-1')

    console.log(JSON.stringify({
      decision: result.decision,
      taskState: store.getTask(task.id)!.state,
      assignmentState: task.assignments[0].state,
      workerSessionIdStillSet: task.assignments[0].workerSessionId,
      slotsRunning: slots.runningCount(),
    }))
    // The Router-model stop left the Worker session alive and the slot held.
    expect(result.decision).toBe('stopped')
    expect(slots.runningCount()).toBe(1)
    expect(task.assignments[0].workerSessionId).toBe('sess-live')
  })
})

describe('C. human slot accounting drifts when two deliveries overlap', () => {
  it('release() returns the wrong bucket, so runningCount leaks', async () => {
    const slots = new WorkerSlots(1)
    // Pool full: one launch occupies the only normal slot.
    expect(slots.tryAcquire('launch')).toBe(true)
    expect(slots.runningCount()).toBe(1)

    // Two overlapping human deliveries (both await inside tryAcquire..release).
    const a = slots.tryAcquire('human') // normal full -> humanExtra 1
    const b = slots.tryAcquire('human') // humanExtra already 1 -> refused
    console.log(JSON.stringify({ a, b, running: slots.runningCount() }))

    // Now the launch's worker finishes and releases FIRST (extra-first rule
    // wrongly decrements humanExtra, not the normal slot).
    slots.release()
    console.log(JSON.stringify({
      afterLaunchRelease: { running: slots.runningCount(), pending: slots.pendingCount() },
    }))

    // A fresh launch should now find a free slot — but it does not.
    const canLaunch = slots.tryAcquire('launch')
    console.log(JSON.stringify({ canLaunchAfterFreeingWorker: canLaunch, running: slots.runningCount() }))
    expect(canLaunch).toBe(false)
  })
})
