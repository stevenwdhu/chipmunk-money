import { describe, expect, it } from 'vitest'
import { addRecent, parseRecent, quickRanges } from './search'

describe('recent searches', () => {
  it('puts a new one on top', () => {
    expect(addRecent(['tea'], ' coffee ')).toEqual(['coffee', 'tea'])
  })

  it('moves one searched again to the top, whatever its case', () => {
    expect(addRecent(['tea', 'Coffee', 'rent'], 'coffee')).toEqual(['coffee', 'tea', 'rent'])
  })

  it('keeps the last ten', () => {
    const ten = Array.from({ length: 10 }, (_, i) => `s${i}`)
    const next = addRecent(ten, 'new')
    expect(next).toHaveLength(10)
    expect(next[0]).toBe('new')
    expect(next).not.toContain('s9')
  })

  it('leaves the list as it is for an empty search', () => {
    const list = ['tea']
    expect(addRecent(list, '  ')).toBe(list)
  })

  it('reads what was stored, and nothing from what it can’t read', () => {
    expect(parseRecent('["tea","coffee"]')).toEqual(['tea', 'coffee'])
    expect(parseRecent(null)).toEqual([])
    expect(parseRecent('{not json')).toEqual([])
    expect(parseRecent('{"a":1}')).toEqual([])
    expect(parseRecent('["tea",3,""]')).toEqual(['tea'])
  })
})

describe('quick date ranges', () => {
  it('end today', () => {
    expect(quickRanges('2026-11-28')).toEqual([
      { label: 'Any time' },
      { label: 'Last week', from: '2026-11-22', to: '2026-11-28' },
      { label: 'Last month', from: '2026-10-29', to: '2026-11-28' },
      { label: 'Last 3 months', from: '2026-08-29', to: '2026-11-28' },
    ])
  })

  it('cross a year and a shorter month', () => {
    const [, week, month, three] = quickRanges('2026-03-31')
    expect(week!.from).toBe('2026-03-25')
    // A month before the 31st is February's last day, so the range starts the day after.
    expect(month!.from).toBe('2026-03-01')
    expect(three!.from).toBe('2026-01-01')
    expect(quickRanges('2026-01-03')[1]!.from).toBe('2025-12-28')
  })
})
