import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, mkdirSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as prompts from '../src/host/prompts.ts'
import { registerPrompts, registerRouterPrompt, registerWorkerPrompt, buildAssignment } from '../src/host/prompts.ts'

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
})

  it('registers ONLY the router section for a router preset and ONLY worker for worker (no cross-bleed)', () => {
    const makeScope = () => {
      const calls: any[] = []
      return {
        scope: { systemPrompt: { section: (s: any) => { calls.push(s); return () => {} } } } as any,
        calls,
      }
    }
    const cfg = { roleMap: { general: { promptFragment: '通用', toolAllowList: [], modelTier: 'strong' } } } as any
    // Router scope: exactly one section named dsh-router, no worker keywords.
    const r = makeScope()
    const rDispose = registerRouterPrompt(r.scope)
    expect(r.calls.map((c) => c.name)).toEqual(['dsh-router'])
    expect(r.calls[0].text).toContain('只评估与路由')
    expect(r.calls[0].text).not.toContain('worker_report')
    expect(typeof rDispose).toBe('function')
    // Worker scope: exactly one section named dsh-worker, carries role fragment, no router keywords.
    const w = makeScope()
    const wDispose = registerWorkerPrompt(w.scope, cfg)
    expect(w.calls.map((c) => c.name)).toEqual(['dsh-worker'])
    expect(w.calls[0].text).toContain('worker_report')
    expect(w.calls[0].text).toContain('通用')
    expect(w.calls[0].text).not.toContain('只评估与路由')
    expect(typeof wDispose).toBe('function')
  })