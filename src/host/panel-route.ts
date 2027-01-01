/**
 * The panel's HTTP bridge — how the browser half actually reaches this half.
 *
 * WHY NOT `ctx.remote`: a Client namespace appears on `ctx.remote` only when
 * `@deepseek-ai/dsh-api-remotes` mounts a contribution generated at DSH's own
 * build time (it "imports generated `/remote` artifacts as runtime values").
 * That list is a compile-time allowlist owned by the DSH repository, so a
 * third-party bundle's own service can never appear there — the Client sees
 * `ctx.remote.routerWorkerPanel === undefined` no matter how correctly the
 * Host service is registered. Observed live: the Host logged
 * `remote: routerWorkerPanel registered` while the Client's every call
 * resolved to null and the panel stayed empty.
 *
 * Third-party bundles therefore carry their own HTTP route and `fetch` it:
 * `dsh-context` fetches `api/dsh-context/...` and `dsh-guizang-design`
 * registers with `webServer.register`. This module is that route for us.
 *
 * The `Remote` service in `./remote.ts` is kept: it costs nothing, it makes the
 * projection importable for tests, and a future DSH that lets a bundle declare
 * its own Remote would use it directly.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { isWorkerSessionOpenable, makeSnapshot } from './remote.ts'
import type { RemoteDeps } from './remote.ts'
import type { PolicyAction, TuningAction } from '../types.ts'
import { debugLog } from '../core/debug.ts'
import { resolveWebServer } from './webhook-route.ts'

export const POLICY_ACTIONS = ['canary', 'activate', 'reject', 'rollback', 'retire'] as const satisfies readonly PolicyAction[]
export const TUNING_ACTIONS = ['apply', 'dismiss', 'revert'] as const satisfies readonly TuningAction[]
const POLICY_ACTION_SET: ReadonlySet<string> = new Set(POLICY_ACTIONS)
const TUNING_ACTION_SET: ReadonlySet<string> = new Set(TUNING_ACTIONS)

/** Exact pathname the Client fetches (no trailing slash). */
export const PANEL_ROUTE_PATH = '/api/dsh-agent-orchestrator/panel'

/** Actions that change Host state; they are accepted only over POST. */
const WRITE_ACTIONS = new Set([
  'selectTarget', 'stopTask', 'openWorker', 'markSessionBroken',
  'deleteTask', 'answerApproval', 'pruneUnopenable', 'startReview',
  'setQuietMode', 'flushDigest', 'triggerEvolution', 'applyPolicyAction',
  'applyTuningAction',
])

/** JSON response helper (Content-Type must be explicit for `res.json()`). */
const json = (status: number, body: unknown, extraHeaders?: Record<string, string>): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extraHeaders },
  })

const PANEL_BODY_MAX_BYTES = 256 * 1024
const PANEL_BODY_TIMEOUT_MS = 10_000

const readNodeBody = (req: IncomingMessage): Promise<string | 'too-large' | 'aborted'> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      cleanup()
      if (typeof req.pause === 'function') req.pause()
      resolve('aborted')
    }, PANEL_BODY_TIMEOUT_MS)
    const onData = (chunk: Buffer | string) => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      total += buf.length
      if (total > PANEL_BODY_MAX_BYTES) {
        done = true
        cleanup()
        if (typeof req.pause === 'function') req.pause()
        resolve('too-large')
        return
      }
      chunks.push(buf)
    }
    const onEnd = () => {
      if (done) return
      done = true
      cleanup()
      resolve(Buffer.concat(chunks, total).toString('utf8'))
    }
    const onAbort = () => {
      if (done) return
      done = true
      cleanup()
      resolve('aborted')
    }
    const onError = (err: unknown) => {
      if (done) return
      done = true
      cleanup()
      reject(err)
    }
    const cleanup = () => {
      clearTimeout(timer)
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('aborted', onAbort)
      req.off('close', onAbort)
      req.off('error', onError)
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('aborted', onAbort)
    req.on('close', onAbort)
    req.on('error', onError)
  })

