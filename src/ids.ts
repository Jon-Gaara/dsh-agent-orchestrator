import { randomBytes } from 'node:crypto'
export const makeTaskId = (): string => `task-${randomBytes(8).toString('hex')}`
export const makeInputId = (): string => `input-${randomBytes(8).toString('hex')}`
export const makeAssignmentId = (): string => `assign-${randomBytes(8).toString('hex')}`
export const makeReviewRunId = (): string => `rev-${randomBytes(8).toString('hex')}`
