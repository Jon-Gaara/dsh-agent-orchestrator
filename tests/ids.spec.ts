// tests/ids.spec.ts
import { describe, it, expect } from 'vitest'
import { makeTaskId, makeInputId, makeAssignmentId } from '../src/ids.ts'

describe('makeTaskId', () => {
  it('has the task- prefix and is unique', () => {
    const a = makeTaskId(); const b = makeTaskId()
    expect(a).toMatch(/^task-[a-z0-9]+$/)
    expect(a).not.toBe(b)
  })
})

describe('makeInputId', () => {
  it('has the input- prefix and is unique', () => {
    const a = makeInputId(); const b = makeInputId()
    expect(a).toMatch(/^input-[a-z0-9]+$/)
    expect(a).not.toBe(b)
  })
})

describe('makeAssignmentId', () => {
  it('has the assign- prefix and is unique', () => {
    const a = makeAssignmentId(); const b = makeAssignmentId()
    expect(a).toMatch(/^assign-[a-z0-9]+$/)
    expect(a).not.toBe(b)
  })
})
