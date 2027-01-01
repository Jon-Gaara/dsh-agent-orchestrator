import { randomBytes } from 'node:crypto'
export const makeTaskId = (): string => `task-${randomBytes(8).toString('hex')}`
export const makeInputId = (): string => `input-${randomBytes(8).toString('hex')}`
export const makeAssignmentId = (): string => `assign-${randomBytes(8).toString('hex')}`
export const makeReviewRunId = (): string => `rev-${randomBytes(8).toString('hex')}`
export const makePolicyId = (): string => `pol-${randomBytes(6).toString('hex')}`
export const makeProposalId = (): string => `prop-${randomBytes(6).toString('hex')}`
export const makeEvolveRunId = (): string => `evo-${randomBytes(6).toString('hex')}`
