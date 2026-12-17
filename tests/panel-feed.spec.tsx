// @vitest-environment jsdom
/**
 * The panel container over the single shared feed: first paint is loading (not
 * offline), a failed later pull shows offline, and mutating actions trigger an
 * immediate refresh after the Host answers.
 */
import { describe, it, expect, vi } from 'vitest'
import React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { PanelContainer } from '../src/client/host.tsx'
import { setReact } from '../src/client/react.ts'
import { refreshTaskFeed } from '../src/client/task-feed.ts'
import type { PanelSnapshot } from '../src/types.ts'
import zh from '../locale/zh.json'

setReact(React as never)

const t = (key: string): string => (zh as unknown as Record<string, string>)[key] ?? key
const offlineText = t('panel.offline')

const snapshotWithRunning = (): PanelSnapshot => ({
  running: 1,
  maxWorkers: 3,
  queued: 0,
  needsHuman: 0,
  tasks: [{
    id: 'task-a',
    type: 'general',
    state: 'running',
    elapsedMs: 0,
    needsHuman: false,
    stoppedByHuman: false,
  } as never],
})

const snapshotWithReady = (): PanelSnapshot => ({
  running: 0,
  maxWorkers: 3,
  queued: 0,
  needsHuman: 0,
  tasks: [{
    id: 'task-done',
    type: 'general',
    state: 'ready',
    elapsedMs: 0,
    needsHuman: false,
    stoppedByHuman: false,
  } as never],
})

const renderContainer = async (
  load: () => Promise<PanelSnapshot | null>,
  extraProps: Record<string, unknown> = {},
) => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const actions = {
    openWorker: vi.fn(async () => undefined),
    selectTarget: vi.fn(async () => undefined),
    stopTask: vi.fn(async () => undefined),
  }
  await act(async () => {
    root.render(React.createElement(PanelContainer, {
      load,
      loadSource: async () => null,
      actions,
      markSessionBroken: vi.fn(async () => undefined),
      t,
      pollMs: 0,
      ...extraProps,
    } as never))
  })
  return { container, root, actions }
}

describe('PanelContainer over the shared feed', () => {
  it('does not show offline on the first paint and enters offline after a real failure', async () => {
    let resolveFirst: ((value: PanelSnapshot | null) => void) | undefined
    const load = vi.fn(() => new Promise<PanelSnapshot | null>((resolve) => { resolveFirst = resolve }))
    const { container, root } = await renderContainer(load)
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    // Loading is not failure.
    expect(container.textContent).not.toContain(offlineText)

    await act(async () => {
      resolveFirst?.(snapshotWithRunning())
      await Promise.resolve()
      await Promise.resolve()
    })
    await vi.waitFor(() => { expect(container.textContent).toContain('task-a') })

    load.mockImplementation(async () => null)
    await act(async () => { refreshTaskFeed(); await Promise.resolve(); await Promise.resolve() })
    await vi.waitFor(() => { expect(container.textContent).toContain(offlineText) })
    await act(async () => { root.unmount() })
  })

  it('refreshes the feed after a stop action settles', async () => {
    const load = vi.fn(async () => snapshotWithRunning())
    const { container, root, actions } = await renderContainer(load)
    await vi.waitFor(() => { expect(container.textContent).toContain('task-a') })
    const before = load.mock.calls.length

    const stop = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('停止'))
    expect(stop, 'stop button').toBeTruthy()
    await act(async () => {
      stop!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(actions.stopTask).toHaveBeenCalledWith('task-a')
    await vi.waitFor(() => { expect(load.mock.calls.length).toBeGreaterThan(before) })
    await act(async () => { root.unmount() })
  })

  it('still refreshes when a callback prop exists but returns synchronous void', async () => {
    const load = vi.fn(async () => snapshotWithReady())
    const deleteTask = vi.fn((): void => undefined)
    const { container, root } = await renderContainer(load, { deleteTask })
    await vi.waitFor(() => { expect(container.textContent).toContain('task-done') })
    const before = load.mock.calls.length
    const remove = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('移除'))
    expect(remove, 'remove button').toBeTruthy()
    await act(async () => {
      remove!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(deleteTask).toHaveBeenCalledWith('task-done')
    await vi.waitFor(() => { expect(load.mock.calls.length).toBeGreaterThan(before) })
    await act(async () => { root.unmount() })
  })
})
