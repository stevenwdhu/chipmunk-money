import { addDays, addMonthsToDate, type ISODate } from '@chipmunk/shared'

/** How many recent searches a device keeps. */
export const RECENT_MAX = 10

/** The recent searches with `text` on top: once, whatever its letters' case, and no more than `max`. */
export function addRecent(list: string[], text: string, max = RECENT_MAX): string[] {
  const t = text.trim()
  if (!t) return list
  return [t, ...list.filter((r) => r.toLowerCase() !== t.toLowerCase())].slice(0, max)
}

/** The recent searches as stored: nothing for what can't be read. */
export function parseRecent(raw: string | null): string[] {
  try {
    const v: unknown = JSON.parse(raw ?? '[]')
    return Array.isArray(v) ? v.filter((r): r is string => typeof r === 'string' && !!r.trim()).slice(0, RECENT_MAX) : []
  } catch {
    return []
  }
}

export type QuickRange = { label: string; from?: ISODate; to?: ISODate }

/** The search filter's quick date ranges, each up to today: the last 7 days, the last month and the last 3. */
export function quickRanges(today: ISODate): QuickRange[] {
  const since = (months: number) => addDays(addMonthsToDate(today, -months), 1)
  return [
    { label: 'Any time' },
    { label: 'Last week', from: addDays(today, -6), to: today },
    { label: 'Last month', from: since(1), to: today },
    { label: 'Last 3 months', from: since(3), to: today },
  ]
}
