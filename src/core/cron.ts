/**
 * Minimal deterministic 5-field local-time cron matcher (`min hour dom month dow`).
 *
 * Supports `*`, `N`, `A-B`, `* /step`, `A-B/step`, comma lists, and `0`/`7` for
 * Sunday. Follows standard Vixie cron semantics when both DOM and DOW are
 * restricted (neither is `*`): the date matches if EITHER DOM or DOW matches.
 */

export interface CronSchedule {
  minutes: ReadonlySet<number>
  hours: ReadonlySet<number>
  doms: ReadonlySet<number>
  months: ReadonlySet<number>
  dows: ReadonlySet<number>
  domWildcard: boolean
  dowWildcard: boolean
}

function parseField(
  token: string,
  min: number,
  max: number,
  normalizeValue?: (n: number) => number,
): { values: Set<number>; wildcard: boolean } {
  const trimmed = token.trim()
  if (trimmed.length === 0) throw new Error(`empty cron field`)
  const values = new Set<number>()
  let wildcard = trimmed === '*'

  for (const part of trimmed.split(',')) {
    const piece = part.trim()
    if (piece.length === 0) throw new Error(`invalid cron list item in "${token}"`)
    const slashParts = piece.split('/')
    if (slashParts.length > 2) throw new Error(`invalid cron step in "${piece}"`)
    const rangeExpr = slashParts[0]!
    const stepStr = slashParts[1]
    let step = 1
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) throw new Error(`invalid cron step "${stepStr}"`)
      step = Number(stepStr)
      if (!Number.isInteger(step) || step <= 0) throw new Error(`cron step must be > 0`)
    }

    let start: number
    let end: number
    if (rangeExpr === '*') {
      start = min
      end = max
      if (step === 1) wildcard = true
    } else if (rangeExpr.includes('-')) {
      const dashParts = rangeExpr.split('-')
      if (dashParts.length !== 2 || !/^\d+$/.test(dashParts[0]!) || !/^\d+$/.test(dashParts[1]!)) {
        throw new Error(`invalid cron range "${rangeExpr}"`)
      }
      start = Number(dashParts[0])
      end = Number(dashParts[1])
      if (start < min || end > max || start > end) {
        throw new Error(`cron range out of bounds "${rangeExpr}" (${min}-${max})`)
      }
    } else {
      if (!/^\d+$/.test(rangeExpr)) throw new Error(`invalid cron value "${rangeExpr}"`)
      start = Number(rangeExpr)
      end = stepStr !== undefined ? max : start
      if (start < min || start > max) {
        throw new Error(`cron value out of bounds "${rangeExpr}" (${min}-${max})`)
      }
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalizeValue ? normalizeValue(v) : v)
    }
  }

  return { values, wildcard }
}

/** Parse a 5-field cron expression (`minute hour day-of-month month day-of-week`). */
export function parseCron(expression: string): CronSchedule {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) {
    throw new Error(`cron expression must have 5 fields, got ${fields.length}: "${expression}"`)
  }
  const minute = parseField(fields[0]!, 0, 59)
  const hour = parseField(fields[1]!, 0, 23)
  const dom = parseField(fields[2]!, 1, 31)
  const month = parseField(fields[3]!, 1, 12)
  const dow = parseField(fields[4]!, 0, 7, (n) => (n === 7 ? 0 : n))
  return {
    minutes: minute.values,
    hours: hour.values,
    doms: dom.values,
    months: month.values,
    dows: dow.values,
    domWildcard: dom.wildcard,
    dowWildcard: dow.wildcard,
  }
}

/** Test whether `date` (in local time) matches a parsed schedule or 5-field expression. */
export function matchesCron(scheduleOrExpr: CronSchedule | string, date: Date): boolean {
  const schedule = typeof scheduleOrExpr === 'string' ? parseCron(scheduleOrExpr) : scheduleOrExpr
  if (!schedule.minutes.has(date.getMinutes())) return false
  if (!schedule.hours.has(date.getHours())) return false
  if (!schedule.months.has(date.getMonth() + 1)) return false

  const domMatch = schedule.doms.has(date.getDate())
  const dowMatch = schedule.dows.has(date.getDay())
  if (!schedule.domWildcard && !schedule.dowWildcard) {
    return domMatch || dowMatch
  }
  return domMatch && dowMatch
}

/** Local-time minute key (`YYYY-MM-DD HH:MM`) used to prevent firing twice in the same minute. */
export function localMinuteKey(date: Date): string {
  const yyyy = date.getFullYear()
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const min = String(date.getMinutes()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`
}
