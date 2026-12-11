/**
 * Multi-Router support: membership is a set, and each Router keeps its own Fast
 * Path target.
 *
 * The plugin used to hold two single values (`routerSessionId`,
 * `selectedTaskId`). A second workspace's Router registered, replied and routed
 * nothing — every lookup answered with the first one — and arming a target in one
 * conversation armed the Fast Path of every conversation.
 */
import { describe, it, expect } from 'vitest'
import { RouterRegistry } from '../src/host/router-registry.ts'

describe('Router membership', () => {
  it('tracks every Router, not just the first', () => {
    const reg = new RouterRegistry()
    expect(reg.register('router-a')).toBe(true)
    expect(reg.register('router-b')).toBe(true)
    expect(reg.isRouter('router-a')).toBe(true)
    expect(reg.isRouter('router-b')).toBe(true)
    // A repeat registration is not news, so its backlog is not re-flushed.
    expect(reg.register('router-a')).toBe(false)
  })

  it('answers the compatibility view with the most recent Router', () => {
    const reg = new RouterRegistry()
    reg.register('router-a')
    reg.register('router-b')
    expect(reg.primaryRouterId()).toBe('router-b')
    reg.touch('router-a')
    expect(reg.primaryRouterId()).toBe('router-a')
  })

  it('keeps a Router that goes away out of the live set', () => {
    const reg = new RouterRegistry()
    reg.register('router-a')
    reg.register('router-b')
    reg.unregister('router-a')
    expect(reg.isRouter('router-a')).toBe(false)
    expect(reg.isRouter('router-b')).toBe(true)
    expect(reg.hasActiveRouter()).toBe(true)
    reg.unregister('router-b')
    expect(reg.hasActiveRouter()).toBe(false)
  })

  it('does not point the compatibility view at a dead Router', () => {
    const reg = new RouterRegistry()
    reg.register('router-a')
    reg.unregister('router-a')
    expect(reg.primaryRouterId()).toBe('')
  })
})

describe('where a Task report goes', () => {
  it('uses the Task own Router', () => {
    const reg = new RouterRegistry()
    reg.register('router-a')
    reg.register('router-b')
    expect(reg.resolveTargetRouter({ routerSessionId: 'router-a' })).toBe('router-a')
  })

  it('falls back to the most recent Router for Tasks created before the field', () => {
    const reg = new RouterRegistry()
    reg.register('router-a')
    expect(reg.resolveTargetRouter({})).toBe('router-a')
    expect(reg.resolveTargetRouter(undefined)).toBe('router-a')
  })
})

describe('per-Router Fast Path targets', () => {
  it('keeps one Router target from arming another', () => {
    const reg = new RouterRegistry()
    reg.register('router-a')
    reg.register('router-b')
    reg.setSelectedTarget('task-1', 'router-a')
    reg.setSelectedTarget('task-2', 'router-b')
    expect(reg.getSelectedTarget('router-a')).toBe('task-1')
    expect(reg.getSelectedTarget('router-b')).toBe('task-2')
  })

  it('forgets a Task from every Router that had it armed', () => {
    const reg = new RouterRegistry()
    reg.register('router-a')
    reg.setSelectedTarget('task-1', 'router-a')
    reg.clearSelectedTaskIfMatches('task-1')
    expect(reg.getSelectedTarget('router-a')).toBeUndefined()
  })

  it('arms a target before any Router has registered', () => {
    const reg = new RouterRegistry()
    // The selection is Host state: the panel can set it while no Router exists.
    reg.setSelectedTarget('task-early')
    const later = new RouterRegistry()
    later.register('router-a')
    // A target armed with no Router lives in the unbound slot and is found.
    expect(reg.getSelectedTarget('router-a')).toBe('task-early')
  })

  it('exports the targets for the panel', () => {
    const reg = new RouterRegistry()
    reg.register('router-a')
    reg.setSelectedTarget('task-1', 'router-a')
    expect(reg.snapshotSelectedTargets()).toEqual({ 'router-a': 'task-1' })
  })
})

describe('losing one Router while another is live', () => {
  it('falls back to a remaining Router instead of answering nothing', () => {
    const reg = new RouterRegistry()
    reg.register('router-a')
    reg.register('router-b')
    expect(reg.primaryRouterId()).toBe('router-b')

    reg.unregister('router-b')
    // Router A is still live, so Tasks that predate the field still have a home.
    expect(reg.primaryRouterId()).toBe('router-a')
    expect(reg.hasActiveRouter()).toBe(true)

    reg.unregister('router-a')
    expect(reg.primaryRouterId()).toBe('')
  })
})

describe('two Routers, end to end', () => {
  // The scenario the registry exists for: two workspaces open at once. Before it,
  // the second Router registered, replied and routed nothing.
  it('keeps each Router tasks, reports and targets separate', () => {
    const reg = new RouterRegistry()
    reg.register('router-a')
    reg.register('router-b')

    // Each Router owns its own Tasks (the store records the owner).
    const taskA = { id: 'task-a1', routerSessionId: 'router-a' }
    const taskB = { id: 'task-b1', routerSessionId: 'router-b' }

    // A report goes to the Router that owns the Task — never to the newest one.
    expect(reg.resolveTargetRouter(taskA)).toBe('router-a')
    expect(reg.resolveTargetRouter(taskB)).toBe('router-b')

    // Arming a target is per Router.
    reg.setSelectedTarget('task-a1', 'router-a')
    expect(reg.getSelectedTarget('router-a')).toBe('task-a1')
    expect(reg.getSelectedTarget('router-b')).toBeUndefined()

    // Both are live, so both pass the Router authorisation check.
    expect(reg.isRouter('router-a')).toBe(true)
    expect(reg.isRouter('router-b')).toBe(true)
  })

  it('keeps the surviving Router usable after the other is disposed', () => {
    const reg = new RouterRegistry()
    reg.register('router-a')
    reg.register('router-b')
    reg.setSelectedTarget('task-b1', 'router-b')

    reg.unregister('router-b')

    expect(reg.isRouter('router-b')).toBe(false)
    expect(reg.isRouter('router-a')).toBe(true)
    // Router A's Tasks still resolve; Router B's queue waits for it to return.
    expect(reg.resolveTargetRouter({ routerSessionId: 'router-a' })).toBe('router-a')
    expect(reg.resolveTargetRouter({})).toBe('router-a')
    // A disposed Router keeps no armed target.
    expect(reg.getSelectedTarget('router-b')).toBeUndefined()
  })
})

describe('both Routers keep working', () => {
  // The integration the review asked for: after B registers, A must still be a
  // Router (it used to lose tool access the moment the comparison id changed).
  it('Router A keeps its access after Router B registers', () => {
    const reg = new RouterRegistry()
    reg.register('router-a')
    expect(reg.isRouter('router-a')).toBe(true)
    reg.register('router-b')
    // The regression: comparing against the single "primary" id denied A here.
    expect(reg.isRouter('router-a')).toBe(true)
    expect(reg.isRouter('router-b')).toBe(true)
    // And each keeps its own armed target and its own Tasks.
    reg.setSelectedTarget('task-a', 'router-a')
    reg.setSelectedTarget('task-b', 'router-b')
    expect(reg.getSelectedTarget('router-a')).toBe('task-a')
    expect(reg.getSelectedTarget('router-b')).toBe('task-b')
  })
})
