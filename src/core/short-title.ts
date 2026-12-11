/**
 * The short human-readable name of a Task.
 *
 * Two places show it and they must show the SAME string: the sidebar session row
 * (which names a Worker's conversation) and the panel's task card. They had two
 * different rules — 40 characters in `WorkerManager.sessionTitleFor`, 60 in the
 * redesign plan — which would have made one Task look like two.
 *
 * The id stays the identity; this is a courtesy.
 */

/** Characters kept before the ellipsis. One choice for both call sites. */
export const SHORT_TITLE_MAX = 40

/**
 * First non-empty line of a text, truncated.
 *
 * @param text - the original request (or any multi-line text).
 * @param max - characters to keep; defaults to {@link SHORT_TITLE_MAX}.
 * @param fallback - used when the text has no non-empty line (usually the id).
 * @returns a single-line title, at most `max` characters including the ellipsis.
 */
export const shortTitle = (text: string, max = SHORT_TITLE_MAX, fallback = ''): string => {
  const firstLine = String(text ?? '')
    .split(/\r?\n/)
    .find((line) => line.trim().length > 0)
  const trimmed = (firstLine ?? '').trim()
  if (trimmed.length === 0) return fallback
  if (max <= 0) return ''
  // `max - 1` because the ellipsis counts toward the budget: a 40-character title
  // is 39 characters plus '…', never 41.
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`
}