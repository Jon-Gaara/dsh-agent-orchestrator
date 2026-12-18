/**
 * Deterministic scheduled script triggers using DSH's managed `ctx.subprocess`
 * service.
 *
 * Security & lifecycle invariants:
 * - Uses `ctx.subprocess` exclusively (never `node:child_process`). If scripts
 *   are configured while `ctx.subprocess` is unavailable, logs a clear error
 *   and stays fail-closed disabled.
 * - `command` + `args` come strictly from static config (never shell-interpreted).
 * - Clamps timer delays to Node's 32-bit safe ceiling (`<= 2_147_483_647` ms).
 * - Tracks live `SubprocessHandle`s and terminates all children on `dispose()`.
 * - Silent short-circuit (0 LLM tokens) on `exitCode === 0` with empty stdout or
 *   unchanged non-lossy SHA-256 stdout digest.
 * - Non-zero exit codes / timeouts record logs and never wake the LLM.
 */
import { createHash } from 'node:crypto'
import type { ScriptTriggerConfig } from '../config.ts'
import { localMinuteKey, matchesCron, parseCron, type CronSchedule } from '../core/cron.ts'
import { debugLog } from '../core/debug.ts'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { formatTriggerMessage, type TriggerRouter } from './trigger-routing.ts'

const STDOUT_MAX_BYTES = 16 * 1024
const STDERR_MAX_BYTES = 4 * 1024
const DEFAULT_TIMEOUT_MS = 30_000
const CRON_TICK_MS = 30_000
const MAX_TIMER_MS = 2_147_483_647

const sha256Hex = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex')

export interface ScriptTriggerRunner {
  /** Execute one trigger on demand (mainly for deterministic testing). */
  runOnce: (triggerId: string, now?: number) => Promise<'skipped' | 'silent' | 'deduped' | 'delivered' | 'queued' | 'failed'>
  /** Stop all timers and terminate any still-running child processes. */
  dispose: () => void
  readonly active: boolean
}

export function resolveSubprocessService(ctx: unknown): SubprocessRuntime | undefined {
  const carrier = ctx as {
    subprocess?: SubprocessRuntime
    get?: (name: string) => unknown
  } | undefined
  if (typeof carrier?.get === 'function') {
    const viaGet = carrier.get('subprocess') as SubprocessRuntime | undefined
    if (viaGet !== undefined) return viaGet
  }
  try {
    return carrier?.subprocess
  } catch {
    return undefined
  }
}

