/**
 * Anonymous local/external Webhook ingress (`POST /api/dsh-agent-orchestrator/trigger`).
 *
 * Uses `WebServer.register({ kind: 'exact', auth: 'anonymous', handler })` so
 * external callers (CI, monitoring, scripts) reach it without browser Peer cookies,
 * while strict plugin-managed machine auth enforces:
 * - Fail-closed when `secret` is unconfigured (`503`)
 * - Bounded body read with timeout & disconnect handling (`<= 64 KiB` default, `413` with `Connection: close`)
 * - `X-Timestamp` replay window (`±5 min` default, `401`)
 * - `X-Signature-256` HMAC-SHA256 over `${timestamp}\n${idempotencyKey}\n${rawBody}`
 *   (or explicit `allowBearer` opt-in) with `crypto.timingSafeEqual`
 * - Sliding rate limit AFTER authentication (`rateLimitPerMin`, `429`) so
 *   unauthenticated probes cannot exhaust authorized caller quota
 * - Atomic in-flight + persisted `X-Idempotency-Key` dedup (`trigger-idempotency-v1`)
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { WebhookConfig, WebhookTriggerConfig } from '../config.ts'
import { debugLog } from '../core/debug.ts'
import { formatTriggerMessage, type TriggerDispatchResult, type TriggerRouter } from './trigger-routing.ts'

export const WEBHOOK_ROUTE_PATH = '/api/dsh-agent-orchestrator/trigger'

const DEFAULT_MAX_BODY_BYTES = 65_536
const DEFAULT_TIMESTAMP_TOLERANCE_MS = 300_000
const DEFAULT_RATE_LIMIT_PER_MIN = 60
const BODY_READ_TIMEOUT_MS = 10_000

const sha256Buf = (value: string): Buffer =>
  createHash('sha256').update(value, 'utf8').digest()

const sendJson = (res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void => {
  if (res.writableEnded) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(payload)
}

const singleHeader = (req: IncomingMessage, name: string): string => {
  const val = req.headers[name.toLowerCase()]
  if (typeof val === 'string') return val.trim()
  if (Array.isArray(val) && val.length > 0 && typeof val[0] === 'string') return val[0].trim()
  return ''
}

const parseTimestampMs = (raw: string): number | undefined => {
  if (!/^\d+(\.\d+)?$/.test(raw)) return undefined
  const num = Number(raw)
  if (!Number.isFinite(num) || num <= 0) return undefined
  return num < 1e12 ? num * 1000 : num
}

const verifyHmacSignature = (
  secret: string,
  timestampRaw: string,
  idempotencyKey: string,
  rawBody: string,
  signatureHeader: string,
): boolean => {
  if (!signatureHeader) return false
  const hex = signatureHeader.toLowerCase().startsWith('sha256=')
    ? signatureHeader.slice(7).trim()
    : signatureHeader.trim()
  if (!/^[0-9a-f]{64}$/i.test(hex)) return false
  const actual = Buffer.from(hex, 'hex')
  const expected = createHmac('sha256', secret)
    .update(`${timestampRaw}\n${idempotencyKey}\n${rawBody}`, 'utf8')
    .digest()
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

const verifyBearer = (secret: string, authHeader: string): boolean => {
  if (!authHeader.toLowerCase().startsWith('bearer ')) return false
  const supplied = authHeader.slice(7).trim()
  if (supplied.length === 0) return false
  return timingSafeEqual(sha256Buf(supplied), sha256Buf(secret))
}

const readBoundedBody = (
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs = BODY_READ_TIMEOUT_MS,
): Promise<string | 'too-large' | 'aborted'> =>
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
    }, timeoutMs)

    const onData = (chunk: Buffer | string) => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      total += buf.length
      if (total > maxBytes) {
        done = true
        cleanup()
        // Pause instead of req.destroy() so the 413 response can still be flushed before closing.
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
    const onError = (error: unknown) => {
      if (done) return
      done = true
      cleanup()
      reject(error)
    }
    const onAbort = () => {
      if (done) return
      done = true
      cleanup()
      resolve('aborted')
    }
    const cleanup = () => {
      clearTimeout(timer)
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAbort)
      req.off('close', onAbort)
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAbort)
    req.on('close', onAbort)
  })

export interface WebhookDeps {
  config: WebhookConfig
  router: TriggerRouter
  now?: () => number
}

/** Build the raw Node HTTP handler (separately testable without a socket). */
export function createWebhookHandler(deps: WebhookDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const { config, router } = deps
  const getNow = deps.now ?? (() => Date.now())
  const whitelist = new Map<string, WebhookTriggerConfig>()
  for (const t of config.triggers ?? []) {
    if (t.id && t.enabled !== false) whitelist.set(t.id, t)
  }
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const toleranceMs = config.timestampToleranceMs ?? DEFAULT_TIMESTAMP_TOLERANCE_MS
  const rateLimit = config.rateLimitPerMin ?? DEFAULT_RATE_LIMIT_PER_MIN
  const preAuthRateLimit = Math.max(rateLimit * 5, 300)
  const preAuthTimestamps: number[] = []
  const requestTimestamps: number[] = []
  const inFlightKeys = new Set<string>()

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' }, { allow: 'POST' })
      return
    }

    const secret = typeof config.secret === 'string' ? config.secret.trim() : ''
    if (secret.length === 0) {
      sendJson(res, 503, { ok: false, error: 'webhook secret not configured' })
      return
    }

    const now = getNow()
    const rawTimestamp = singleHeader(req, 'x-timestamp')
    const tsMs = parseTimestampMs(rawTimestamp)
    if (tsMs === undefined || Math.abs(now - tsMs) > toleranceMs) {
      sendJson(res, 401, { ok: false, error: 'invalid or expired X-Timestamp' })
      return
    }

    const idempotencyKey = singleHeader(req, 'x-idempotency-key')
    if (idempotencyKey.length === 0 || idempotencyKey.length > 128) {
      sendJson(res, 400, { ok: false, error: 'X-Idempotency-Key (1..128 chars) is required' })
      return
    }

    // Coarse pre-auth ceiling prevents unauthenticated floods from repeatedly
    // buffering 64 KiB bodies without consuming authorized caller quota.
    while (preAuthTimestamps.length > 0 && now - preAuthTimestamps[0]! >= 60_000) {
      preAuthTimestamps.shift()
    }
    if (preAuthTimestamps.length >= preAuthRateLimit) {
      sendJson(res, 429, { ok: false, error: 'rate limit exceeded' })
      return
    }
    preAuthTimestamps.push(now)

    let rawBody: string
    try {
      const read = await readBoundedBody(req, maxBodyBytes)
      if (read === 'too-large') {
        sendJson(res, 413, { ok: false, error: `payload exceeds ${maxBodyBytes} bytes` }, { connection: 'close' })
        return
      }
      if (read === 'aborted') {
        sendJson(res, 408, { ok: false, error: 'request aborted or timed out' }, { connection: 'close' })
        return
      }
      rawBody = read
    } catch (error) {
      debugLog('webhook: body read failed', { message: String(error) })
      sendJson(res, 400, { ok: false, error: 'failed to read body' })
      return
    }

    const sig = singleHeader(req, 'x-signature-256')
    const auth = singleHeader(req, 'authorization')
    const hmacOk = verifyHmacSignature(secret, rawTimestamp, idempotencyKey, rawBody, sig)
    const bearerOk = !hmacOk && config.allowBearer === true && verifyBearer(secret, auth)
    if (!hmacOk && !bearerOk) {
      sendJson(res, 401, { ok: false, error: 'invalid webhook credentials' })
      return
    }

    // Rate limit only AFTER authentication succeeds so unauthenticated probes
    // cannot exhaust authorized callers' rate limit budget.
    while (requestTimestamps.length > 0 && now - requestTimestamps[0]! >= 60_000) {
      requestTimestamps.shift()
    }
    if (requestTimestamps.length >= rateLimit) {
      sendJson(res, 429, { ok: false, error: 'rate limit exceeded' })
      return
    }
    requestTimestamps.push(now)

    let body: Record<string, unknown>
    try {
      const parsed: unknown = rawBody.length > 0 ? JSON.parse(rawBody) : {}
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendJson(res, 400, { ok: false, error: 'JSON object body required' })
        return
      }
      body = parsed as Record<string, unknown>
    } catch {
      sendJson(res, 400, { ok: false, error: 'malformed JSON body' })
      return
    }

    const triggerId = typeof body.triggerId === 'string' ? body.triggerId.trim() : ''
    if (triggerId.length === 0) {
      sendJson(res, 400, { ok: false, error: 'triggerId is required' })
      return
    }
    const trigger = whitelist.get(triggerId)
    if (trigger === undefined) {
      sendJson(res, 403, { ok: false, error: 'unknown or disabled triggerId' })
      return
    }

    const scopedTriggerId = `webhook:${triggerId}`
    const inflightKey = `${scopedTriggerId}\0${idempotencyKey}`
    if (router.hasIdempotencyKey(scopedTriggerId, idempotencyKey, now)) {
      sendJson(res, 200, { ok: true, deduplicated: true, triggerId })
      return
    }
    if (inFlightKeys.has(inflightKey)) {
      sendJson(res, 409, { ok: false, error: 'request in flight', status: 'in-flight', triggerId })
      return
    }

    // Reserve synchronously BEFORE await so concurrent identical requests cannot double-fire.
    inFlightKeys.add(inflightKey)
    try {
      // Never pass webhook body into shell/argv — keep it strictly as text payload data.
      const eventText = typeof body.text === 'string' && body.text.trim().length > 0
        ? body.text
        : JSON.stringify(body)
      const message = formatTriggerMessage({
        triggerId,
        source: 'webhook',
        occurredAt: now,
        body: eventText,
        prompt: trigger.prompt,
      })

      let result: TriggerDispatchResult
      try {
        result = await router.dispatch({
          triggerId: scopedTriggerId,
          source: 'webhook',
          target: trigger,
          message,
          cooldownMs: trigger.cooldownMs,
          now,
        })
      } catch (error) {
        debugLog('webhook: dispatch threw', { triggerId, message: String(error) })
        sendJson(res, 500, { ok: false, error: 'internal server error', triggerId })
        return
      }

      if (result.status === 'cooldown') {
        sendJson(res, 429, { ok: false, error: 'cooldown active', triggerId })
        return
      }
      if (result.status === 'ambiguous-router') {
        sendJson(res, 409, { ok: false, error: 'ambiguous-router', triggerId, matches: result.matches })
        return
      }
      if (result.status === 'no-router') {
        sendJson(res, 503, { ok: false, error: 'no-router', triggerId })
        return
      }
      if (result.status === 'misconfigured' || result.status === 'failed') {
        debugLog('webhook: dispatch error', { triggerId, status: result.status, error: result.error })
        sendJson(res, 500, { ok: false, error: 'internal server error', triggerId })
        return
      }

      try {
        await router.recordIdempotencyKey(scopedTriggerId, idempotencyKey, now)
      } catch (error) {
        debugLog('webhook: idempotency persist threw', { triggerId, message: String(error) })
      }
      sendJson(res, 202, { ok: true, status: result.status, triggerId })
    } finally {
      inFlightKeys.delete(inflightKey)
    }
  }
}