/** Build the Fetch-style panel request handler (unit-testable directly). */
export function createPanelFetchHandler(deps: RemoteDeps): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    // `request.url` is absolute in the Fetch carrier; a relative base keeps a
    // deployment that passes a path-only URL from throwing.
    let url: URL
    try {
      url = new URL(request.url, 'http://dsh.invalid')
    } catch {
      return json(400, { error: 'malformed request url' })
    }
    const method = (request.method ?? 'GET').toUpperCase()
    let action = ''
    let params: Record<string, unknown> = {}
    if (method === 'POST') {
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return json(400, { error: 'invalid JSON body' })
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return json(400, { error: 'JSON body must be an object' })
      }
      const record = body as Record<string, unknown>
      action = typeof record.action === 'string' ? record.action : ''
      if (action.length === 0) return json(400, { error: 'action is required' })
      params = (record.args !== null && typeof record.args === 'object' && !Array.isArray(record.args)
        ? record.args
        : record) as Record<string, unknown>
    } else if (method === 'GET') {
      action = url.searchParams.get('action') ?? 'snapshot'
      params = Object.fromEntries(url.searchParams.entries())
    } else {
      return json(405, { error: 'method not allowed' })
    }
    // Defence in depth: a same-origin GET (link prefetch, extension) must not
    // stop, delete, approve or otherwise mutate a Task.
    if (method !== 'POST' && WRITE_ACTIONS.has(action)) {
      return json(405, { error: 'write actions require POST' })
    }
    const arg = (name: string): string => {
      const value = params[name]
      return typeof value === 'string' ? value : ''
    }
    try {
      switch (action) {
        case 'snapshot': {
          const storedSessions = await deps.listStoredSessions?.().catch(() => undefined)
          const snapshot = makeSnapshot(
            deps.store, deps.cfg, deps.liveCounts, storedSessions, deps.pendingApprovals,
            deps.sessionOpenable, deps.selectedTaskId?.(), deps.selectedTargets?.(),
            deps.pendingApprovalDetails, deps.quietState?.(), deps.observabilityState?.(),
          )
          debugLog('route: snapshot served', {
            tasks: snapshot.tasks.length,
            maxWorkers: snapshot.maxWorkers,
            running: snapshot.running,
            queued: snapshot.queued,
          })
          return json(200, snapshot)
        }
        case 'selectTarget': {
          // An absent or empty taskId CLEARS the target; a query string has no
          // other way to express "nothing".
          const raw = arg('taskId')
          const taskId = raw.length > 0 ? raw : undefined
          deps.onSelectTarget?.(taskId)
          return json(200, { selected: taskId ?? null })
        }
        case 'stopTask': {
          const taskId = arg('taskId')
          if (taskId.length === 0) return json(400, { error: 'taskId is required' })
          if (deps.store.getTask(taskId) === undefined) return json(404, { error: 'task not found' })
          if (deps.onStopTask === undefined) return json(501, { error: 'stop handler unavailable' })
          deps.onStopTask(taskId)
          return json(200, { stopped: taskId })
        }
        case 'openWorker': {
          const taskId = arg('taskId')
          if (taskId.length === 0) return json(400, { error: 'taskId is required' })
          if (deps.store.getTask(taskId) === undefined) return json(404, { error: 'task not found' })
          if (deps.onOpenWorker === undefined) return json(501, { error: 'open worker handler unavailable' })
          deps.onOpenWorker(taskId)
          return json(200, { opened: taskId })
        }
        case 'markSessionBroken': {
          const taskId = arg('taskId')
          if (deps.store.getTask(taskId) === undefined) return json(404, { error: 'no such task' })
          // Reversible on purpose: a mis-click must not permanently hide a
          // session that works.
          const broken = !(params.broken === '0' || params.broken === false)
          deps.store.markWorkerSessionBroken(taskId, broken)
          return json(200, { marked: broken ? taskId : null, taskId })
        }
        case 'viewSource': {
          const taskId = arg('taskId')
          const task = deps.store.getTask(taskId)
          if (task === undefined) return json(404, { error: 'no such task' })
          return json(200, { taskId, ref: task.source.ref, text: task.source.text })
        }
        case 'viewReport': {
          const taskId = arg('taskId')
          const summary = deps.store.getTask(taskId)?.latestReport?.summary
          if (summary === undefined) return json(404, { error: 'no report' })
          return json(200, { taskId, summary })
        }
        case 'viewApprovalPreview': {
          const taskId = arg('taskId')
          const approvalId = arg('approvalId')
          if (taskId.length === 0 || approvalId.length === 0) {
            return json(400, { error: 'taskId and approvalId are required' })
          }
          const detail = deps.viewApprovalPreview?.(taskId, approvalId) ?? null
          if (detail === null) return json(404, { error: 'no approval preview found' }, { 'cache-control': 'no-store' })
          return json(200, detail, { 'cache-control': 'no-store' })
        }
        case 'deleteTask': {
          const taskId = arg('taskId')
          if (taskId.length === 0) return json(400, { error: 'taskId is required' })
          try {
            deps.store.removeTask(taskId)
          } catch (error) {
            // Still in flight: the panel must say so instead of pretending.
            return json(409, { error: String(error) })
          }
          return json(200, { deleted: taskId })
        }
        case 'startReview': {
          const taskId = arg('taskId')
          if (taskId.length === 0) return json(400, { error: 'taskId is required' })
          if (deps.onStartReview === undefined) {
            return json(501, { error: 'review manager unavailable' })
          }
          const result = await deps.onStartReview(taskId)
          if (!result.started) {
            return json(result.status ?? 409, {
              started: false,
              reason: result.reason ?? 'cannot start review',
            })
          }
          return json(200, {
            started: true,
            taskId,
            ...(result.runId !== undefined ? { runId: result.runId } : {}),
            ...(result.state !== undefined ? { state: result.state } : {}),
          })
        }
        case 'answerApproval': {
          const taskId = arg('taskId')
          const decision = arg('decision')
          const rawApprovalId = arg('approvalId')
          const approvalId = rawApprovalId.length > 0 ? rawApprovalId : undefined
          if (taskId.length === 0 || (decision !== 'allow' && decision !== 'deny')) {
            return json(400, { error: 'taskId and decision=allow|deny are required' })
          }
          if (deps.answerApproval === undefined) {
            return json(501, { error: 'approval handler unavailable' })
          }
          const answered = deps.answerApproval(taskId, decision, approvalId) === true
          return answered
            ? json(200, { taskId, decision, ...(approvalId ? { approvalId } : {}) })
            // 409: the request is gone (decided in the conversation UI, or the
            // Worker moved on) or ambiguous without approvalId.
            : json(409, { error: 'no approval is open for that task' })
        }
        case 'pruneUnopenable': {
          // Bulk cleanup of the rows the GUI can never open (a session whose
          // cwd sits outside every workspace) — the leftover of the earlier
          // mis-placed task directories. In-flight rows are skipped, not
          // forced: `removeTask` refuses them and the loop keeps going.
          const storedSessions = await deps.listStoredSessions?.().catch(() => undefined)
          // FAIL CLOSED. An unavailable or empty index is not evidence that a
          // task is unopenable — treating it as one deleted every task once.
          if (storedSessions === undefined || storedSessions.size === 0) {
            debugLog('route: prune refused (no usable session index)', {
              known: storedSessions !== undefined,
              size: storedSessions?.size ?? -1,
            })
            return json(409, { error: 'session index unavailable; refusing to prune' })
          }
          let removed = 0
          const skipped: string[] = []
          for (const task of deps.store.listTasks()) {
            if (isWorkerSessionOpenable(task, storedSessions, deps.sessionOpenable)) continue
            try {
              deps.store.removeTask(task.id)
              removed++
            } catch {
              skipped.push(task.id)
            }
          }
          debugLog('route: pruned unopenable tasks', { removed, skipped: skipped.length })
          return json(200, { removed, skipped })
        }
        case 'setQuietMode': {
          if (deps.onSetQuietMode === undefined) {
            return json(501, { error: 'quiet mode unavailable' })
          }
          const raw = params.enabled
          if (typeof raw !== 'boolean' && raw !== '1' && raw !== '0' && raw !== 'true' && raw !== 'false') {
            return json(400, { error: 'enabled (boolean) is required' })
          }
          const enabled = raw === true || raw === '1' || raw === 'true'
          const res = await deps.onSetQuietMode(enabled)
          return json(200, res)
        }
        case 'flushDigest': {
          if (deps.onFlushDigest === undefined) {
            return json(501, { error: 'digest flush unavailable' })
          }
          const rawRouter = arg('routerSessionId')
          const res = await deps.onFlushDigest(rawRouter.length > 0 ? rawRouter : undefined)
          return json(200, res)
        }
        case 'evolutionSnapshot': {
          if (deps.evolutionSnapshot === undefined) {
            return json(501, { error: 'evolution unavailable' })
          }
          return json(200, deps.evolutionSnapshot())
        }
        case 'triggerEvolution': {
          if (deps.onTriggerEvolution === undefined) {
            return json(501, { error: 'evolution unavailable' })
          }
          const res = await deps.onTriggerEvolution()
          return json(200, res)
        }
        case 'applyPolicyAction': {
          const policyId = arg('policyId')
          const policyAction = arg('policyAction')
          if (policyId.length === 0 || !POLICY_ACTION_SET.has(policyAction)) {
            return json(400, { error: 'policyId and valid policyAction are required' })
          }
          if (deps.onPolicyAction === undefined) {
            return json(501, { error: 'evolution unavailable' })
          }
          const res = deps.onPolicyAction(policyId, policyAction as PolicyAction)
          return json(res.ok ? 200 : 404, res)
        }
        case 'applyTuningAction': {
          const proposalId = arg('proposalId')
          const tuningAction = arg('tuningAction')
          if (proposalId.length === 0 || !TUNING_ACTION_SET.has(tuningAction)) {
            return json(400, { error: 'proposalId and valid tuningAction are required' })
          }
          if (deps.onTuningAction === undefined) {
            return json(501, { error: 'evolution unavailable' })
          }
          const res = deps.onTuningAction(proposalId, tuningAction as TuningAction)
          return json(res.ok ? 200 : 404, res)
        }
        default:
          return json(400, { error: `unknown action ${action}` })
      }
    } catch (error) {
      debugLog('route: action threw', { action, message: String(error) })
      return json(500, { error: 'internal server error' })
    }
  }
}

