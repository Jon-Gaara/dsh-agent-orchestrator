import { randomBytes } from 'node:crypto'
export const makeTaskId = (): string => `task-${randomBytes(5).toString('hex')}`
export const makeInputId = (): string => `input-${randomBytes(5).toString('hex')}`
export const makeAssignmentId = (): string => `assign-${randomBytes(5).toString('hex')}`
export const makeReviewRunId = (): string => `rev-${randomBytes(5).toString('hex')}`
