import { describe, expect, it } from 'vitest'
import { gridPage, monthWeeks, pageOfYear, shiftDay, weekOf, yearsPage } from './calendar'

describe('the weeks of a month', () => {
  // 2026's months that start on Sunday, Monday, … Saturday.
  const starts = ['2026-02', '2026-06', '2026-09', '2026-04', '2026-01', '2026-05', '2026-08']

  it.each(starts.map((m, weekday) => [m, weekday] as const))('%s starts on weekday %i', (month, weekday) => {
    const weeks = monthWeeks(month)
    expect(weeks.every((w) => w.length === 7)).toBe(true)
    expect(weeks[0]!.indexOf(`${month}-01`)).toBe(weekday)
    // Whole weeks and no week without a day of the month.
    expect(weeks[0]![6]!.slice(0, 7)).toBe(month)
    expect(weeks.at(-1)![0]!.slice(0, 7)).toBe(month)
    const days = weeks.flat()
    expect(new Set(days).size).toBe(days.length)
    expect(days).toEqual([...days].sort())
  })

  it('weeks can start on Monday', () => {
    const weeks = monthWeeks('2026-02', 1)
    expect(weeks[0]).toEqual(['2026-01-26', '2026-01-27', '2026-01-28', '2026-01-29', '2026-01-30', '2026-01-31', '2026-02-01'])
    expect(weeks.at(-1)![6]).toBe('2026-03-01')
  })

  it('February 2026 from a Sunday is four weeks with no other month’s days', () => {
    const weeks = monthWeeks('2026-02')
    expect(weeks).toHaveLength(4)
    expect(weeks.flat().every((d) => d.startsWith('2026-02'))).toBe(true)
  })

  it('February in a leap year has the 29th', () => {
    const days = monthWeeks('2028-02').flat()
    expect(days).toContain('2028-02-29')
    expect(days[0]).toBe('2028-01-30')
    expect(days.at(-1)).toBe('2028-03-04')
  })

  it('December runs into January', () => {
    const weeks = monthWeeks('2026-12')
    expect(weeks[0]![0]).toBe('2026-11-29')
    expect(weeks.at(-1)).toEqual(['2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02'])
  })
})

describe('the week of a day', () => {
  it('is the same week for each of its days', () => {
    const week = weekOf('2026-11-25')
    expect(week).toEqual(['2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28'])
    for (const d of week) expect(weekOf(d)).toEqual(week)
  })

  it('from Monday, a Sunday is its week’s last day', () => {
    expect(weekOf('2026-11-29', 1)[0]).toBe('2026-11-23')
    expect(weekOf('2026-11-29', 0)[0]).toBe('2026-11-29')
  })

  it('crosses a year', () => {
    expect(weekOf('2027-01-01')).toEqual(['2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02'])
  })
})

describe('the neighbouring week and month', () => {
  it('a week on or back, across months and years', () => {
    expect(shiftDay('2026-12-28', 1, 'week')).toBe('2027-01-04')
    expect(shiftDay('2027-01-04', -1, 'week')).toBe('2026-12-28')
    expect(shiftDay('2028-02-25', 1, 'week')).toBe('2028-03-03')
  })

  it('a month on or back, December to January', () => {
    expect(shiftDay('2026-12-15', 1, 'month')).toBe('2027-01-15')
    expect(shiftDay('2027-01-15', -1, 'month')).toBe('2026-12-15')
  })

  it('the 31st lands on a shorter month’s last day', () => {
    expect(shiftDay('2028-01-31', 1, 'month')).toBe('2028-02-29')
    expect(shiftDay('2026-01-31', 1, 'month')).toBe('2026-02-28')
  })
})

describe('what the grid shows beside the month or week', () => {
  it('the month before and after, with no day picked there yet', () => {
    expect(gridPage('2026-12', '2026-12-15', 1, false)).toEqual({ month: '2027-01', picked: undefined, weeks: monthWeeks('2027-01') })
    expect(gridPage('2026-12', '2026-12-15', -1, false, 1)).toEqual({ month: '2026-11', picked: undefined, weeks: monthWeeks('2026-11', 1) })
    expect(gridPage('2026-12', '2026-12-15', 0, false).picked).toBe('2026-12-15')
  })

  it('folded: the week before and after, the same weekday picked, in that day’s month', () => {
    expect(gridPage('2026-12', '2026-12-28', 1, true)).toEqual({ month: '2027-01', picked: '2027-01-04', weeks: [weekOf('2027-01-04')] })
    expect(gridPage('2026-12', '2026-12-02', -1, true, 1)).toEqual({ month: '2026-11', picked: '2026-11-25', weeks: [weekOf('2026-11-25', 1)] })
    expect(gridPage('2026-12', '2026-12-02', 0, true)).toEqual({ month: '2026-12', picked: '2026-12-02', weeks: [weekOf('2026-12-02')] })
  })
})

describe('the pages of years to pick from', () => {
  it('twelve a page, oldest first, the first page ending on this year', () => {
    expect(yearsPage(2026, 0)).toEqual([2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025, 2026])
    expect(yearsPage(2026, 1)[0]).toBe(2027)
    expect(yearsPage(2026, 1).at(-1)).toBe(2038)
    expect(yearsPage(2026, -1).at(-1)).toBe(2014)
  })

  it('finds the page a year is on', () => {
    expect([2026, 2015, 2014, 2003, 2002, 2027, 2038, 2039].map((y) => pageOfYear(2026, y))).toEqual([0, 0, -1, -1, -2, 1, 1, 2])
    for (const y of [1999, 2014, 2015, 2026, 2027, 2050]) expect(yearsPage(2026, pageOfYear(2026, y))).toContain(y)
  })
})
