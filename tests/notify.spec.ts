/**
 * Desktop notifications: the opt-in channel that keeps the conversation clean.
 *
 * The plugin's other way of telling someone a Task finished is injecting a line
 * into the Router session, which the user reads as part of their transcript.
 * This module is the alternative: the browser tells them, and nothing is written
 * into any conversation.
 *
 * Off unless switched on, and never announced for a Task the user has not seen
 * change since the feed started — a panel opened onto ten finished Tasks must not
 * fire ten notifications.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  notificationStatus,
  setNotificationsEnabled,
  observeSnapshot,
  resetObserver,
  isNotificationsEnabled,
  STORAGE_KEY,
} from '../src/client/notify.ts'
import type { PanelSnapshot, PanelTask } from '../src/types.ts'

const notifications: Array<{ title: string; body?: string }> = []

/** A browser stub with the pieces the module touches. */
const installWindow = (permission: NotificationPermission = 'granted'): void => {
  notifications.length = 0
  const store = new Map<string, string>()
  const Notification = vi.fn(function (this: unknown, title: string, options?: { body?: string }) {
    notifications.push({ title, body: options?.body })
  }) as unknown as typeof window.Notification
  // A real browser records the answer on the Notification object itself, which
  // is what `notificationStatus()` reads later. The stub has to do the same or
  // a successful grant still looks blocked.
  Object.assign(Notification, {
    permission,
    requestPermission: vi.fn(async () => {
      const answer = permission === 'default' ? 'granted' : permission
      ;(Notification as unknown as { permission: string }).permission = answer
      return answer
    }),
  })
  ;(globalThis as Record<string, unknown>).window = {
    Notification,
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v) },
    },
  }
}

const task = (id: string, state: string, extra: Partial<PanelTask> = {}): PanelTask =>
  ({ id, type: 'general', state, elapsedMs: 1000, needsHuman: false, stoppedByHuman: false, ...extra }) as PanelTask

const snap = (...tasks: PanelTask[]): PanelSnapshot =>
  ({ tasks, running: 0, maxWorkers: 3, queued: 0, needsHuman: 0 }) as PanelSnapshot

beforeEach(() => {
  resetObserver()
})

afterEach(() => {
  delete (globalThis as Record<string, unknown>).window
  resetObserver()
})

describe('notification switch', () => {
  it('is off until the user turns it on', () => {
    installWindow('granted')
    expect(isNotificationsEnabled()).toBe(false)
    expect(notificationStatus()).toBe('off')
  })

  it('asks for permission only when switched on, and remembers the answer', async () => {
    installWindow('default')

    expect(await setNotificationsEnabled(true)).toBe('on')
    expect(notificationStatus()).toBe('on')
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('1')
    expect(await setNotificationsEnabled(false)).toBe('off')
  })

  it('reports a refused permission instead of pretending to be on', async () => {
    installWindow('denied')
    expect(await setNotificationsEnabled(true)).toBe('blocked')
    expect(isNotificationsEnabled()).toBe(false)
  })

  it('reports unsupported when the browser has no Notification API', () => {
    installWindow('granted')
    delete (window as unknown as Record<string, unknown>).Notification
    expect(notificationStatus()).toBe('unsupported')
  })
})

describe('watching the feed', () => {
  it('announces nothing while the switch is off', () => {
    installWindow('granted')
    observeSnapshot(snap(task('t1', 'running')))
    observeSnapshot(snap(task('t1', 'ready', { summary: 'done' })))
    expect(notifications).toHaveLength(0)
  })

  it('announces a Task that transitions into a finished state', async () => {
    installWindow('granted')
    await setNotificationsEnabled(true)
    observeSnapshot(snap(task('t1', 'running')))
    observeSnapshot(snap(task('t1', 'ready', { summary: '暗色模式已完成' })))
    expect(notifications).toHaveLength(1)
    expect(notifications[0]!.title).toContain('t1')
    expect(notifications[0]!.body).toContain('暗色模式已完成')
  })

  it('does not announce the Tasks that were already finished when it started', async () => {
    installWindow('granted')
    await setNotificationsEnabled(true)
    // First snapshot: everything here is history, not news.
    observeSnapshot(snap(task('old1', 'ready'), task('old2', 'failed')))
    expect(notifications).toHaveLength(0)
    observeSnapshot(snap(task('old1', 'ready'), task('old2', 'failed')))
    expect(notifications).toHaveLength(0)
  })

  it('does not repeat itself for an unchanged finished Task', async () => {
    installWindow('granted')
    await setNotificationsEnabled(true)
    observeSnapshot(snap(task('t1', 'running')))
    observeSnapshot(snap(task('t1', 'ready')))
    observeSnapshot(snap(task('t1', 'ready')))
    expect(notifications).toHaveLength(1)
  })

  it('stays quiet for in-flight transitions', async () => {
    installWindow('granted')
    await setNotificationsEnabled(true)
    observeSnapshot(snap(task('t1', 'pending')))
    observeSnapshot(snap(task('t1', 'running')))
    expect(notifications).toHaveLength(0)
  })

  it('survives a browser that throws on construction', async () => {
    installWindow('granted')
    await setNotificationsEnabled(true)
    ;(window as unknown as { Notification: unknown }).Notification = function () {
      throw new Error('nope')
    }
    observeSnapshot(snap(task('t1', 'running')))
    expect(() => observeSnapshot(snap(task('t1', 'ready')))).not.toThrow()
  })
})