/**
 * Register the panel's HTTP route using a `handler` route (NOT `resource`,
 * because `@deepseek-ai/dsh-host-webserver` rejects all `POST` requests with
 * `405` on `resource` routes).
 *
 * @param ctx - Host context (the route is an effect of the plugin's fiber).
 * @param deps - the same projection/action dependencies the Remote uses.
 * @returns the disposer that removes the route.
 */
export function registerPanelRoute(ctx: Context, deps: RemoteDeps): () => void {
  const server = resolveWebServer(ctx) as { register?: (route: unknown) => () => void } | undefined
  if (typeof server?.register !== 'function') {
    // Without a web carrier the panel cannot reach this process at all; the
    // Client renders its "cannot reach the Host" state, which is accurate.
    debugLog('route: no webServer service')
    return () => {}
  }

  const HOP_BY_HOP_HEADERS = new Set(['content-length', 'transfer-encoding', 'host', 'connection'])
  const fetchHandler = createPanelFetchHandler(deps)
  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const method = (req.method ?? 'GET').toUpperCase()
      if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
        if (!res.writableEnded) {
          res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', allow: 'GET, HEAD, POST' })
          res.end(JSON.stringify({ error: 'method not allowed' }))
        }
        return
      }
      let rawBody: string | undefined
      if (method === 'POST') {
        try {
          const read = await readNodeBody(req)
          if (read === 'too-large') {
            if (!res.writableEnded) {
              res.writeHead(413, { 'content-type': 'application/json; charset=utf-8', connection: 'close' })
              res.end(JSON.stringify({ error: 'payload too large' }))
            }
            return
          }
          if (read === 'aborted') {
            if (!res.writableEnded) {
              res.writeHead(408, { 'content-type': 'application/json; charset=utf-8', connection: 'close' })
              res.end(JSON.stringify({ error: 'request aborted or timed out' }))
            }
            return
          }
          rawBody = read
        } catch (error) {
          debugLog('route: body read threw', { message: String(error) })
          if (!res.writableEnded) {
            res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ error: 'failed to read body' }))
          }
          return
        }
      }

      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers ?? {})) {
        if (HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue
        if (typeof v === 'string') headers.append(k, v)
        else if (Array.isArray(v)) {
          for (const item of v) {
            if (typeof item === 'string') headers.append(k, item)
          }
        }
      }
      const target = new URL(req.url ?? PANEL_ROUTE_PATH, 'http://dsh.invalid').toString()
      const request = new Request(target, {
        method,
        headers,
        ...(rawBody !== undefined ? { body: rawBody } : {}),
      })
      const response = await fetchHandler(request)
      if (res.writableEnded) return
      const outHeaders: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        outHeaders[key] = value
      })
      res.writeHead(response.status, outHeaders)
      res.end(method === 'HEAD' ? undefined : await response.text())
    } catch (error) {
      debugLog('route: node handler threw', { message: String(error) })
      if (!res.writableEnded) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'internal server error' }))
      }
    }
  }

  try {
    const dispose = server.register({
      kind: 'exact',
      path: PANEL_ROUTE_PATH,
      handler,
      // REQUIRED, not anonymous: the WebServer source checks reject cross-site
      // pages, but an anonymous route stays callable by ANY process on this
      // machine — and these actions delete tasks and answer approvals.
      // `required` answers 401 without the owner credentials, which the GUI
      // already presents on every same-origin fetch.
      auth: 'required',
    })
    debugLog('route: panel route registered', { path: PANEL_ROUTE_PATH })
    return typeof dispose === 'function' ? dispose : () => {}
  } catch (error) {
    // A duplicate route means another copy claimed the path (two plugin
    // instances); the panel then keeps using whichever one registered first.
    debugLog('route: registration threw', { message: String(error) })
    return () => {}
  }
}
