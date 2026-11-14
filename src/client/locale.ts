/**
 * Client-side dictionaries for the Super Agent panel.
 *
 * The dictionaries live in TypeScript (not JSON) because `tsconfig.json` does
 * not enable `resolveJsonModule`, and the built `lib/client.js` must stay a
 * self-contained browser module (a JSON import would survive as a separate
 * runtime import the browser module table cannot serve).
 *
 * `locale/en.json` and `locale/zh.json` ship the SAME strings for the bundle's
 * `files` list and for human readers; `tests/panel.spec.tsx` asserts that the
 * two copies stay identical to this module, so they can never drift.
 *
 * Namespace: one namespace per package, matching the `locale.register(ns, dicts)`
 * call in `index.tsx`.
 */

/** Locale namespace of this package's dictionary. */
export const LOCALE_NS = 'dsh-router-worker'

/** Every dictionary key this package owns — the two locales must match exactly. */
export const en = {
  'panel.title': 'Super Agent',
  'panel.running': 'Running',
  'panel.queued': 'Queued',
  'panel.needsHuman': 'Needs you',
  'panel.slotsUnavailable': 'live slot count unavailable',
  'panel.empty': 'No tasks yet.',
  'panel.maxWorkers': 'Max workers',
  'task.openWorker': 'Open Worker session',
  'task.selectTarget': 'Set as follow-up target',
  'task.stop': 'Stop',
  'task.viewSource': 'View original request',
  'task.truncated': 'truncated',
  'task.sourceUnavailable': 'the original request is not exposed by the Host surface',
  'task.workerSession': 'Worker session',
  'task.elapsed': 'Elapsed',
  'task.state': 'State',
  'task.type': 'Type',
} as const

/** Chinese dictionary — key-for-key identical to {@link en}. */
export const zh: Record<keyof typeof en, string> = {
  'panel.title': 'Super Agent',
  'panel.running': '运行中',
  'panel.queued': '排队中',
  'panel.needsHuman': '待人工决定',
  'panel.slotsUnavailable': '实时槽位数不可用',
  'panel.empty': '还没有任务。',
  'panel.maxWorkers': '最大并发',
  'task.openWorker': '打开 Worker 会话',
  'task.selectTarget': '设为追问目标',
  'task.stop': '停止',
  'task.viewSource': '查看原始请求',
  'task.truncated': '已截断',
  'task.sourceUnavailable': 'Host 未暴露原始请求',
  'task.workerSession': 'Worker 会话',
  'task.elapsed': '耗时',
  'task.state': '状态',
  'task.type': '类型',
}

/** The dictionary type one locale must satisfy. */
export type PanelDict = Record<keyof typeof en, string>

/** The dictionary key union. */
export type PanelKey = keyof typeof en

/** Translate function shape used by the Panel (the framework injects `t`). */
export type Translate = (key: PanelKey) => string
