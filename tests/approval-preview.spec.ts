import { describe, it, expect } from 'vitest'
import { buildApprovalPreview, redactString, redactValue } from '../src/core/approval-preview.ts'

describe('approval-preview redaction', () => {
  it('recursively redacts sensitive object keys', () => {
    const redacted = redactValue({
      token: 'abc',
      nested: {
        apiKey: 'secret-1',
        api_key: 'secret-2',
        authorization: 'Bearer xyz',
        password: 'pw',
        passwd: 'pw2',
        cookie: 'sid=123',
        credential: 'cred',
        private_key: '-----BEGIN...',
        safe: 'hello',
      },
      list: [{ secret: 'top' }],
    }) as Record<string, any>

    expect(redacted.token).toBe('***')
    expect(redacted.nested.apiKey).toBe('***')
    expect(redacted.nested.api_key).toBe('***')
    expect(redacted.nested.authorization).toBe('***')
    expect(redacted.nested.password).toBe('***')
    expect(redacted.nested.passwd).toBe('***')
    expect(redacted.nested.cookie).toBe('***')
    expect(redacted.nested.credential).toBe('***')
    expect(redacted.nested.private_key).toBe('***')
    expect(redacted.nested.safe).toBe('hello')
    expect(redacted.list[0].secret).toBe('***')
  })

  it('redacts Bearer, CLI flags, URL query params, and sk- tokens in strings', () => {
    const raw =
      'curl -H "Authorization: Bearer supersecret123" --token=tok123 --password mypass ' +
      '--api-key=ak999 "https://example.com/hook?foo=1&token=urltok&access_token=acctok&sig=xyz" ' +
      'sk-proj_1234567890abcdef'
    const out = redactString(raw)
    expect(out).not.toContain('supersecret123')
    expect(out).not.toContain('tok123')
    expect(out).not.toContain('mypass')
    expect(out).not.toContain('ak999')
    expect(out).not.toContain('urltok')
    expect(out).not.toContain('acctok')
    expect(out).not.toContain('sk-proj_1234567890abcdef')
    expect(out).toContain('Bearer ***')
    expect(out).toContain('--token=***')
    expect(out).toContain('--password=***')
    expect(out).toContain('--api-key=***')
    expect(out).toContain('?foo=1&token=***&access_token=***&sig=***')
    expect(out).toContain('sk-***')
  })

  it('builds a concise <= 160 char summary for bash, file, and MCP calls', () => {
    const bash = buildApprovalPreview('bash', {
      command: 'curl -H "Authorization: Bearer secret-bearer" https://api.test/x?token=abc\necho second',
    })
    expect(bash.summary.length).toBeLessThanOrEqual(160)
    expect(bash.summary).not.toContain('secret-bearer')
    expect(bash.summary).not.toContain('abc')
    expect(bash.summary).toContain('Bearer ***')
    expect(bash.summary).toContain('token=***')

    const write = buildApprovalPreview('write', {
      file_path: 'src/app.ts',
      content: 'const apiKey = "sk-1234567890abcdef1234"',
    })
    expect(write.summary).toBe('src/app.ts')
    expect(write.preview).not.toContain('sk-1234567890abcdef1234')
    expect(write.preview).toContain('sk-***')

    const mcp = buildApprovalPreview('dingtalk_send', {
      channel: 'ops-room',
      target: 'user-1',
      access_token: 'secret-token',
    })
    expect(mcp.summary).toContain('target=user-1')
    expect(mcp.summary).toContain('channel=ops-room')
    expect(mcp.preview).toContain('"access_token": "***"')
  })

  it('truncates large write bodies and enforces <= 4000 char preview', () => {
    const huge = 'x'.repeat(8000)
    const out = buildApprovalPreview('write', { file_path: 'a.txt', content: huge })
    expect(out.preview.length).toBeLessThanOrEqual(4000)
    expect(out.preview).toContain('truncated')
    expect(out.preview).toContain('a.txt')
  })

  it('keeps JSON.parse(preview) valid when credentials appear at the end of strings and redacts quoted secrets with spaces', () => {
    const trailingToken = buildApprovalPreview('bash', { command: 'curl --token=abc' })
    expect(trailingToken.summary).toBe('curl --token=***')
    expect(() => JSON.parse(trailingToken.preview)).not.toThrow()
    expect(JSON.parse(trailingToken.preview)).toEqual({ command: 'curl --token=***' })

    const quotedBearer = buildApprovalPreview('bash', {
      command: 'curl -H "Authorization: Bearer tok" https://x',
    })
    expect(quotedBearer.summary).toBe('curl -H "Authorization: Bearer ***" https://x')
    expect(() => JSON.parse(quotedBearer.preview)).not.toThrow()
    expect(JSON.parse(quotedBearer.preview)).toEqual({
      command: 'curl -H "Authorization: Bearer ***" https://x',
    })

    const quotedPassword = buildApprovalPreview('bash', {
      command: 'login --password "my secret pass" --api-key \'another secret\'',
    })
    expect(quotedPassword.summary).not.toContain('my secret pass')
    expect(quotedPassword.summary).not.toContain('another secret')
    expect(quotedPassword.summary).toBe('login --password=*** --api-key=***')
    expect(() => JSON.parse(quotedPassword.preview)).not.toThrow()
    expect(JSON.parse(quotedPassword.preview)).toEqual({
      command: 'login --password=*** --api-key=***',
    })
  })
})
