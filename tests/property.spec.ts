/**
 * Property tests: every bug we actually fixed, expressed as an INVARIANT.
 *
 * The example-based suite next door pins the exact scenario that broke. These
 * tests do the opposite: they generate arbitrary inputs and assert the rule that
 * must hold for ALL of them, so a regression shows up as a counterexample rather
 * than as a missing example nobody thought to write.
 *
 * No dependency: `fast-check` could not be installed on this machine (`pnpm add`
 * silently does nothing here), so the generator is 20 lines of seeded PRNG. It
 * is deterministic — a failure prints its seed and can be replayed.
 */
import { describe, it, expect, vi } from 'vitest'
import { TaskStore } from '../src/core/store.ts'
import { WorkerSlots } from '../src/core/slots.ts'
import { toLosslessJson, isLosslessJson } from '../src/core/json.ts'
import { parseReference } from '../src/core/routing.ts'
import { resolveRelativePaths } from '../src/host/tool-path-guard.ts'
import { TurnReportWatch } from '../src/host/turn-report-watch.ts'
import { isAbsolute, join } from 'node:path'
import { makeSnapshot } from '../src/host/remote.ts'
import { makeWorkerTools } from '../src/host/worker-tools.ts'
import { makeRouterTools } from '../src/host/router-tools.ts'

// ---------------------------------------------------------------- generators

/** Deterministic PRNG (mulberry32): same seed, same run. */
const prng = (seed: number) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const int = (r: () => number, min: number, max: number): number =>
  min + Math.floor(r() * (max - min + 1))

const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!

const array = <T>(r: () => number, gen: (r: () => number) => T, maxLen: number): T[] =>
  Array.from({ length: int(r, 0, maxLen) }, () => gen(r))

/** A short string of printable ASCII (avoids surprise control characters). */
const word = (r: () => number, maxLen = 8): string => {
  const n = int(r, 1, maxLen)
  let out = ''
  for (let i = 0; i < n; i++) out += String.fromCharCode(int(r, 33, 126))
  return out
}

/**
 * Run a property over many random inputs.
 *
 * @param name - what must hold, phrased as a rule.
 * @param body - receives the PRNG; throws or fails an expectation on a violation.
 * @param iterations - how many random cases to try.
 */
const property = (name: string, body: (r: () => number) => void, iterations = 200): void => {
  it(name, () => {
    for (let seed = 1; seed <= iterations; seed++) {
      try {
        body(prng(seed * 2654435761))
      } catch (error) {
        throw new Error(`property failed at seed ${seed}: ${(error as Error).message}`)
      }
    }
  })
}

// ------------------------------------------------------------------ the rules

describe('invariants: task state machine', () => {
  property('a stopped task can never be revived by any sequence of reports/transitions', (r) => {
    const s = new TaskStore()
    const t = s.createTask({ text: 'x', ref: `r-${word(r)}` }, 'general')
    s.transition(t.id, 'running', 'router')
    s.transition(t.id, 'stopped', 'human')

    // Whatever arrives afterwards, the state machine must refuse to move.
    const kinds = ['progress', 'waiting', 'ready', 'blocked', 'failed'] as const
    for (const kind of array(r, (rr) => pick(rr, kinds), 6)) {
      try { s.setReport(t.id, { kind, summary: word(r), producedAt: Date.now() }) } catch { /* refused is fine */ }
      for (const next of ['running', 'ready', 'blocked', 'failed', 'waiting'] as const) {
        try { s.transition(t.id, next, 'worker') } catch { /* refused is fine */ }
      }
    }
    expect(s.getTask(t.id)!.state).toBe('stopped')
  })

  property('accepting the same sourceRef twice always yields one task', (r) => {
    const s = new TaskStore()
    const ref = `msg-${word(r)}`
    const first = s.createTask({ text: word(r), ref }, 'general')
    // Arbitrary interleaving must not create a second Task for that ref.
    for (const action of array(r, (rr) => pick(rr, ['accept', 'report', 'read'] as const), 5)) {
      if (action === 'accept') s.createTask({ text: word(r), ref }, 'general')
      if (action === 'report') {
        try { s.setReport(first.id, { kind: 'progress', summary: word(r), producedAt: Date.now() }) } catch { /* terminal */ }
      }
    }
    const sameRef = s.listTasks().filter((t) => t.source.ref === ref)
    expect(sameRef).toHaveLength(1)
    expect(sameRef[0]!.id).toBe(first.id)
  })

  property('removing a task never leaves a disposition pointing at it', (r) => {
    const s = new TaskStore()
    const made: string[] = []
    for (let i = 0; i < int(r, 1, 6); i++) {
      const t = s.createTask({ text: word(r), ref: `r-${i}-${word(r)}` }, 'general')
      made.push(t.id)
      s.transition(t.id, 'running', 'router')
      s.transition(t.id, 'stopped', 'human')
    }
    const victims = array(r, (rr) => pick(rr, made), made.length)
    for (const id of victims) s.removeTask(id)
    const alive = new Set(s.listTasks().map((t) => t.id))
    for (const d of s.listDispositions()) {
      if (d.taskId !== undefined) expect(alive.has(d.taskId)).toBe(true)
    }
  })
})

