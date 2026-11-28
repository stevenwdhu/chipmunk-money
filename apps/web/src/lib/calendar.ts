import { addDays, addMonths, addMonthsToDate, monthOf, monthRange, type ISODate, type MonthKey } from '@chipmunk/shared'

/** The day weeks start on: 0 Sunday, 1 Monday (the app's setting). */
export type WeekStart = 0 | 1

/** The seven days of the week `day` is in. */
export function weekOf(day: ISODate, first: WeekStart = 0): ISODate[] {
  const start = addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() - first + 7) % 7))
  return Array.from({ length: 7 }, (_, i) => addDays(start, i))
}

/** A month as whole weeks, so with the days of the months around it that share its first and last week. */
export function monthWeeks(month: MonthKey, first: WeekStart = 0): ISODate[][] {
  const { from, to } = monthRange(month)
  const weeks: ISODate[][] = []
  for (let w = weekOf(from, first); w[0]! <= to; w = weekOf(addDays(w[0]!, 7), first)) weeks.push(w)
  return weeks
}

/** The same day `n` weeks on, or `n` months on (the 31st lands on a shorter month's last day). */
export function shiftDay(day: ISODate, n: number, by: 'week' | 'month'): ISODate {
  return by === 'week' ? addDays(day, 7 * n) : addMonthsToDate(day, n)
}

/**
 * What the grid shows `by` months from `month`, or folded to a week, `by` weeks from `picked`'s week:
 * its weeks, the month its days are of, and the day picked there (a month beside has none yet).
 */
export function gridPage(month: MonthKey, picked: ISODate, by: number, week: boolean, first: WeekStart = 0): { month: MonthKey; picked?: ISODate; weeks: ISODate[][] } {
  if (week) {
    const day = shiftDay(picked, by, 'week')
    return { month: monthOf(day), picked: day, weeks: [weekOf(day, first)] }
  }
  const m = addMonths(month, by)
  return { month: m, picked: by ? undefined : picked, weeks: monthWeeks(m, first) }
}

/** The years to pick from, newest first: from the first transaction's year (or the year shown, when that's earlier) to `current`. */
export function yearsToPick(first: ISODate | null | undefined, current: number, shown: number): number[] {
  const from = Math.min(first ? Number(first.slice(0, 4)) : current, shown, current)
  return Array.from({ length: current - from + 1 }, (_, i) => current - i)
}
