/**
 * Client-side dictionaries for the Super Agent panel.
 *
 * SINGLE SOURCE OF TRUTH: `locale/en.json` and `locale/zh.json`.
 *
 * This module only re-exports them, so the strings can never drift between
 * the shipped JSON files and the code. The review's IMPORTANT #3 found the
 * two copies (a TS module and the JSON files) already divergent, with a
 * comment claiming a parity test that did not exist — the parity is now
 * STRUCTURAL: there is only ONE copy of every string.
 *
 * The JSON form is the conventional one for `ctx.locale.register(ns, dicts)`
 * (the shipped ui-sidebar registers flat `{ key: string }` dictionaries), and
 * the JSON is INLINED into `lib/client.js` at build time, so the built
 * browser module stays self-contained (no runtime JSON import that the
 * browser module table could not serve).
 */
import enJson from '../../locale/en.json'
import zhJson from '../../locale/zh.json'

/** Locale namespace of this package's dictionary. */
export const LOCALE_NS = 'dsh-agent-orchestrator'

/**
 * Keys whose value is a STRING.
 *
 * The same JSON file also carries the market card (`meta`), which is an object,
 * not a panel string. Keeping it out of the key union is what lets the panel
 * dictionaries stay flat `Record<key, string>` for `ctx.locale.register`.
 */
type StringKeys<T> = { [K in keyof T]: T[K] extends string ? K : never }[keyof T]

/** Every panel string in one locale, `meta` excluded. */
const strings = <T extends Record<string, unknown>>(source: T): Record<StringKeys<T>, string> => {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string') out[key] = value
  }
  return out as Record<StringKeys<T>, string>
}

/** The English dictionary — the key-set source of truth. */
export const en = strings(enJson)

/** The Chinese dictionary — key-for-key identical to {@link en}. */
export const zh = strings(zhJson)

/**
 * Market card metadata (title + description), per locale.
 *
 * DSH reads this to render the plugin's entry in the plugin list; it is not a
 * panel string, so it lives outside the dictionaries.
 */
export const marketMeta = { en: enJson.meta, zh: zhJson.meta }

/** The dictionary key union. */
export type PanelKey = StringKeys<typeof enJson>

/** The dictionary type one locale must satisfy. */
export type PanelDict = Record<PanelKey, string>

/** Translate function shape used by the Panel (the framework injects `t`). */
export type Translate = (key: PanelKey) => string