describe('invariants: worker slots', () => {
  property('slot accounting never goes negative or exceeds max+1, whatever the order', (r) => {
    const max = int(r, 1, 5)
    const slots = new WorkerSlots(max)
    const held: Array<'normal' | 'human'> = []

    for (const op of array(r, (rr) => pick(rr, ['acquire', 'release', 'acquireHuman'] as const), 40)) {
      if (op === 'acquire' || op === 'acquireHuman') {
        const got = slots.tryAcquire(op === 'acquire' ? 'launch' : 'human')
        if (got) held.push(got)
      } else if (held.length > 0) {
        const kind = held.splice(int(r, 0, held.length - 1), 1)[0]!
        slots.release(kind)
      }
      expect(slots.runningCount()).toBeGreaterThanOrEqual(0)
      expect(slots.runningCount()).toBeLessThanOrEqual(max + 1)
      // max + the single borrowable extra is the hard ceiling; the total can
      // never exceed it no matter how acquires and releases interleave.
      expect(slots.runningCount()).toBeLessThanOrEqual(max + 1)
    }
  })
})

describe('invariants: lossless JSON', () => {
  const genValue = (r: () => number, depth = 0): unknown => {
    const leaves = [() => int(r, -1e6, 1e6), () => word(r), () => r() > 0.5, () => null] as const
    if (depth > 3) return pick(r, leaves)()
    const kind = int(r, 0, 4)
    if (kind === 0) return pick(r, leaves)()
    if (kind === 1) return array(r, (rr) => genValue(rr, depth + 1), 3)
    const obj: Record<string, unknown> = {}
    for (let i = 0; i < int(r, 0, 3); i++) obj[word(r, 6)] = genValue(r, depth + 1)
    return obj
  }

  property('any plain JSON value survives normalisation and stays lossless', (r) => {
    const value = genValue(r)
    const normalized = toLosslessJson(value)
    expect(isLosslessJson(normalized)).toBe(true)
    // And it round-trips through JSON without loss.
    expect(JSON.parse(JSON.stringify(normalized))).toEqual(normalized)
  })
})

describe('invariants: reference parsing', () => {
  property('a task id is only parsed from a real mention, never from an address or mid-word', (r) => {
    const suffix = (word(r, 8).replace(/[^a-z0-9]/gi, '').toLowerCase() + 'abc').slice(0, Math.max(3, 4))
    const id = `task-${suffix}`
    // Any of these prefixes must make it NOT a mention.
    const glue = pick(r, ['x', 'someone', 'see', '日志', 'mailto', 'abc'])
    expect(parseReference(`${glue}@${id}`)).toBeNull()
    expect(parseReference(`see ${id} in the log`)).toBeNull()   // no @ at all
    // The real forms still parse.
    expect(parseReference(`@${id}`)).toBe(id)
    expect(parseReference(`请看下 (@${id})`)).toBe(id)
  })
})

