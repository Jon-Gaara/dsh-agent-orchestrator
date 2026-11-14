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
 * the JSON is INLINED into `lib/client/index.mjs` at build time, so the built
 * browser module stays self-contained (no runtime JSON import that the
 * browser module table could not serve).
 */
import enJson from '../../locale/en.json'
import zhJson from '../../locale/zh.json'

/** Locale namespace of this package's dictionary. */
export const LOCALE_NS = 'dsh-router-worker'

/** The English dictionary — the key-set source of truth. */
export const en = enJson as Record<string, string>

/** The Chinese dictionary — key-for-key identical to {@link en}. */
export const zh = zhJson as Record<string, string>

/** The dictionary key union. */
export type PanelKey = keyof typeof enJson

/** The dictionary type one locale must satisfy. */
export type PanelDict = Record<PanelKey, string>

/** Translate function shape used by the Panel (the framework injects `t`). */
export type Translate = (key: PanelKey) => string
