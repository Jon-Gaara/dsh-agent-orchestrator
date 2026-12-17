import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JournalSink, sanitizeJournalText } from '../src/host/journal.ts'
import { TaskStore } from '../src/core/store.ts'
import { TaskCoordinator } from '../src/host/task-coordinator.ts'
import { RouterRegistry } from '../src/host/router-registry.ts'
import { installApprovalBridge } from '../src/host/approval-bridge.ts'
import { makeTestCtx } from './fake-ctx.ts'

const dirsToClean: string[] = []
const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-journal-'))
  dirsToClean.push(dir)
  return dir
}

afterEach(() => {
  while (dirsToClean.length > 0) {
    const dir = dirsToClean.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('sanitizeJournalText', () => {
  it('collapses newlines and escapes HTML, backticks, and Markdown link brackets', () => {
    const out = sanitizeJournalText('line1\nline2 <!-- secret -->\r\n<img src=x onerror=1> [click](https://evil) `code` & more')
    expect(out).not.toContain('\n')
    expect(out).not.toContain('<!--')
    expect(out).not.toContain('-->')
    expect(out).not.toContain('<img')
    expect(out).not.toContain('`')
    expect(out).toBe('line1 line2 &lt;!-- secret --&gt; &lt;img src=x onerror=1&gt; \\[click\\](https://evil) &#96;code&#96; &amp; more')
  })

  it('escapes backticks inside approval code spans without leaking HTML entities', () => {
    const out = sanitizeJournalText('echo `whoami` && ls', 100, { codeSpan: true })
    expect(out).not.toContain('`')
    expect(out).toBe('echo \'whoami\' && ls')
  })
})

describe('JournalSink', () => {
  it('is a complete no-op when disabled or dir is missing', async () => {
    const dir = makeTempDir()
    const sink = new JournalSink({ config: { enabled: false, dir } })
    const store = new TaskStore()
    const task = store.createTask({ text: 'Build feature', ref: 'r1' }, 'general')
    sink.recordTerminal({
      task,
      kind: 'ready',
      report: { kind: 'ready', summary: 'done', headline: 'Feature ready', producedAt: 1_700_000_000_000 },
    })
    await sink.flush()

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const emptyDirSink = new JournalSink({ config: { enabled: true, dir: '   ' } })
    emptyDirSink.recordTerminal({
      task,
      kind: 'ready',
      report: { kind: 'ready', summary: 'done', producedAt: 1_700_000_000_000 },
    })
    await emptyDirSink.flush()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('writes single-line terminal, decision, and approval bullets, ignores progress, and deduplicates', async () => {
    const dir = makeTempDir()
    const at = new Date(2026, 11, 17, 15, 40, 0).getTime()
    const journal = new JournalSink({
      config: {
        enabled: true,
        dir,
        filePattern: 'dsh-orchestrator-YYYY-MM-DD.md',
        recordEvents: ['terminal', 'decision', 'approval'],
      },
    })
    const store = new TaskStore()
    const task = store.createTask({ text: '实现登录接口', ref: 'msg-1' }, 'general')

    // progress must NEVER be recorded.
    journal.recordTerminal({
      task,
      kind: 'ready',
      report: { kind: 'progress', summary: 'halfway', producedAt: at },
      at,
    })

    const readyReport = {
      kind: 'ready' as const,
      summary: 'all tests pass',
      headline: '登录接口已完成\n<!-- injected -->',
      producedAt: at,
    }
    journal.recordTerminal({ task, kind: 'ready', report: readyReport, at })
    // Retry with same producedAt must be deduped.
    journal.recordTerminal({ task, kind: 'ready', report: readyReport, at })

    journal.recordDecision({
      taskId: task.id,
      inputId: 'input-1',
      content: '采用方案 B\n先补单测',
      at: at + 2 * 60_000,
    })
    // Same inputId deduped.
    journal.recordDecision({
      taskId: task.id,
      inputId: 'input-1',
      content: '采用方案 B',
      at: at + 2 * 60_000,
    })

    journal.recordApproval({
      approvalId: 'apr-1',
      taskId: task.id,
      toolName: 'bash',
      outcome: 'allowed-once',
      summary: 'pnpm test',
      at: at + 5 * 60_000,
    })
    journal.recordApproval({
      approvalId: 'apr-1',
      taskId: task.id,
      toolName: 'bash',
      outcome: 'allowed-once',
      summary: 'pnpm test',
      at: at + 5 * 60_000,
    })

    await journal.flush()
    const content = readFileSync(join(dir, 'dsh-orchestrator-2026-12-17.md'), 'utf-8')
    const lines = content.trim().split('\n')
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('- **15:40** `[ready]` 实现登录接口')
    expect(lines[0]).toContain(`\`${task.id}\``)
    expect(lines[0]).toContain('登录接口已完成 &lt;!-- injected --&gt;')
    expect(lines[0]).toContain(`tasks/${task.id}/`)
    expect(lines[1]).toBe(`- **15:42** \`[decision]\` \`${task.id}\` 回复追问：采用方案 B 先补单测`)
    expect(lines[2]).toBe(`- **15:45** \`[approval]\` \`${task.id}\` \`allowed-once\` \`bash\`（\`pnpm test\`）`)
  })

  it('hooks TaskCoordinator (terminal, stop, waiting decision) and ApprovalBridge (native & panel settlements)', async () => {
    const dir = makeTempDir()
    const journal = new JournalSink({
      config: {
        enabled: true,
        dir,
        recordEvents: ['terminal', 'decision', 'approval'],
      },
    })
    const store = new TaskStore()
    const registry = new RouterRegistry()
    registry.register('router-1')
    const t = store.createTask({ text: '排查编译错误', ref: 'm1' }, 'general', undefined, 'router-1')
    t.assignments[0]!.workerSessionId = 'worker-1'
    t.assignments[0]!.state = 'running'
    store.transition(t.id, 'running', 'router')

    const coordinator = new TaskCoordinator({
      store,
      routerRegistry: registry,
      workerManager: {
        launch: async () => {},
        deliverRevived: async () => 'delivered',
        stop: (id, by) => { store.transition(id, 'stopped', by) },
        complete: () => {},
      },
      relay: {
        notify: async () => {},
        clearTerminalDedup: () => {},
        cancelPending: () => {},
      },
      journal,
    })

    // 1. progress -> NOT logged
    await coordinator.report(t.id, { kind: 'progress', summary: 'working', producedAt: Date.now() })
    // 2. waiting -> NOT logged as terminal
    await coordinator.report(t.id, {
      kind: 'waiting',
      summary: 'need choice',
      attention: { question: '选哪个方案？' },
      producedAt: Date.now(),
    })
    // 3. attach while waiting -> logs decision!
    await coordinator.attach({
      taskId: t.id,
      content: '使用方案 A',
      sourceRef: 'm2',
      via: 'fast-path',
      routerSessionId: 'router-1',
    })
    // 4. ready -> logs terminal!
    await coordinator.report(t.id, {
      kind: 'ready',
      summary: 'fixed',
      headline: '已修复编译错误',
      producedAt: Date.now() + 1000,
    })
    // 5. attach on ready (NOT waiting) -> should NOT log decision!
    await coordinator.attach({
      taskId: t.id,
      content: '顺便再跑一下 lint',
      sourceRef: 'm3',
      via: 'slow-path',
      routerSessionId: 'router-1',
    })
    // 6. stop -> logs stopped terminal!
    coordinator.stop(t.id, 'human')

    // 7. ApprovalBridge native settlement -> logs approval even when answered natively
    const fake = makeTestCtx()
    const bridge = installApprovalBridge(fake.ctx, store, {
      onSettled: (ev) => journal.recordApproval(ev),
    })
    const t2 = store.createTask({ text: 'approval task', ref: 'm4' }, 'general', undefined, 'router-1')
    t2.assignments[0]!.workerSessionId = 'worker-2'
    const preExec = fake.listeners.get('tools/pre-execute')![0]!
    const aprReq = fake.listeners.get('approval/request')![0]!
    await preExec({ callId: 'c-native', name: 'bash', arguments: { command: 'rm -rf tmp' }, agent: { session: { id: 'worker-2' } } }, () => Promise.resolve({ kind: 'ask' }))
    const outcome = await aprReq(
      { agent: { session: { id: 'worker-2' } }, toolName: 'bash', callId: 'c-native' },
      () => Promise.resolve('rejected'),
    )
    expect(outcome).toBe('rejected')
    expect(bridge.pendingApprovalsFor().size).toBe(0)

    await journal.flush()
    const today = new Date()
    const fileName = `dsh-orchestrator-${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}.md`
    const content = readFileSync(join(dir, fileName), 'utf-8')
    const lines = content.trim().split('\n')
    expect(lines).toHaveLength(4)
    expect(lines[0]).toContain('`[decision]`')
    expect(lines[0]).toContain('使用方案 A')
    expect(lines[1]).toContain('`[ready]`')
    expect(lines[1]).toContain('已修复编译错误')
    expect(lines[2]).toContain('`[stopped]`')
    expect(lines[3]).toContain('`[approval]`')
    expect(lines[3]).toContain('`rejected`')
    expect(lines[3]).toContain('rm -rf tmp')
  })

  it('never throws or blocks when writing to an invalid target', async () => {
    const dir = makeTempDir()
    // Create a regular file where a directory is expected so mkdir fails.
    const blocker = join(dir, 'not-a-dir')
    writeFileSync(blocker, 'x', 'utf-8')
    const onError = vi.fn()
    const journal = new JournalSink({
      config: { enabled: true, dir: join(blocker, 'sub'), recordEvents: ['terminal'] },
      onError,
    })
    const store = new TaskStore()
    const task = store.createTask({ text: 'x', ref: 'r1' }, 'general')
    expect(() => journal.recordTerminal({
      task,
      kind: 'ready',
      report: { kind: 'ready', summary: 'ok', producedAt: Date.now() },
    })).not.toThrow()
    await journal.flush()
    expect(onError).toHaveBeenCalled()
  })
})