interface WebServerLike {
  register?: (route: {
    kind: 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
    auth: 'anonymous'
  }) => () => void
}

/** Resolve optional `webServer` safely across both Cordis 4.2 contexts and test fakes. */
export function resolveWebServer(ctx: unknown): WebServerLike | undefined {
  const carrier = ctx as { get?: (name: string) => unknown; webServer?: WebServerLike } | undefined
  if (typeof carrier?.get === 'function') {
    const viaGet = carrier.get('webServer') as WebServerLike | undefined
    if (viaGet !== undefined) return viaGet
  }
  try {
    return carrier?.webServer
  } catch {
    return undefined
  }
}

/** Register `/api/dsh-agent-orchestrator/trigger` (`auth: 'anonymous'`) when webhook is enabled. */
export function registerWebhookRoute(ctx: Context, deps: WebhookDeps): () => void {
  if (deps.config.enabled !== true) return () => {}
  const secret = typeof deps.config.secret === 'string' ? deps.config.secret.trim() : ''
  if (secret.length === 0) {
    console.warn(
      '[dsh-agent-orchestrator] triggers.webhook.enabled is true without a secret; webhook endpoint stays fail-closed (503).',
    )
    debugLog('webhook: enabled without secret (fail-closed)')
  }

  const server = resolveWebServer(ctx)
  if (typeof server?.register !== 'function') {
    debugLog('webhook: webServer unavailable; route not registered')
    return () => {}
  }

  try {
    const dispose = server.register({
      kind: 'exact',
      path: WEBHOOK_ROUTE_PATH,
      handler: createWebhookHandler(deps),
      auth: 'anonymous',
    })
    debugLog('webhook: route registered (anonymous)', { path: WEBHOOK_ROUTE_PATH })
    return typeof dispose === 'function' ? dispose : () => {}
  } catch (error) {
    debugLog('webhook: registration threw', { message: String(error) })
    return () => {}
  }
}
