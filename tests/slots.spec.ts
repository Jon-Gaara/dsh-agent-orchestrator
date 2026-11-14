// tests/slots.spec.ts
import { describe, it, expect } from 'vitest'
import { WorkerSlots } from '../src/core/slots.ts'

describe('WorkerSlots', () => {
  it('caps concurrent launches at maxWorkers', () => {
    const s = new WorkerSlots(2)
    expect(s.tryAcquire('launch')).toBe(true)
    expect(s.tryAcquire('launch')).toBe(true)
    expect(s.tryAcquire('launch')).toBe(false)
  })

  it('allows one extra slot for a human message or status request', () => {
    const s = new WorkerSlots(2)
    s.tryAcquire('launch'); s.tryAcquire('launch')
    expect(s.tryAcquire('human')).toBe(true)
    expect(s.tryAcquire('human')).toBe(false)
  })

  it('queues in creation order and wakes have priority over launches', () => {
    const s = new WorkerSlots(1)
    s.tryAcquire('launch')
    s.enqueue('task-a'); s.enqueue('task-b')
    s.enqueueWake('task-c')
    expect(s.drain()).toEqual(['task-c', 'task-a', 'task-b'])
  })
})

describe('WorkerSlots accounting', () => {
  it('gives a human slot a normal slot while one is free', () => {
    const s = new WorkerSlots(3)
    expect(s.tryAcquire('human')).toBe(true)
    expect(s.runningCount()).toBe(1)
    expect(s.tryAcquire('launch')).toBe(true)
    expect(s.runningCount()).toBe(2)
    expect(s.tryAcquire('launch')).toBe(true)
    expect(s.tryAcquire('launch')).toBe(false)
  })

  it('releases the human extra slot before a normal slot', () => {
    const s = new WorkerSlots(1)
    expect(s.tryAcquire('launch')).toBe(true)
    expect(s.tryAcquire('human')).toBe(true) // only the extra slot is left
    s.release() // must free the extra, not the normal slot
    // This is the assertion that makes the rule falsifiable: with extra-first
    // ordering `running` is still 1, so a launch is refused; with normal-first
    // ordering `running` dropped to 0 and the launch would be granted. The
    // refusal consumes no slot, so the rest of the test is unaffected.
    expect(s.tryAcquire('launch')).toBe(false)
    expect(s.tryAcquire('human')).toBe(true)
    expect(s.tryAcquire('human')).toBe(false)
    s.release()
    s.release()
    expect(s.runningCount()).toBe(0)
    expect(s.tryAcquire('launch')).toBe(true)
  })

  it('never underflows when releasing with no slot held', () => {
    const s = new WorkerSlots(2)
    s.release()
    s.release()
    expect(s.runningCount()).toBe(0)
    expect(s.tryAcquire('launch')).toBe(true)
    expect(s.tryAcquire('launch')).toBe(true)
    expect(s.tryAcquire('launch')).toBe(false)
  })

  it('de-duplicates queued task ids and counts queue plus wakes', () => {
    const s = new WorkerSlots(1)
    s.enqueue('task-a'); s.enqueue('task-a'); s.enqueue('task-b')
    s.enqueueWake('task-c'); s.enqueueWake('task-c')
    expect(s.pendingCount()).toBe(3)
  })

  it('counts an id in BOTH the queue and the wakes as ONE pending task', () => {
    const s = new WorkerSlots(1)
    // A launch found the pool full (queued) and a Fast Path follow-up woke it.
    s.enqueue('task-a'); s.enqueueWake('task-a')
    expect(s.pendingCount()).toBe(1)
    // And it drains exactly once — the wake first, the queue entry dropped.
    expect(s.drain()).toEqual(['task-a'])
    expect(s.pendingCount()).toBe(0)
  })

  it('drains wakes before the queue and clears both lists', () => {
    const s = new WorkerSlots(1)
    s.enqueue('task-a'); s.enqueue('task-b')
    s.enqueueWake('task-c'); s.enqueueWake('task-d')
    expect(s.drain()).toEqual(['task-c', 'task-d', 'task-a', 'task-b'])
    expect(s.pendingCount()).toBe(0)
    expect(s.drain()).toEqual([])
  })

  it('does not free a slot when the queue is drained', () => {
    const s = new WorkerSlots(1)
    s.tryAcquire('launch')
    s.enqueue('task-a')
    expect(s.drain()).toEqual(['task-a'])
    expect(s.tryAcquire('launch')).toBe(false)
  })
})