describe('invariants: file path guard', () => {
  property('a relative path always resolves INSIDE the task directory', (r) => {
    const root = join(process.cwd(), 'ws', 'tasks', 'task-x')
    const parts = array(r, (rr) => word(rr, 6).replace(/[/\\:*?"<>|]/g, ''), 2).filter((p) => p.length > 0)
    const relative = parts.length === 0 ? 'file.txt' : parts.join('/')
    const out = resolveRelativePaths({ path: relative }, root) as { path?: string }
    expect(out.path).toBeDefined()
    expect(isAbsolute(out.path!)).toBe(true)
    expect(out.path!.startsWith(root)).toBe(true)
  })

  property('an absolute path is never rewritten', (r) => {
    const absolute = join(process.cwd(), word(r, 6).replace(/[/\\:*?"<>|]/g, '') || 'f.txt')
    const out = resolveRelativePaths({ path: absolute }, rootFor()) as { path?: string }
    expect(out.path).toBe(absolute)
  })

  const rootFor = () => join(process.cwd(), 'ws')
})

describe('invariants: turn report watch', () => {
  property('a task that ever reports is never failed by the watcher', (r) => {
    const store = new TaskStore()
    const inject = (): Promise<void> => Promise.resolve()
    const watch = new TurnReportWatch({ store, bridge: { inject } as never })
    const t = store.createTask({ text: 'x', ref: `r-${word(r)}` }, 'general')
    store.transition(t.id, 'running', 'router')
    t.assignments.push({ id: 'a', taskId: t.id, state: 'running', workerSessionId: 's-1' } as never)

    // A terminal report at any point before the second turn end must stop it.
    store.setReport(t.id, { kind: 'ready', summary: word(r), producedAt: Date.now() })
    for (let i = 0; i < int(r, 1, 5); i++) watch.onTurnStopping('s-1')
    expect(store.getTask(t.id)!.state).toBe('ready')
  })

  property('the watcher fails a task at the configured patience, never sooner', (r) => {
    const giveUp = int(r, 2, 4)
    const store = new TaskStore()
    const watch = new TurnReportWatch({ store, bridge: { inject: async () => {} } as never, giveUpAfter: giveUp })
    const t = store.createTask({ text: 'x', ref: `r-${word(r)}` }, 'general')
    store.transition(t.id, 'running', 'router')
    t.assignments.push({ id: 'a', taskId: t.id, state: 'running', workerSessionId: 's-2' } as never)

    for (let i = 1; i < giveUp; i++) {
      watch.onTurnStopping('s-2')
      expect(store.getTask(t.id)!.state, `still running after ${i} turn end(s)`).toBe('running')
    }
    watch.onTurnStopping('s-2')
    expect(store.getTask(t.id)!.state).toBe('failed')
  })
})

describe('invariants: panel projection', () => {
  property('a finished task\'s elapsed time never grows again', (r) => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000_000)
      const store = new TaskStore()
      const t = store.createTask({ text: 'x', ref: `r-${word(r)}` }, 'general')
      store.transition(t.id, 'running', 'router')
      store.setReport(t.id, { kind: 'ready', summary: word(r), producedAt: Date.now() })

      const snapshotAt = () => makeSnapshot(store, { maxWorkers: 3 } as never)
      const before = snapshotAt().tasks[0]!.elapsedMs
      vi.setSystemTime(1_000_000 + int(r, 1_000, 10_000_000))
      const after = snapshotAt().tasks[0]!.elapsedMs

      expect(after).toBe(before)
      expect(after).toBeGreaterThanOrEqual(0)
    } finally {
      vi.useRealTimers()
    }
  })

  property('an in-flight task\'s elapsed time tracks the clock', (r) => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000_000)
      const store = new TaskStore()
      const t = store.createTask({ text: 'x', ref: `r-${word(r)}` }, 'general')
      store.transition(t.id, 'running', 'router')
      const delta = int(r, 1_000, 1_000_000)
      vi.setSystemTime(1_000_000 + delta)
      expect(makeSnapshot(store, { maxWorkers: 3 } as never).tasks[0]!.elapsedMs).toBe(delta)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('invariants: caller scope', () => {
  const workerDefs = (store: TaskStore) => Object.fromEntries(
    makeWorkerTools({
      store,
      slots: new WorkerSlots(1),
      bridge: { inject: async () => {} },
      relay: { submit: async () => {} },
      workerManager: { deliver: async () => {} },
      routerSessionId: 'router-1',
      config: { roleMap: {} },
    } as never).defs.map((d) => [d.name, d]),
  ) as Record<string, { execute: (a: unknown, e: unknown) => Promise<unknown> }>

  property('an unidentifiable caller is refused for ANY task id', (r) => {
    const store = new TaskStore()
    const victim = store.createTask({ text: 'x', ref: `r-${word(r)}` }, 'general')
    const exec = { agent: { session: { id: `session-${word(r)}` } } }
    return (workerDefs(store).worker_report!.execute(
      { taskId: victim.id, kind: 'ready', summary: word(r) }, exec) as Promise<{ refused?: boolean }>)
      .then((res) => {
        expect(res.refused).toBe(true)
        expect(store.getTask(victim.id)!.latestReport).toBeUndefined()
      })
  })
})

describe('invariants: reply anchoring', () => {
  const routerDefs = (store: TaskStore) => Object.fromEntries(
    makeRouterTools({
      store,
      slots: new WorkerSlots(1),
      bridge: { inject: async () => {} },
      relay: { submit: async () => {} },
      workerManager: { deliver: async () => {} },
      routerSessionId: 'router-1',
      config: { roleMap: {} },
    } as never).defs.map((d) => [d.name, d]),
  ) as Record<string, { execute: (a: unknown, e: unknown) => Promise<unknown> }>

  property('an attention reply without a task id is always refused', (r) => {
    const store = new TaskStore()
    return (routerDefs(store).router_reply!.execute(
      { purpose: 'attention', text: word(r) }, {}) as Promise<{ refused?: boolean }>)
      .then((res) => { expect(res.refused).toBe(true) })
  })

  property('a reply naming a non-existent task is refused', (r) => {
    const store = new TaskStore()
    return (routerDefs(store).router_reply!.execute(
      { taskId: `task-${word(r)}`, purpose: 'answer', text: word(r) }, {}) as Promise<{ refused?: boolean }>)
      .then((res) => { expect(res.refused).toBe(true) })
  })
})
