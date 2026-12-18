/**
 * Pure redaction, single-line summary, and bounded parameter preview for
 * tool approval requests.
 *
 * Redaction runs ONCE at the string-leaf level via {@link redactValue}, never
 * on serialized JSON output, so JSON quotes and structure stay valid.
 * Large `write`/`edit` bodies are shrunk BEFORE redaction to avoid scanning
 * megabytes of file content.
 */

const SUMMARY_MAX = 160
const PREVIEW_MAX = 4000
const WRITE_FIELD_MAX = 1200
const GENERIC_STRING_SCAN_MAX = 16_000

const SENSITIVE_KEY_RE =
  /token|secret|password|passwd|apikey|api[-_]?key|authorization|cookie|credential|private[-_]?key/i

const BEARER_RE = /\bBearer\s+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"']+)/gi
const AUTH_HEADER_RE = /\b(Authorization|X-Api-Key|X-Auth-Token)\s*:\s*(?:(Basic|Token|Bearer|Digest|AWS4-HMAC-SHA256|Negotiate|NTLM)\s+)?(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?:[A-Za-z0-9_.-]+=(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"',]+)(?:[,;]\s*)?)+|[^\s"']+)/gi
const JSON_AUTH_FIELD_RE = /"(Authorization|X-Api-Key|X-Auth-Token)"\s*:\s*"(?:[^"\\]|\\.)*"/gi
const CLI_FLAG_RE =
  /(--(?:token|password|passwd|secret|api[-_]?key))(?:=|\s+)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"']+)/gi
const URL_QUERY_RE = /([?&](?:token|key|secret|sig|access_token|api_key|apikey)=)[^&\s"'`]+/gi
const SK_PREFIX_RE = /\bsk-[A-Za-z0-9_-]{16,}/g

const FILE_TOOLS = new Set(['read', 'write', 'edit', 'read_image', 'glob', 'grep'])
const SHELL_TOOLS = new Set(['bash', 'pwsh', 'sh', 'powershell'])
const INTERESTING_KEYS = [
  'target', 'to', 'channel', 'chatId', 'issueId', 'title', 'url', 'command', 'path', 'file_path', 'filePath',
] as const

/** Redact known credential patterns inside a single leaf string. */
export function redactString(input: string): string {
  return input
    .replace(JSON_AUTH_FIELD_RE, '"$1":"***"')
    .replace(AUTH_HEADER_RE, (_m, header: string, scheme?: string) =>
      scheme ? `${header}: ${scheme} ***` : `${header}: ***`)
    .replace(BEARER_RE, 'Bearer ***')
    .replace(CLI_FLAG_RE, '$1=***')
    .replace(URL_QUERY_RE, '$1***')
    .replace(SK_PREFIX_RE, 'sk-***')
}

/**
 * Recursively redact sensitive object keys and credential-shaped leaf strings.
 * Handles circular references safely.
 */
export function redactValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    const bounded = value.length > GENERIC_STRING_SCAN_MAX
      ? `${value.slice(0, GENERIC_STRING_SCAN_MAX)}… (truncated, ${value.length} chars total)`
      : value
    return redactString(bounded)
  }
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, seen))
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEY_RE.test(k) ? '***' : redactValue(v, seen)
  }
  return out
}

const truncateChars = (text: string, max: number): string => {
  if (text.length <= max) return text
  if (max <= 1) return text.slice(0, max)
  return `${text.slice(0, max - 1)}…`
}

const firstLine = (text: string): string => {
  const normalized = text.replace(/\r\n/g, '\n').trim()
  const idx = normalized.indexOf('\n')
  return idx === -1 ? normalized : normalized.slice(0, idx).trim()
}

const compactValue = (val: unknown): string => {
  if (typeof val === 'string') return firstLine(val)
  if (typeof val === 'number' || typeof val === 'boolean') return String(val)
  try {
    return JSON.stringify(val) ?? ''
  } catch {
    return String(val)
  }
}

