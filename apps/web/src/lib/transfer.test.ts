import { describe, expect, it } from 'vitest'
import { feeLines, feeNote, sideTotal, transferAmount } from './transfer'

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

describe('feeNote', () => {
  const tx = (transferFeeMinor: number, transferDiscountMinor: number) => ({ transferFeeMinor, transferDiscountMinor, currency: 'CAD' })
  it('says the fee, the discount, or both', () => {
    expect(feeNote(tx(0, 0))).toBeNull()
    expect(feeNote(tx(100, 0))).toBe('including fee $1.00')
    expect(feeNote(tx(0, 500))).toBe('including discount $5.00')
    expect(feeNote(tx(100, 500))).toBe('including fee $1.00 and discount $5.00')
  })
})
