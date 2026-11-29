import { describe, expect, it } from 'vitest'
import { feeLines, feeNote, foldTransfers, selectable, sideTotal, transferAmount, transferChoice, transferChoiceFields } from './transfer'

describe('selectable', () => {
  it('a transfer with another account is not, bonded or waiting', () => {
    expect(selectable({ transferPairId: 7, transferAccountId: 2 })).toBe(false)
    expect(selectable({ transferPairId: null, transferAccountId: 2 })).toBe(false)
  })

  it('anything else is, a transfer to a payee too', () => {
    expect(selectable({ transferPairId: null, transferAccountId: null })).toBe(true)
  })
})

describe('a transfer’s sides', () => {
  it('money out is the amount plus the fee less the discount', () => {
    expect(sideTotal(10000, false, 100, 0)).toBe(10100)
    expect(sideTotal(10000, false, 100, 500)).toBe(9600)
  })

  it('money in is the amount less the fee plus the discount', () => {
    expect(sideTotal(10000, true, 100, 0)).toBe(9900)
    expect(sideTotal(10000, true, 100, 500)).toBe(10400)
  })

  it('the amount comes back from either side’s total', () => {
    for (const isIn of [false, true]) {
      expect(transferAmount(sideTotal(10000, isIn, 125, 50), isIn, 125, 50)).toBe(10000)
    }
    // A bank row of $101.00 out with a $1.00 fee moved $100.00, and $99.50 arrives after a $0.50 fee.
    expect(transferAmount(10100, false, 100, 0)).toBe(10000)
    expect(sideTotal(transferAmount(10100, false, 100, 0), true, 50, 0)).toBe(9950)
  })

  it('a fee larger than the amount leaves nothing', () => {
    expect(sideTotal(100, true, 100, 0)).toBe(0)
    expect(transferAmount(100, false, 150, 0)).toBeLessThan(0)
  })
})

describe('feeLines', () => {
  const tx = (amountMinor: number, transferFeeMinor: number, transferDiscountMinor: number) => ({ amountMinor, transferFeeMinor, transferDiscountMinor, currency: 'CAD' })
  const sum = (t: ReturnType<typeof tx>) => feeLines(t)?.map((l) => `${l.label} ${l.text}`)

  it('money out: the amount, plus the fee, less the discount', () => {
    expect(sum(tx(-9700, 200, 500))).toEqual(['Amount $100.00', 'Fee +$2.00', 'Discount -$5.00', 'Total $97.00'])
  })

  it('money in: the amount, less the fee, plus the discount, and only the lines it has', () => {
    expect(sum(tx(10300, 200, 500))).toEqual(['Amount $100.00', 'Fee -$2.00', 'Discount +$5.00', 'Total $103.00'])
    expect(sum(tx(9800, 200, 0))).toEqual(['Amount $100.00', 'Fee -$2.00', 'Total $98.00'])
    expect(feeLines(tx(10000, 0, 0))).toBeNull()
  })
})

describe('foldTransfers', () => {
  const side = (id: number, pair: number | null, amountMinor: number, more: { date?: string; status?: 'pending' | 'cleared'; across?: object } = {}) => ({
    id,
    transferPairId: pair,
    amountMinor,
    date: '2026-11-25',
    status: 'cleared' as const,
    ...more,
  })
  const fold = (all: ReturnType<typeof side>[]) => {
    const { items, into } = foldTransfers(all)
    return { ids: items.map((t) => t.id), into: [...into].map(([out, t]) => [out, t.id]) }
  }

  it('both sides on the same day are one row, the side that pays, wherever the other is listed', () => {
    expect(fold([side(1, 2, 10000), side(3, null, -500), side(2, 1, -10000)])).toEqual({ ids: [3, 2], into: [[2, 1]] })
    expect(fold([side(2, 1, -10100), side(1, 2, 9900)])).toEqual({ ids: [2], into: [[2, 1]] })
  })

  it('sides on different days stay two rows', () => {
    expect(fold([side(1, 2, 10000, { date: '2026-11-26' }), side(2, 1, -10000)])).toEqual({ ids: [1, 2], into: [] })
  })

  it('a side whose other side isn’t in the list stays as it is', () => {
    const all = [side(2, 1, -10000), side(3, null, -500)]
    expect(foldTransfers(all).items).toBe(all)
    expect(fold([side(1, 2, 10000)])).toEqual({ ids: [1], into: [] })
  })

  it('a pending side keeps both rows', () => {
    expect(fold([side(1, 2, 10000, { status: 'pending' }), side(2, 1, -10000)])).toEqual({ ids: [1, 2], into: [] })
    expect(fold([side(1, 2, 10000), side(2, 1, -10000, { status: 'pending' })])).toEqual({ ids: [1, 2], into: [] })
  })

  it('a row of another ledger’s list is never folded', () => {
    const across = { ledger: { slug: 'family' } }
    expect(fold([side(1, 2, 10000, { across }), side(2, 1, -10000)])).toEqual({ ids: [1, 2], into: [] })
    expect(fold([side(1, 2, 10000), side(2, 1, -10000, { across })])).toEqual({ ids: [1, 2], into: [] })
  })
})

describe('feeNote', () => {
  const tx = (transferFeeMinor: number, transferDiscountMinor: number) => ({ transferFeeMinor, transferDiscountMinor, currency: 'CAD' })
  it('says the fee, the discount, or both', () => {
    expect(feeNote(tx(0, 0))).toBeNull()
    expect(feeNote(tx(100, 0))).toBe('including fee $1.00')
    expect(feeNote(tx(0, 500))).toBe('including discount $5.00')
    expect(feeNote(tx(100, 500))).toBe('including fee $1.00 and discount $5.00')
  })
})

describe('choosing a transfer’s other side', () => {
  const c = (id: number, auto = false, current = false) => ({ transaction: { id }, auto, current })

  it('starts on the other side it has, else the one the app picks, else the last line', () => {
    expect(transferChoice([c(1, true), c(2, false, true)], null)).toBe(2)
    expect(transferChoice([c(1), c(2, true)], null)).toBe(2)
    expect(transferChoice([c(1), c(2)], null)).toBe('new')
    expect(transferChoice([], null)).toBe('new')
  })

  it('keeps yours while it is offered, and falls back when it is not', () => {
    expect(transferChoice([c(1, true), c(2)], 2)).toBe(2)
    expect(transferChoice([c(1, true), c(2)], 'new')).toBe('new')
    expect(transferChoice([c(1, true)], 2)).toBe(1)
  })

  it('sends the record chosen, unless it is the other side already', () => {
    expect(transferChoiceFields([c(1, true), c(2, false, true)], 1, false)).toEqual({ transferPairId: 1 })
    expect(transferChoiceFields([c(1, true), c(2, false, true)], 2, false)).toEqual({})
  })

  it('sends a new one for the last line, unless its other side is one entered in the app', () => {
    expect(transferChoiceFields([c(1)], 'new', false)).toEqual({ transferNew: true })
    expect(transferChoiceFields([c(1)], 'new', true)).toEqual({})
  })

  it('sends nothing with no candidates', () => {
    expect(transferChoiceFields([], 'new', false)).toEqual({})
  })
})