export function startScriptTriggers(deps: {
  ctx: unknown
  scripts: readonly ScriptTriggerConfig[]
  router: TriggerRouter
  defaultCwd?: string
  onError?: (error: unknown) => void
  scheduleInterval?: (fn: () => void, ms: number) => () => void
}): ScriptTriggerRunner {
  const { ctx, scripts, router, onError } = deps
  if (scripts.length === 0) {
    return { runOnce: async () => 'skipped', dispose: () => {}, active: false }
  }

  const subprocess = resolveSubprocessService(ctx)
  if (subprocess === undefined || typeof subprocess.spawn !== 'function') {
    const msg = '[dsh-agent-orchestrator] triggers.scripts configured, but ctx.subprocess is unavailable; script triggers disabled (fail-closed).'
    debugLog('triggers: ctx.subprocess missing; fail-closed disabled', { count: scripts.length })
    console.warn(msg)
    return { runOnce: async () => 'skipped', dispose: () => {}, active: false }
  }

  const cronSchedules = new Map<string, CronSchedule>()
  const lastCronMinute = new Map<string, string>()
  const byId = new Map<string, ScriptTriggerConfig>()
  const inFlight = new Set<string>()
  const activeControllers = new Set<AbortController>()
  const activeHandles = new Set<SubprocessHandle>()
  const disposers: Array<() => void> = []
  let disposed = false

  const makeInterval = deps.scheduleInterval ?? ((fn: () => void, ms: number) => {
    const safeMs = Math.min(Math.max(1000, ms), MAX_TIMER_MS)
    const handle = setInterval(fn, safeMs)
    return () => clearInterval(handle)
  })

  for (const script of scripts) {
    if (!script.id || !script.command) continue
    byId.set(script.id, script)
    if (typeof script.cron === 'string' && script.cron.trim().length > 0) {
      try {
        cronSchedules.set(script.id, parseCron(script.cron))
      } catch (error) {
        debugLog('triggers: invalid cron expression', { triggerId: script.id, cron: script.cron, message: String(error) })
        onError?.(error)
      }
    }
  }

  const runScript = async (
    script: ScriptTriggerConfig,
    now = Date.now(),
  ): Promise<'skipped' | 'silent' | 'deduped' | 'delivered' | 'queued' | 'failed'> => {
    const scopedId = `script:${script.id}`
    if (disposed || inFlight.has(script.id)) return 'skipped'
    if (router.isInCooldown(scopedId, script.cooldownMs ?? 0, now)) return 'skipped'

    inFlight.add(script.id)
    const controller = new AbortController()
    activeControllers.add(controller)
    const rawTimeout = script.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const timeoutMs = Math.min(Math.max(500, rawTimeout), MAX_TIMER_MS)
    const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs)
    let handle: SubprocessHandle | undefined

    try {
      const executable = typeof subprocess.resolveExecutable === 'function'
        ? await subprocess.resolveExecutable(script.command, undefined, controller.signal)
        : script.command
      if (disposed || controller.signal.aborted) return 'skipped'
      const cwd = (typeof script.cwd === 'string' && script.cwd.trim().length > 0)
        ? script.cwd.trim()
        : (typeof script.workspace === 'string' && script.workspace.trim().length > 0
            ? script.workspace.trim()
            : (deps.defaultCwd ?? process.cwd()))

      handle = subprocess.spawn({
        argv: [executable, ...(script.args ?? [])],
        cwd,
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: STDOUT_MAX_BYTES },
          stderr: { maxBytes: STDERR_MAX_BYTES },
        },
        graceMs: 5_000,
        signal: controller.signal,
      })
      activeHandles.add(handle)

      const outcome = await handle.done
      const stdoutRead = handle.collected.stdout?.readFrom(0)
      const stdout = stdoutRead?.text ?? ''
      const stderr = handle.collected.stderr?.readFrom(0).text ?? ''

      if (disposed) return 'skipped'
      if (controller.signal.aborted || outcome.exitCode !== 0) {
        debugLog('triggers: script non-zero or aborted (silenced, LLM not woken)', {
          triggerId: script.id,
          exitCode: outcome.exitCode,
          signal: outcome.signal,
          stderr: stderr.slice(0, 400),
        })
        try {
          handle.terminate()
        } catch { /* ignore */ }
        await handle.waitForExit().catch(() => {})
        return 'failed'
      }

      if (stdout.trim().length === 0) {
        return 'silent'
      }

      // Skip dedup comparison when stdout spilled beyond the 16 KiB tail so
      // distinct changes past the head aren't erroneously collapsed.
      const digest = stdoutRead?.lossy ? undefined : sha256Hex(stdout)
      if (digest !== undefined && router.getFingerprint(scopedId) === digest) {
        return 'deduped'
      }

      if (disposed) return 'skipped'
      const message = formatTriggerMessage({
        triggerId: script.id,
        source: 'script',
        occurredAt: now,
        body: stdout.trim(),
        prompt: script.prompt,
      })

      const dispatched = await router.dispatch({
        triggerId: scopedId,
        source: 'script',
        target: script,
        message,
        cooldownMs: script.cooldownMs,
        now,
      })

      if (dispatched.status === 'delivered' || dispatched.status === 'queued') {
        if (digest !== undefined) await router.recordFingerprint(scopedId, digest, now)
        return dispatched.status
      }

      if (dispatched.status === 'ambiguous-router') {
        onError?.(new Error(`trigger "${script.id}": ambiguous-router (${dispatched.matches} active Routers match workspace "${script.workspace}")`))
      }
      return 'failed'
    } catch (error) {
      debugLog('triggers: script execution failed', { triggerId: script.id, message: String(error) })
      try {
        handle?.terminate()
      } catch { /* ignore */ }
      onError?.(error)
      return 'failed'
    } finally {
      clearTimeout(timeoutHandle)
      activeControllers.delete(controller)
      if (handle !== undefined) activeHandles.delete(handle)
      inFlight.delete(script.id)
    }
  }

  // Register interval schedules cleanly over validated `byId`.
  for (const script of byId.values()) {
    if (typeof script.intervalMs === 'number' && Number.isFinite(script.intervalMs) && script.intervalMs >= 1000) {
      const clampedMs = Math.min(script.intervalMs, MAX_TIMER_MS)
      disposers.push(makeInterval(() => {
        void runScript(script)
      }, clampedMs))
    }
  }

  // Single shared 30s local-time cron poller deduplicated per YYYY-MM-DD HH:MM.
  if (cronSchedules.size > 0) {
    const checkCrons = (): void => {
      const nowDate = new Date()
      const nowMs = nowDate.getTime()
      const minuteKey = localMinuteKey(nowDate)
      for (const [triggerId, schedule] of cronSchedules) {
        if (lastCronMinute.get(triggerId) === minuteKey) continue
        if (!matchesCron(schedule, nowDate)) continue
        const script = byId.get(triggerId)
        if (script === undefined || inFlight.has(triggerId)) continue
        if (router.isInCooldown(`script:${triggerId}`, script.cooldownMs ?? 0, nowMs)) continue
        lastCronMinute.set(triggerId, minuteKey)
        void runScript(script, nowMs)
      }
    }
    disposers.push(makeInterval(checkCrons, CRON_TICK_MS))
  }

  return {
    runOnce: async (triggerId: string, now = Date.now()) => {
      const script = byId.get(triggerId)
      if (script === undefined) return 'skipped'
      return runScript(script, now)
    },
    dispose: () => {
      disposed = true
      for (const stop of disposers.splice(0)) {
        try { stop() } catch { /* ignore */ }
      }
      for (const controller of [...activeControllers]) {
        try { controller.abort() } catch { /* ignore */ }
      }
      activeControllers.clear()
      for (const handle of [...activeHandles]) {
        try { handle.terminate() } catch { /* ignore */ }
      }
      activeHandles.clear()
    },
    active: true,
  }
}
