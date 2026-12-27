import { describe, it, expect } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createOpenableSessionIndex } from '../src/host/session-index.ts'

const makeCtx = (
  sessions: Array<{ header: { id: string; cwd?: string } }>,
  workspaceRegistry: unknown,
): Context =>
  ({
    sessionPersistence: {
      list: async () => sessions,
    },
    workspaceRegistry,
  }) as unknown as Context

describe('createOpenableSessionIndex (DSH 0.4 workspace environments)', () => {
  it('treats sessions under every directory resource of a workspace environment as openable', async () => {
    const ctx = makeCtx(
      [
        { header: { id: 's-primary', cwd: 'E:/repo-main/sub' } },
        { header: { id: 's-secondary', cwd: 'E:/repo-extra' } },
        { header: { id: 's-outside', cwd: 'E:/other-dir' } },
      ],
      {
        list: () => [{ defaultEnvironmentId: 'env-1' }],
        environments: {
          get: (id: string) =>
            id === 'env-1'
              ? {
                  resources: [
                    { kind: 'dir', path: 'E:/repo-main' },
                    { kind: 'dir', path: 'E:/repo-extra' },
                    { kind: 'other', path: 'E:/ignored-kind' },
                  ],
                }
              : undefined,
        },
      },
    )

    const index = createOpenableSessionIndex(ctx)
    const openable = await index()

    expect([...(openable ?? [])].sort()).toEqual(['s-primary', 's-secondary'])
  })

  it('falls back to environments.mainDirectory when get() is absent and tolerates lookup errors', async () => {
    const ctx = makeCtx(
      [
        { header: { id: 's-ok', cwd: 'E:/main-dir' } },
        { header: { id: 's-missing', cwd: 'E:/nowhere' } },
      ],
      {
        list: () => [{ defaultEnvironmentId: 'env-ok' }, { defaultEnvironmentId: 'env-missing' }],
        environments: {
          mainDirectory: (id: string) => {
            if (id === 'env-ok') return 'E:/main-dir'
            throw new Error('ENVIRONMENT_UNKNOWN')
          },
        },
      },
    )

    const index = createOpenableSessionIndex(ctx)
    const openable = await index()

    expect([...(openable ?? [])]).toEqual(['s-ok'])
  })

  it('keeps legacy workspace.path fallback when defaultEnvironmentId is absent', async () => {
    const ctx = makeCtx(
      [
        { header: { id: 's-legacy', cwd: 'E:/legacy-root/tasks/t1' } },
        { header: { id: 's-outside', cwd: 'E:/other' } },
      ],
      {
        list: () => [{ path: 'E:/legacy-root' }],
      },
    )

    const index = createOpenableSessionIndex(ctx)
    const openable = await index()

    expect([...(openable ?? [])]).toEqual(['s-legacy'])
  })
})
