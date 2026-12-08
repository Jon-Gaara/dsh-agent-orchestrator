/**
 * Error normalisation.
 *
 * The Host throws strings, plain objects and real Errors; every caller needs the
 * same readable message. This was duplicated verbatim in `session-bridge` and
 * `worker-manager` before it lived here.
 */

/**
 * Turn any thrown value into a readable message.
 *
 * @param error - whatever was thrown or returned.
 * @returns the message, a JSON rendering, or `String(error)` as a last resort.
 */
export const describeError = (error: unknown): string => {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message
  }
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/**
 * Coerce a thrown value into an Error, keeping an existing one untouched.
 *
 * @param error - the caught value.
 * @param fallback - message to use when the value has none.
 * @returns an Error suitable for rethrowing.
 */
export const toError = (error: unknown, fallback = 'operation failed'): Error =>
  error instanceof Error ? error : new Error(describeError(error) || fallback)