/**
 * Build a single-line summary (<= 160 chars) from already-redacted arguments.
 */
export function summarizeToolArgs(toolName: string, redactedArgs: unknown): string {
  const lower = toolName.toLowerCase()
  const rec = redactedArgs !== null && typeof redactedArgs === 'object' && !Array.isArray(redactedArgs)
    ? (redactedArgs as Record<string, unknown>)
    : undefined

  let rawSummary = ''
  if (rec !== undefined) {
    if (SHELL_TOOLS.has(lower)) {
      const cmd = typeof rec.command === 'string'
        ? rec.command
        : (typeof rec.cmd === 'string' ? rec.cmd : '')
      if (cmd.trim().length > 0) rawSummary = firstLine(cmd)
    }
    if (rawSummary.length === 0 && FILE_TOOLS.has(lower)) {
      const p = rec.path ?? rec.file_path ?? rec.filePath
      if (typeof p === 'string' && p.trim().length > 0) rawSummary = firstLine(p)
    }
    if (rawSummary.length === 0) {
      const pairs: string[] = []
      for (const key of INTERESTING_KEYS) {
        const val = rec[key]
        if (val === undefined || val === null) continue
        const text = compactValue(val)
        if (text.length > 0) pairs.push(`${key}=${text}`)
      }
      if (pairs.length > 0) rawSummary = pairs.join(' ')
    }
  }

  if (rawSummary.length === 0) {
    if (typeof redactedArgs === 'string') {
      rawSummary = firstLine(redactedArgs)
    } else if (redactedArgs !== undefined) {
      try {
        rawSummary = JSON.stringify(redactedArgs) ?? ''
      } catch {
        rawSummary = String(redactedArgs)
      }
    }
  }

  return truncateChars(rawSummary.replace(/\s+/g, ' ').trim(), SUMMARY_MAX)
}

const shrinkWriteBodies = (toolName: string, value: unknown): unknown => {
  const lower = toolName.toLowerCase()
  if (lower !== 'write' && lower !== 'edit') return value
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const out: Record<string, unknown> = { ...(value as Record<string, unknown>) }
  for (const field of ['content', 'new_string', 'old_string', 'newText', 'oldText']) {
    const v = out[field]
    if (typeof v === 'string' && v.length > WRITE_FIELD_MAX) {
      out[field] = `${v.slice(0, WRITE_FIELD_MAX)}… (truncated, ${v.length} chars total)`
    }
  }
  return out
}

const formatPreparedPreview = (prepared: unknown): string => {
  if (prepared === undefined) return ''
  let formatted: string
  if (typeof prepared === 'string') {
    formatted = prepared
  } else {
    try {
      formatted = JSON.stringify(prepared, null, 2) ?? ''
    } catch {
      formatted = String(prepared)
    }
  }
  if (formatted.length <= PREVIEW_MAX) return formatted
  const suffix = '\n... (truncated)'
  return `${formatted.slice(0, PREVIEW_MAX - suffix.length)}${suffix}`
}

/**
 * Build a bounded (<= 4,000 chars) formatted parameter preview from already-redacted arguments.
 * Does NOT re-run regexes over serialized JSON so JSON structure remains intact.
 */
export function formatToolPreview(toolName: string, redactedArgs: unknown): string {
  if (redactedArgs === undefined) return ''
  return formatPreparedPreview(shrinkWriteBodies(toolName, redactedArgs))
}

/**
 * Produce both the redacted single-line summary and bounded full preview
 * from raw tool arguments. Shrinks large write/edit bodies BEFORE redacting,
 * only once (preserving exact total char counts).
 */
export function buildApprovalPreview(
  toolName: string,
  args: unknown,
): { summary: string; preview: string } {
  const shrunk = shrinkWriteBodies(toolName, args)
  const redacted = redactValue(shrunk)
  return {
    summary: summarizeToolArgs(toolName, redacted),
    preview: formatPreparedPreview(redacted),
  }
}
