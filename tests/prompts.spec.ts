import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, mkdirSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as prompts from '../src/host/prompts.ts'
import { registerPrompts, registerRouterPrompt, registerWorkerPrompt, registerReviewerPrompt, buildAssignment, buildReviewAssignment } from '../src/host/prompts.ts'

describe('prompts', () => {
  const makeCtx = () => {
    const calls: any[] = []
    const ctx = {
      systemPrompt: { section: vi.fn((s: any) => { calls.push(s); return () => {} }) },
    } as any
    return { ctx, calls }
  }

  it('registers two non-empty sections named for router and worker', () => {
    const { ctx, calls } = makeCtx()
    const cfg = { roleMap: { general: { promptFragment: '通用', toolAllowList: [], modelTier: 'strong' } } } as any
    const dispose = registerPrompts(ctx, cfg)
    expect(ctx.systemPrompt.section).toHaveBeenCalledTimes(2)
    const names = calls.map((c) => c.name)
    expect(names).toContain('dsh-router')
    expect(names).toContain('dsh-worker')
    for (const c of calls) {
      expect(typeof c.text).toBe('string')
      expect(c.text.length).toBeGreaterThan(0)
    }
    expect(typeof dispose).toBe('function')
    // roleMap fragments must appear in the worker section.
    const worker = calls.find((c) => c.name === 'dsh-worker')!
    expect(worker.text).toContain('通用')
    dispose()
  })

  it('router section carries the hard constraints', () => {
    const { ctx, calls } = makeCtx()
    registerPrompts(ctx, { roleMap: {} } as any)
    const router = calls.find((c) => c.name === 'dsh-router')!
    expect(router.text).toContain('报告自己到达')
    expect(router.text).toContain('叫停优先')
    expect(router.text).toContain('不构成') // blocked 不构成 stop 理由
    expect(router.text).toMatch(/attach/)
    // Router 是路由者，不是执行者：全文不得把"做任务"写成 Router 的职责。
    expect(router.text).not.toMatch(/^执行具体任务/m)
  })

  it('worker section carries the hard constraints', () => {
    const { ctx, calls } = makeCtx()
    registerPrompts(ctx, { roleMap: {} } as any)
    const worker = calls.find((c) => c.name === 'dsh-worker')!
    expect(worker.text).toContain('结构化汇报')
    expect(worker.text).toContain('worker_report')
    expect(worker.text).toContain('worker_handback')
    expect(worker.text).toContain('attention')
    expect(worker.text).toContain('自行推导需求')
    expect(worker.text).toContain('不直接与用户对话')
    // 不得出现把"回复用户"当作 Worker 职责的指令（原文里只有否定句）。
    expect(worker.text).not.toContain('回复用户')
  })

  it('builds an assignment from the original request without a plan', () => {
    const text = buildAssignment(
      { id: 'task-a', type: 'general', source: { text: '加个暗色模式', ref: 'msg-1' }, createdAt: 1 } as any,
      { promptFragment: '你是执行者', toolAllowList: [], modelTier: 'strong' },
    )
    expect(text).toContain('加个暗色模式')
    expect(text).toContain('msg-1')
    expect(text).toContain('你是执行者')
    expect(text).toContain('task-a')
    expect(text).not.toMatch(/验收清单|实施计划|实现步骤|测试用例清单/)
  })

  it('buildAssignment tolerates a missing role', () => {
    const text = buildAssignment(
      { id: 't', type: 'general', source: { text: 'x', ref: 'r' }, createdAt: 0 } as any,
      undefined,
    )
    expect(text).toContain('x')
    expect(text).toContain('r')
  })

  it('resolves prompt files from a simulated BUILT layout (lib/ one level under pkg root)', () => {
    // <tmp>/<pkg>/lib/  ← simulated built module location ("here")
    // <tmp>/<pkg>/prompts/router.md
    const tmp = mkdtempSync(join(tmpdir(), 'dsh-rw-prompts-'))
    try {
      const pkg = join(tmp, 'pkg')
      mkdirSync(join(pkg, 'lib'), { recursive: true })
      mkdirSync(join(pkg, 'prompts'), { recursive: true })
      copyFileSync(resolve('prompts/router.md'), join(pkg, 'prompts', 'router.md'))
      copyFileSync(resolve('prompts/worker.md'), join(pkg, 'prompts', 'worker.md'))
      // The real walker, aimed at a built-shaped base: from <pkg>/lib the old
      // join(here,'..','..') would escape the package root and ENOENT.
      const text = prompts.loadPromptFile('router.md', join(pkg, 'lib'))
      expect(text).toContain('不扩写需求')
      // Deeper nesting must also resolve (survives bundler restructuring).
      const deep = join(pkg, 'lib', 'chunks')
      mkdirSync(deep, { recursive: true })
      expect(prompts.loadPromptFile('worker.md', deep)).toContain('worker_report')
      // Failure is diagnosable: names the file and every path tried.
      expect(() => prompts.loadPromptFile('definitely-missing.md', join(pkg, 'lib')))
        .toThrow(/prompts\/definitely-missing\.md[\s\S]*Paths tried/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
  // Regression: the real `SystemPrompt.section` reads instance state through
  // `this` (`this.layers`, `this.retirementOrder`). Detaching the method
  // (`const fn = scope.systemPrompt.section; fn(...)`) loses that binding and
  // throws "Cannot read properties of undefined (reading 'retirementOrder')",
  // so the section was never registered and the Router ran with no routing
  // instructions at all. A plain spy cannot catch this: it must model the
  // service's `this` dependency.
  it('calls section ON the service object, never through a detached reference', () => {
    const makeService = () => {
      const calls: any[] = []
      const service = {
        retirementOrder: { next: 0 },
        section(this: any, s: any) {
          if (this !== service || this?.retirementOrder === undefined) {
            throw new TypeError("Cannot read properties of undefined (reading 'retirementOrder')")
          }
          calls.push(s)
          return () => {}
        },
      }
      return { service, calls }
    }
    const cfg = { roleMap: { general: { promptFragment: '通用', toolAllowList: [], modelTier: 'strong' } } } as any

    const r = makeService()
    expect(() => registerRouterPrompt({ systemPrompt: r.service } as any)).not.toThrow()
    expect(r.calls.map((c) => c.name)).toEqual(['dsh-router'])

    const w = makeService()
    expect(() => registerWorkerPrompt({ systemPrompt: w.service } as any, cfg)).not.toThrow()
    expect(w.calls.map((c) => c.name)).toEqual(['dsh-worker'])

    const rev = makeService()
    expect(() => registerReviewerPrompt(
      { systemPrompt: rev.service } as any,
      { ...cfg, review: { promptFragment: '核对边界' } } as any,
      { taskId: 'task-1', taskDir: '/ws/tasks/task-1', workspaceRoot: '/ws' },
    )).not.toThrow()
    expect(rev.calls.map((c) => c.name)).toEqual(['dsh-reviewer'])
    expect(rev.calls[0].text).toContain('review_report')
    expect(rev.calls[0].text).toContain('/ws/tasks/task-1')
    expect(rev.calls[0].text).toContain('核对边界')

    const assignment = buildReviewAssignment(
      {
        id: 'task-1',
        type: 'code',
        source: { text: 'Fix bug', ref: 'm1' },
        latestReport: { kind: 'ready', summary: 'Fixed', headline: 'Bug fixed', producedAt: 1 },
        createdAt: 1,
      } as any,
      '/ws/tasks/task-1',
      '/ws',
      { promptFragment: 'Verify tests' },
    )
    expect(assignment).toContain('Fix bug')
    expect(assignment).toContain('Bug fixed')
    expect(assignment).toContain('/ws/tasks/task-1')
    expect(assignment).toContain('Verify tests')
  })
})
