/**
 * Did the conversation we just opened actually render anything?
 *
 * The Host cannot answer this. `uiWorkspace` exposes exactly one method —
 * `openSession(target)` — which returns nothing, so "does this session show
 * content" is not a question the Client API can answer.
 *
 * What the DOM can answer is narrower and useful: DSH renders each conversation
 * turn inside an element carrying `data-chat-turn`. So after a navigation, an
 * empty conversation is one with no such element.
 *
 * That alone is not enough to call a session broken — a brand-new session is
 * legitimately empty. The caller only asks when the PROJECTION says the session
 * has turns (`sessionStats.turns >= 1`). Data says there is content, the DOM says
 * there is none: then the render failed.
 *
 * Deliberately biased against false positives. Anything unexpected — a missing
 * selector, a document that is not ready, a session that renders slowly — is
 * treated as "fine", because wrongly hiding a working session is the failure the
 * user hit once already and asked never to see again.
 */

/** Selector DSH uses for one rendered conversation turn. */
export const TURN_SELECTOR = '[data-chat-turn]'

/** How long to give React to paint after a navigation. */
export const SETTLE_MS = 2_000

/**
 * Count the rendered turns in a document.
 *
 * @param doc - the document to inspect (a seam for tests).
 * @returns how many `data-chat-turn` elements exist.
 */
export const countRenderedTurns = (doc: Pick<Document, 'querySelectorAll'> | undefined): number => {
  if (doc === undefined || typeof doc.querySelectorAll !== 'function') return -1
  try {
    return doc.querySelectorAll(TURN_SELECTOR).length
  } catch {
    // An invalid selector or a torn-down document is not evidence of a failure.
    return -1
  }
}

/**
 * Decide whether an opened session failed to render.
 *
 * @param renderedTurns - from {@link countRenderedTurns}; negative means unknown.
 * @param projectionHasTurns - whether the stored projection reports any turn.
 * @returns true only when the data says there IS content and the DOM shows none.
 */
export const looksUnrendered = (renderedTurns: number, projectionHasTurns: boolean): boolean =>
  projectionHasTurns && renderedTurns === 0

/**
 * Watch one navigation and report a conversation that stayed empty.
 *
 * @param deps - the count function, the settle delay and the callback.
 */
export const watchOpenedConversation = (deps: {
  /** Rendered turn count right now; negative means unknown. */
  count: () => number
  /** Does the projection claim this session has turns? */
  projectionHasTurns: boolean
  /** Called when the conversation is empty but should not be. */
  onUnrendered: () => void
  /** Delay before the check (a seam for tests). */
  settleMs?: number
  /** Timer factory (a seam for tests). */
  schedule?: (fn: () => void, ms: number) => unknown
  /** Timer cancel hook (a seam for tests; defaults to `clearTimeout`). */
  cancel?: (handle: unknown) => void
}): (() => void) => {
  if (deps.projectionHasTurns === false) return () => {}
  const settle = deps.settleMs ?? SETTLE_MS
  let cancelled = false
  const run = (): void => {
    if (cancelled) return
    try {
      const turns = deps.count()
      // Negative means "could not tell" — never act on that.
      if (turns < 0) return
      if (!looksUnrendered(turns, deps.projectionHasTurns)) return
      deps.onUnrendered()
    } catch {
      // Reporting is best effort; never let it break navigation.
    }
  }
  const schedule = deps.schedule ?? ((fn, ms) => setTimeout(fn, ms))
  const cancel = deps.cancel ?? ((handle) => {
    if (handle !== undefined) clearTimeout(handle as ReturnType<typeof setTimeout>)
  })
  const handle = schedule(run, settle)
  return () => {
    cancelled = true
    cancel(handle)
  }
}