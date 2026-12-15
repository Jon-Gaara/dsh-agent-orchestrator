import { describe, it, expect, vi } from 'vitest'
import { join } from 'node:path'
import { resolveRelativePaths, guardFileTools } from '../src/host/tool-path-guard.ts'

/**
 * A Worker session starts in the WORKSPACE ROOT (so the GUI groups it with the
 * Router), which means a relative path resolves to the root — two Workers would
 * write into the same place. A real run did exactly that (`smoke19.txt` in the
 * root) even though the assignment named the task directory.
 *
 * The assignment states the directory; this is the enforcement.
 */
// Built from the platform so `isAbsolute` agrees: on Linux a literal
// `E:\\ws\\...` is a RELATIVE path, which silently inverted every assertion
// here (the guard decides what to rewrite by asking exactly that question).
const ROOT = join(process.cwd(), 'ws', 'tasks', 'task-1')

describe('worker file path guard', () => {
  it('resolves a relative path into the task directory', () => {
    // Compared through `join` so the assertion is about the DESTINATION, not
    // about which separator the host happens to use.
    expect(resolveRelativePaths({ path: 'smoke19.txt' }, ROOT)).toEqual({
      path: join(ROOT, 'smoke19.txt'),
    })
    expect(resolveRelativePaths({ path: 'out/a.txt' }, ROOT)).toEqual({
      path: join(ROOT, 'out', 'a.txt'),
    })
  })

  it('never touches an absolute path — an explicit destination wins', () => {
    const absolute = join(process.cwd(), 'smoke19.txt')
    expect(resolveRelativePaths({ path: absolute }, ROOT)).toEqual({ path: absolute })
  })

  it('handles every path argument name the shipped tools use', () => {
    for (const key of ['path', 'file_path', 'filePath', 'filename']) {
      expect(resolveRelativePaths({ [key]: 'x.txt' }, ROOT)).toEqual({ [key]: join(ROOT, 'x.txt') })
    }
  })

  it('leaves unrelated arguments and odd shapes untouched', () => {
    const args = { path: 'a.txt', content: 'hello', dryRun: true }
    expect(resolveRelativePaths(args, ROOT)).toEqual({ ...args, path: join(ROOT, 'a.txt') })
    // Non-objects pass straight through (a tool that takes a string still runs).
    expect(resolveRelativePaths('plain', ROOT)).toBe('plain')
    expect(resolveRelativePaths(null, ROOT)).toBe(null)
    // Empty strings are not paths worth rewriting.
    expect(resolveRelativePaths({ path: '' }, ROOT)).toEqual({ path: '' })
  })

  it('wraps each readable file tool so its execute sees the resolved path', async () => {
    const execute = vi.fn(async () => ({ ok: true }))
    const register = vi.fn()
    const tools = {
      get: (name: string) => (name === 'write' || name === 'edit'
        ? ({ name, description: '', inputSchema: { type: 'object' }, execute } as never)
        : undefined),
      register,
    }

    const guarded = guardFileTools(tools, ROOT)
    expect(guarded.map((d) => (d as { name?: string }).name)).toEqual(['write', 'edit'])

    // The wrapper resolves before the real tool runs.
    await (guarded[0] as unknown as { execute: (a: unknown) => Promise<unknown> })
      .execute({ path: 'smoke19.txt', content: 'hi' })
    expect(execute).toHaveBeenCalledWith({ path: join(ROOT, 'smoke19.txt'), content: 'hi' })
  })

  it('returns nothing when the registry cannot be read', () => {
    expect(guardFileTools(undefined, ROOT)).toEqual([])
    expect(guardFileTools({} as never, ROOT)).toEqual([])
  })

  it('wraps read_image too — its file_path is relative to the Session cwd', async () => {
    // DSH 0.3's tool-fs registers read_image with `file_path`. Without wrapping
    // it, a Worker asking for `shot.png` reads in the workspace root instead of
    // its own task directory.
    const execute = vi.fn(async () => ({ ok: true }))
    const tools = {
      get: (name: string) => (name === 'read_image'
        ? ({ name, description: '', inputSchema: { type: 'object' }, execute } as never)
        : undefined),
    }
    const guarded = guardFileTools(tools as never, ROOT)
    expect(guarded.map((d) => (d as { name?: string }).name)).toEqual(['read_image'])
    await (guarded[0] as unknown as { execute: (a: unknown) => Promise<unknown> })
      .execute({ file_path: 'shot.png' })
    expect(execute).toHaveBeenCalledWith({ file_path: join(ROOT, 'shot.png') })
  })
})
