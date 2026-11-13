// tests/api-contract.spec.ts
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

describe('DSH API contract spike', () => {
  const doc = readFileSync(new URL('../research/api-contract.md', import.meta.url), 'utf8')

  it('records how a top-level Worker Session is created', () => {
    expect(doc).toMatch(/sessionController\.create|agentLoop\.create/)
    expect(doc).toMatch(/SessionCreateRequest/)
  })

  it('records how a message is injected into a Session inbox', () => {
    expect(doc).toMatch(/sessionController\.prompt|inbox/)
    expect(doc).toMatch(/SessionPromptRequest/)
  })

  it('records the preset selection mechanism', () => {
    expect(doc).toMatch(/agentPreset/)
  })

  it('records a fallback if inbox injection is unavailable', () => {
    expect(doc).toMatch(/subagents\.sendMessage|退路/)
  })
})
