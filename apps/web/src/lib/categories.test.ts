import { describe, expect, it } from 'vitest'
import { kindsFor, kindsLike, offered } from './categories'

const groups = [
  { id: 1, categories: [{ id: 10, kind: 'expense' as const }, { id: 11, kind: 'income' as const }] },
  { id: 2, categories: [{ id: 20, kind: 'transfer' as const }] },
]

describe('offered', () => {
  it('offers everything with no kinds and nothing left out', () => {
    expect(offered(groups)).toBe(groups)
  })

  it('offers only the kinds asked for, and drops a group left empty', () => {
    expect(offered(groups, ['expense', 'income']).map((g) => g.id)).toEqual([1])
    expect(offered(groups, ['transfer'])).toEqual([{ id: 2, categories: [{ id: 20, kind: 'transfer' }] }])
  })

  it('leaves out the ones excluded', () => {
    expect(offered(groups, undefined, [10, 20])).toEqual([{ id: 1, categories: [{ id: 11, kind: 'income' }] }])
  })
})

describe('kinds', () => {
  it('a transfer takes transfer categories, bonded or waiting, and anything else the others', () => {
    expect(kindsFor({ transferPairId: 3, transferAccountId: 2 })).toEqual(['transfer'])
    expect(kindsFor({ transferPairId: null, transferAccountId: 2 })).toEqual(['transfer'])
    expect(kindsFor({ transferPairId: null, transferAccountId: null })).toEqual(['expense', 'income'])
  })

  it('a category’s records move to one of the same use', () => {
    expect(kindsLike({ kind: 'transfer' })).toEqual(['transfer'])
    expect(kindsLike({ kind: 'income' })).toEqual(['expense', 'income'])
  })
})
