import { describe, expect, it } from 'vitest'
import {
  acrossName,
  transferWith,
  balanceLine,
  defaultTransferCategory,
  hintCategory,
  deleteWords,
  endingNote,
  feeLines,
  feeNote,
  foldTransfers,
  notTransferWords,
  handEntered,
  isTransfer,
  OUTSIDE,
  saveFields,
  totalsTag,
  selectable,
  sideTotal,
  sidesApart,
  transferAmount,
  transferChoice,
  transferChoiceFields,
  transferTotals,
  bondedCategory,
  listed,
  moneyChanged,
  nearFill,
  fillBefore,
} from './transfer'

describe('selectable', () => {
  it('a transfer with another account is not, bonded or waiting', () => {
    expect(selectable({ transferPairId: 7, transferAccountId: 2 })).toBe(false)
    expect(selectable({ transferPairId: null, transferAccountId: 2 })).toBe(false)
  })

  it('anything else is', () => {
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
  const side = (id: number, pair: number | null, amountMinor: number, more: { date?: string; status?: 'pending' | 'cleared'; across?: object; transferEntered?: boolean } = {}) => ({
    id,
    transferPairId: pair,
    amountMinor,
    date: '2026-11-25',
    status: 'cleared' as const,
    ...more,
  })
  const fold = (all: ReturnType<typeof side>[], enteredOnly = false) => {
    const { items, into } = foldTransfers(all, enteredOnly)
    return { ids: items.map((t) => t.id), into: [...into].map(([out, t]) => [out, t.id]) }
  }

  it('both sides on the same day are one row, the side that pays, wherever the other is listed', () => {
    expect(fold([side(1, 2, 10000), side(3, null, -500), side(2, 1, -10000)])).toEqual({ ids: [3, 2], into: [[2, 1]] })
    expect(fold([side(2, 1, -10100), side(1, 2, 9900)])).toEqual({ ids: [2], into: [[2, 1]] })
  })

  it('a computer’s list folds only a transfer you entered, and a matched one stays two rows', () => {
    const entered = { transferEntered: true }
    expect(fold([side(1, 2, 10000, entered), side(2, 1, -10000, entered), side(3, 4, 500), side(4, 3, -500)], true)).toEqual({ ids: [2, 3, 4], into: [[2, 1]] })
  })

  it('a transfer you entered is one row while it’s pending too, and with only one side listed it stays that row', () => {
    const entered = { transferEntered: true, status: 'pending' as const }
    expect(fold([side(1, 2, 10000, entered), side(2, 1, -10000, entered)], true)).toEqual({ ids: [2], into: [[2, 1]] })
    expect(fold([side(1, 2, 10000, entered)], true)).toEqual({ ids: [1], into: [] })
    expect(fold([side(2, 1, -10000, entered)], true)).toEqual({ ids: [2], into: [] })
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
  const c = (id: number, auto = false, current = false, exact = true) => ({ transaction: { id }, auto, current, exact })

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

  it('sends a new one for the last line, unless its other side is one the app added for it', () => {
    expect(transferChoiceFields([c(1)], 'new', false)).toEqual({ transferNew: true })
    expect(transferChoiceFields([c(1)], 'new', true)).toEqual({})
  })

  it('sends nothing with no candidates', () => {
    expect(transferChoiceFields([], 'new', false)).toEqual({})
  })

  it('a record with another amount is never the one it starts on, and the last line sends nothing with only such records', () => {
    const near = c(3, false, false, false)
    expect(transferChoice([near], null)).toBe('new')
    expect(transferChoice([near], 3)).toBe(3)
    expect(transferChoiceFields([near], 'new', false)).toEqual({})
    expect(transferChoiceFields([c(1), near], 'new', false)).toEqual({ transferNew: true })
    expect(transferChoiceFields([near], 3, false)).toEqual({ transferPairId: 3 })
  })

  it('shows no list, so sends nothing, when the other side it keeps is not offered', () => {
    // A payment split between ledgers is never offered: another record of the same amount must not take its place by itself.
    expect(listed([c(1, true)], true)).toEqual([])
    expect(transferChoiceFields(listed([c(1, true)], true), transferChoice(listed([c(1, true)], true), null), false)).toEqual({})
    expect(listed([c(1, true), c(2, false, true)], true)).toHaveLength(2)
    // Not a transfer yet, or with another account: the list as it is.
    expect(listed([c(1, true)], false)).toHaveLength(1)
  })
})

describe('choosing a record with another amount', () => {
  const none = { feeMinor: 0, discountMinor: 0 }
  /** Both sides balance by the server's rule with the From side's fee and discount as filled in. */
  const balances = (fromTotal: number, to: { totalMinor: number; feeMinor: number; discountMinor: number }, from: { feeMinor: number; discountMinor: number }) =>
    sidesApart({ totalMinor: fromTotal, isIn: false, ...from }, { ...to, isIn: true }) === 0

  it('what leaves over what arrives is a fee on the From side', () => {
    // $100.00 leaves, $98.00 arrives.
    const to = { totalMinor: 9_800, ...none }
    const filled = nearFill(10_000, to, none, null)!
    expect(filled).toEqual({ feeMinor: 200, discountMinor: 0 })
    expect(balances(10_000, to, filled)).toBe(true)
  })

  it('what leaves under what arrives is a discount on the From side', () => {
    const to = { totalMinor: 10_300, ...none }
    const filled = nearFill(10_000, to, none, null)!
    expect(filled).toEqual({ feeMinor: 0, discountMinor: 300 })
    expect(balances(10_000, to, filled)).toBe(true)
  })

  it('counts the To side’s own fee and discount, and replaces what the From side had', () => {
    // $95.00 arrives after the To side's $2.00 fee and $1.00 discount: $96.00 is the transfer. $100.00 leaves.
    const to = { totalMinor: 9_500, feeMinor: 200, discountMinor: 100 }
    const filled = nearFill(10_000, to, { feeMinor: 50, discountMinor: 700 }, null)!
    expect(filled).toEqual({ feeMinor: 400, discountMinor: 0 })
    expect(balances(10_000, to, filled)).toBe(true)
  })

  it('changes nothing when the two fit already, whatever fee and discount make them fit', () => {
    expect(nearFill(10_000, { totalMinor: 10_000, ...none }, none, null)).toBeNull()
    expect(nearFill(10_000, { totalMinor: 9_700, ...none }, { feeMinor: 500, discountMinor: 200 }, null)).toBeNull()
  })

  it('choosing back a record that fit gives the From side what it had before', () => {
    // $1.00 fee and $0.50 discount typed, $100.50 leaves, $100.00 arrives. Then a $98.00 record is chosen.
    const before = { feeMinor: 100, discountMinor: 50 }
    const filled = nearFill(10_050, { totalMinor: 9_800, ...none }, before, null)!
    expect(filled).toEqual({ feeMinor: 250, discountMinor: 0 })
    // Back to the $100.00 one: as it was, not $0.50 and nothing.
    expect(nearFill(10_050, { totalMinor: 10_000, ...none }, filled, before)).toEqual(before)
    // Typed over since (no `before`): filled in by the rule.
    expect(nearFill(10_050, { totalMinor: 10_000, ...none }, filled, null)).toEqual({ feeMinor: 50, discountMinor: 0 })
    // Another record that doesn't fit what it had either.
    expect(nearFill(10_050, { totalMinor: 9_900, ...none }, filled, before)).toEqual({ feeMinor: 150, discountMinor: 0 })
  })

  it('a hand-entered From side keeps its total, so its amount follows the fee', () => {
    // $100.00 typed with no fee: $100.00 leaves. A $98.00 record is chosen.
    const total = sideTotal(10_000, false, 0, 0)
    const filled = nearFill(total, { totalMinor: 9_800, ...none }, none, null)!
    const amount = transferAmount(total, false, filled.feeMinor, filled.discountMinor)
    expect(amount).toBe(9_800)
    expect(sideTotal(amount, false, filled.feeMinor, filled.discountMinor)).toBe(10_000)
  })

  it('a choice that is dropped gives the side back what it had, unless it was typed over', () => {
    const was = { side: 'pair' as const, before: { feeMinor: 100, discountMinor: 0 }, after: { feeMinor: 300, discountMinor: 0 } }
    // Another account, or From and To swapped: the $3.00 the choice filled in goes back to $1.00.
    expect(fillBefore(was, 'pair', was.after)).toEqual(was.before)
    // Typed over since: yours, and kept.
    expect(fillBefore(was, 'pair', { feeMinor: 250, discountMinor: 0 })).toBeNull()
    // Filled in on the other side, or nothing filled in.
    expect(fillBefore(was, 'own', was.after)).toBeNull()
    expect(fillBefore(null, 'own', none)).toBeNull()
  })
})

describe('the category a transfer shows before one is picked', () => {
  const kindOf = (id: number | null) => (id === 5 || id === 6 ? ('transfer' as const) : id === 1 ? ('expense' as const) : undefined)

  it('is the one linking keeps: a legacy record’s own, else the chosen record’s, else the server’s default', () => {
    expect(bondedCategory(kindOf, 5, 6)).toBe(5)
    expect(bondedCategory(kindOf, null, 6)).toBe(6)
    expect(bondedCategory(kindOf, 1, 6)).toBe(6)
    expect(bondedCategory(kindOf, 1, null)).toBeNull()
  })
})

describe('the amount, fees and discounts an update sends', () => {
  const before = { amountMinor: -10_000, transferFeeMinor: 100, transferDiscountMinor: 0 }
  const pair = { amountMinor: 9_000, transferFeeMinor: 0, transferDiscountMinor: 50 }

  it('none that the record and its other side have already, so a pair left apart is not reworked by a new name', () => {
    expect(moneyChanged({ amountMinor: -10_000 }, before, null)).toEqual({})
    expect(moneyChanged({ transferFeeMinor: 100, transferDiscountMinor: 0, pairFeeMinor: 0, pairDiscountMinor: 50 }, before, pair)).toEqual({})
  })

  it('the ones that changed', () => {
    expect(moneyChanged({ amountMinor: 10_000 }, before, null)).toEqual({ amountMinor: 10_000 })
    expect(moneyChanged({ transferFeeMinor: 0, transferDiscountMinor: 0, pairFeeMinor: 25, pairDiscountMinor: 50 }, before, pair)).toEqual({ transferFeeMinor: 0, pairFeeMinor: 25 })
  })

  it('the other side’s as typed when there is no other side yet', () => {
    expect(moneyChanged({ pairFeeMinor: 0, pairDiscountMinor: 50 }, before, null)).toEqual({ pairFeeMinor: 0, pairDiscountMinor: 50 })
  })
})

describe('a transfer’s totals in the form', () => {
  const none = { fee: 0, discount: 0, pairFee: 0, pairDiscount: 0, otherFixedMinor: null }

  it('one you enter: the amount is typed, and each side’s total follows from its own fee and discount', () => {
    expect(transferTotals({ ...none, typedMinor: 10000, typesTotal: false, ownIn: false, fee: 100, pairFee: 50 })).toEqual({ amount: 10000, own: 10100, other: 9950 })
  })

  it('a bank’s side open: its total stays, and a hand-entered other side is worked out from it', () => {
    // $101.00 left the bank account with a $1.00 fee, so $100.00 moved, and $99.50 arrives after a $0.50 fee.
    expect(transferTotals({ ...none, typedMinor: 10100, typesTotal: true, ownIn: false, fee: 100, pairFee: 50 })).toEqual({ amount: 10000, own: 10100, other: 9950 })
  })

  it('a hand-entered side open, the other a bank’s: this total is as typed and the bank’s is its own', () => {
    expect(transferTotals({ ...none, typedMinor: 9800, typesTotal: true, ownIn: true, otherFixedMinor: 10000 })).toEqual({ amount: 9800, own: 9800, other: 10000 })
  })

  it('only a record entered by hand and not a bank’s since can be typed', () => {
    expect(handEntered({ origin: 'manual', externalId: null })).toBe(true)
    expect(handEntered({ origin: 'manual', externalId: 'bank-1' })).toBe(false)
    expect(handEntered({ origin: 'sync', externalId: 'bank-1' })).toBe(false)
    expect(handEntered({ origin: 'import', externalId: null })).toBe(false)
  })
})

describe('whether the two sides balance', () => {
  const side = (totalMinor: number, isIn: boolean, feeMinor = 0, discountMinor = 0) => ({ totalMinor, isIn, feeMinor, discountMinor })

  it('what leaves, less its fee, plus its discount, is what arrives, plus its fee, less its discount', () => {
    expect(sidesApart(side(10000, false), side(10000, true))).toBe(0)
    expect(sidesApart(side(10100, false, 100), side(9950, true, 50))).toBe(0)
    expect(sidesApart(side(9500, false, 0, 500), side(10200, true, 0, 200))).toBe(0)
  })

  it('says by how much they are apart, whichever side is given first', () => {
    expect(sidesApart(side(10000, false), side(9850, true))).toBe(150)
    expect(sidesApart(side(9850, true), side(10000, false))).toBe(150)
    // A fee on the side that receives makes up for it.
    expect(sidesApart(side(10000, false), side(9850, true, 150))).toBe(0)
  })

  it('in words', () => {
    expect(balanceLine(150, 'CAD')).toBe('The two sides are $1.50 apart')
  })
})

describe('the category a transfer gets by itself', () => {
  const c = (id: number, name: string, kind: 'expense' | 'income' | 'transfer' = 'transfer', archived = false) => ({ id, name, kind, archived })
  const all = [c(1, 'Groceries', 'expense'), c(5, 'Savings & investments'), c(7, 'Transfer'), c(9, 'Credit card payment')]

  it('is Credit card payment when a credit card receives, else Transfer', () => {
    expect(defaultTransferCategory(all, 'credit')).toBe(9)
    expect(defaultTransferCategory(all, 'chequing')).toBe(7)
    // One that looks like a transfer is shown under the category a link would give it.
    expect(hintCategory({ amountMinor: 5000, bankCategory: null }, all, 'credit')).toBe(9)
    expect(hintCategory({ amountMinor: -5000, bankCategory: null }, all, 'credit')).toBe(7)
    expect(hintCategory({ amountMinor: -5000, bankCategory: 'Loan payments › Credit card payment' }, all, 'chequing')).toBe(9)
    expect(defaultTransferCategory(all, undefined)).toBe(7)
  })

  it('is the first transfer category without one of that name, and none without any', () => {
    expect(defaultTransferCategory([c(9, 'Credit card payment', 'transfer', true), c(7, 'Transfer'), c(5, 'Savings & investments')], 'credit')).toBe(5)
    expect(defaultTransferCategory([c(1, 'Transfer', 'expense')], 'chequing')).toBeNull()
  })
})

describe('a transfer', () => {
  const alone = { transferPairId: null, transferAccountId: null, transferOutside: false }
  it('is one with another account, waited for or bonded, or with an account not in Chipmunk', () => {
    expect(isTransfer(alone)).toBe(false)
    expect(isTransfer({ ...alone, transferOutside: true })).toBe(true)
    expect(isTransfer({ ...alone, transferAccountId: 2 })).toBe(true)
    expect(isTransfer({ ...alone, transferPairId: 7, transferAccountId: 2 })).toBe(true)
  })
})

describe('what a save sends', () => {
  const TRANSFER = 7
  const CARD = 9
  const GROCERIES = 1
  const noFees = { transferFeeMinor: 0, transferDiscountMinor: 0 }
  const form = { kind: 'expense' as const, categoryId: null, transferCategoryId: null, transferAccountId: null, counting: undefined, fees: {}, side: {} }
  const expense = { categoryId: GROCERIES, transferPairId: null, transferAccountId: null, transferWaiting: false, transferOutside: false, counting: 'category' as const }
  const transfer = { categoryId: TRANSFER, transferPairId: 12, transferAccountId: 2, transferWaiting: false, transferOutside: false, counting: 'category' as const }

  it('a new transfer: its other account, the category picked or none for the server’s own, its fees, and Exclude from totals only across ledgers', () => {
    expect(saveFields({ ...form, kind: 'transfer', before: null, transferAccountId: 2, fees: noFees })).toEqual({ transferAccountId: 2, categoryId: null, ...noFees })
    expect(saveFields({ ...form, kind: 'transfer', before: null, transferAccountId: 2, counting: 'include', fees: noFees })).toEqual({ transferAccountId: 2, categoryId: null, ...noFees, counting: 'include' })
    expect(saveFields({ ...form, kind: 'transfer', before: null, transferAccountId: 2, transferCategoryId: CARD, fees: noFees, side: { transferPairId: 30 } })).toEqual({
      transferAccountId: 2,
      categoryId: CARD,
      ...noFees,
      transferPairId: 30,
    })
  })

  it('a new expense or income: its category, no other account, and how it counts', () => {
    expect(saveFields({ ...form, before: null, categoryId: GROCERIES, counting: 'exclude' })).toEqual({ categoryId: GROCERIES, transferAccountId: null, counting: 'exclude' })
    expect(saveFields({ ...form, kind: 'income', before: null, counting: 'category' })).toEqual({ categoryId: null, transferAccountId: null, counting: 'category' })
  })

  it('an entered transfer edited: only its fees, as its account and category are the ones it has', () => {
    const fees = { ...noFees, pairFeeMinor: 0, pairDiscountMinor: 0 }
    expect(saveFields({ ...form, kind: 'transfer', before: transfer, transferAccountId: 2, fees })).toEqual(fees)
    // The category it has, picked again, is no change.
    expect(saveFields({ ...form, kind: 'transfer', before: transfer, transferAccountId: 2, transferCategoryId: TRANSFER, fees })).toEqual(fees)
  })

  it('a matched transfer edited from either side: a fee on a side and a category picked go, and nothing ends it', () => {
    const fees = { transferFeeMinor: 150, transferDiscountMinor: 0, pairFeeMinor: 0, pairDiscountMinor: 0 }
    // From the bank's side, with the fee on it.
    expect(saveFields({ ...form, kind: 'transfer', before: transfer, transferAccountId: 2, fees })).toEqual(fees)
    // From the hand-entered side, with the fee on the bank's side and another transfer category.
    const other = { ...transfer, transferPairId: 11, transferAccountId: 1 }
    const pairFees = { ...noFees, pairFeeMinor: 150, pairDiscountMinor: 0 }
    expect(saveFields({ ...form, kind: 'transfer', before: other, transferAccountId: 1, transferCategoryId: CARD, fees: pairFees })).toEqual({ categoryId: CARD, ...pairFees })
  })

  it('a transfer with another account, another record or one still waited for names its account', () => {
    expect(saveFields({ ...form, kind: 'transfer', before: transfer, transferAccountId: 3 })).toEqual({ transferAccountId: 3 })
    expect(saveFields({ ...form, kind: 'transfer', before: transfer, transferAccountId: 2, side: { transferPairId: 30 } })).toEqual({ transferPairId: 30 })
    expect(saveFields({ ...form, kind: 'transfer', before: transfer, transferAccountId: 2, side: { transferNew: true } })).toEqual({ transferAccountId: 2, transferNew: true })
    const waiting = { ...transfer, transferPairId: null, transferWaiting: true }
    expect(saveFields({ ...form, kind: 'transfer', before: waiting, transferAccountId: 2 })).toEqual({ transferAccountId: 2 })
  })

  it('an expense made a transfer keeps its category out of it, unless a transfer category was picked', () => {
    expect(saveFields({ ...form, kind: 'transfer', before: expense, categoryId: GROCERIES, transferAccountId: 2 })).toEqual({ transferAccountId: 2 })
    expect(saveFields({ ...form, kind: 'transfer', before: expense, transferAccountId: 2, transferCategoryId: CARD })).toEqual({ transferAccountId: 2, categoryId: CARD })
  })

  it('ending a transfer: it’s an expense or income with the category picked, and no other side', () => {
    expect(saveFields({ ...form, before: transfer, categoryId: GROCERIES })).toEqual({ categoryId: GROCERIES, transferPairId: null })
    // None picked sends none: the server takes the transfer category off, and a recurring item's payment takes the item's.
    expect(saveFields({ ...form, before: transfer })).toEqual({ transferPairId: null })
    expect(saveFields({ ...form, kind: 'income', before: { ...transfer, transferPairId: null, transferWaiting: true } })).toEqual({ transferPairId: null })
  })

  it('a transfer with an account not in Chipmunk: the flag, its category when picked, and never a fee or another side', () => {
    const fees = { ...noFees, pairFeeMinor: 0, pairDiscountMinor: 0 }
    const out = { ...form, kind: 'transfer' as const, transferAccountId: OUTSIDE, fees, side: { transferNew: true as const } }
    // New: none picked sends null for the server's own.
    expect(saveFields({ ...out, before: null })).toEqual({ transferOutside: true, categoryId: null })
    expect(saveFields({ ...out, before: null, transferCategoryId: CARD, counting: 'include' })).toEqual({ transferOutside: true, categoryId: CARD, counting: 'include' })
    // An expense, or a transfer with an account, made one.
    expect(saveFields({ ...out, before: expense })).toEqual({ transferOutside: true })
    expect(saveFields({ ...out, before: transfer })).toEqual({ transferOutside: true })
    // One already: only what changed.
    const outsideBefore = { ...expense, categoryId: TRANSFER, transferOutside: true }
    expect(saveFields({ ...out, before: outsideBefore })).toEqual({})
    expect(saveFields({ ...out, before: outsideBefore, transferCategoryId: CARD, counting: 'exclude' })).toEqual({ categoryId: CARD, counting: 'exclude' })
  })

  it('a transfer with an account not in Chipmunk changed away: to an account names it, to an expense or income sends false', () => {
    const outsideBefore = { ...expense, categoryId: TRANSFER, transferOutside: true }
    expect(saveFields({ ...form, kind: 'transfer', before: outsideBefore, transferAccountId: 2 })).toEqual({ transferAccountId: 2 })
    expect(saveFields({ ...form, before: outsideBefore })).toEqual({ transferOutside: false })
    expect(saveFields({ ...form, before: outsideBefore, categoryId: GROCERIES })).toEqual({ transferOutside: false, categoryId: GROCERIES })
    // Its switch follows the expense category again.
    expect(saveFields({ ...form, before: { ...outsideBefore, counting: 'include' }, categoryId: GROCERIES, counting: 'category' })).toEqual({
      transferOutside: false,
      categoryId: GROCERIES,
      counting: 'category',
    })
  })

  it('a record that looks like a transfer is settled by a category, or by linking it to an account', () => {
    const marked = { ...expense, categoryId: null }
    expect(saveFields({ ...form, before: marked, categoryId: GROCERIES })).toEqual({ categoryId: GROCERIES })
    expect(saveFields({ ...form, kind: 'transfer', before: marked, transferAccountId: 2, side: { transferPairId: 30 } })).toEqual({ transferAccountId: 2, transferPairId: 30 })
    // Saved with no category it still waits: the same null, which the server leaves marked.
    expect(saveFields({ ...form, before: marked })).toEqual({ categoryId: null })
  })

  it('Exclude from totals goes when it changed, or the record becomes or stops being a transfer, and never with no switch', () => {
    expect(saveFields({ ...form, before: expense, categoryId: GROCERIES, counting: 'exclude' })).toEqual({ categoryId: GROCERIES, counting: 'exclude' })
    expect(saveFields({ ...form, before: { ...expense, counting: 'exclude' }, categoryId: GROCERIES, counting: 'exclude' })).toEqual({ categoryId: GROCERIES })
    expect(saveFields({ ...form, before: { ...expense, counting: 'include' }, categoryId: GROCERIES, counting: 'category' })).toEqual({ categoryId: GROCERIES, counting: 'category' })
    // A transfer across ledgers: this side's own.
    expect(saveFields({ ...form, kind: 'transfer', before: transfer, transferAccountId: 2, counting: 'include' })).toEqual({ counting: 'include' })
    expect(saveFields({ ...form, kind: 'transfer', before: transfer, transferAccountId: 2, counting: 'category' })).toEqual({})
    // A transfer inside the ledger has no switch.
    expect(saveFields({ ...form, kind: 'transfer', before: { ...expense, counting: 'exclude' }, transferAccountId: 2 })).toEqual({ transferAccountId: 2 })
    // Ended, the form's switch follows its category again (a hand choice on a transfer side doesn't carry over), and says so.
    expect(saveFields({ ...form, before: { ...transfer, counting: 'include' }, categoryId: GROCERIES, counting: 'category' })).toEqual({ categoryId: GROCERIES, transferPairId: null, counting: 'category' })
  })

  it('one split into categories leaves its category to its parts', () => {
    expect(saveFields({ ...form, before: expense, categoryId: undefined })).toEqual({})
  })
})

describe('ending and deleting a transfer, in words', () => {
  const entered = { transferPairId: 12, transferEntered: true, transferPairAdded: true }
  const added = { transferPairId: 12, transferEntered: false, transferPairAdded: true }
  const linked = { transferPairId: 12, transferEntered: false, transferPairAdded: false }

  it('an entered transfer’s other side goes with it', () => {
    expect(endingNote(entered, false, 'Savings')).toBe('Saving deletes the other side of this transfer, the record in Savings.')
    expect(deleteWords(entered)).toEqual({ button: 'Delete both records', done: 'Transfer deleted, both records' })
  })

  it('a matched transfer’s records both stay, uncategorized', () => {
    expect(endingNote(linked, false, 'Savings')).toBe('Saving ends this transfer. Both records stay, and the one in Savings goes back to uncategorized.')
    expect(endingNote(linked, true, 'Savings')).toBe('The record in Savings stops being the other side. It stays and goes back to uncategorized.')
    expect(endingNote(linked, false, 'Savings', true)).toBe('Saving ends this transfer. Both records stay, and the one in Savings takes its recurring item’s category.')
    expect(deleteWords(linked).button).toBe('Delete this record')
  })

  it('except a record the app added for it, which is deleted', () => {
    expect(endingNote(added, false, 'Cash')).toBe('Saving deletes the record in Cash, which the app added for this transfer. This record stays.')
    expect(deleteWords(added).button).toBe('Delete both records')
  })

  it('anything else is just deleted', () => {
    expect(deleteWords({ transferPairId: null, transferPairAdded: false })).toEqual({ button: 'Delete', done: 'Transaction deleted' })
  })
})

describe('notTransferWords', () => {
  it('both records stay, unless the app added the other one', () => {
    expect(notTransferWords({ transferPairAdded: false }, 'Savings').note).toBe('Both records stay and go back to uncategorized.')
    expect(notTransferWords({ transferPairAdded: true }, 'Cash').note).toContain('Deletes the record in Cash')
    expect(notTransferWords({ transferPairAdded: true }, 'Cash').done).toContain('was deleted')
  })

  it('a recurring item’s payment takes its item’s category', () => {
    expect(notTransferWords({ transferPairAdded: false, recurringItemId: null }, 'Cash', true)).toEqual({
      note: 'Both records stay. This one goes back to uncategorized, and the one in Cash takes its recurring item’s category.',
      done: 'No longer a transfer. Both records stay. This one goes back to uncategorized, and the one in Cash takes its recurring item’s category.',
    })
    expect(notTransferWords({ transferPairAdded: true, recurringItemId: 4 }, 'Cash').note).toContain('This record stays and takes its recurring item’s category.')
  })
})

describe('a transfer whose other side another ledger holds', () => {
  const family = { slug: 'family', name: 'Family' }
  const linked = { transferPairId: 9, transferEntered: false, transferPairAdded: false, transferLedger: family }

  it('names the other account with its ledger, and an account of this ledger as it is', () => {
    expect(acrossName('Joint', family)).toBe('Joint · Family')
    expect(acrossName(undefined, family)).toBe('Family')
    expect(acrossName('Savings', null)).toBe('Savings')
    expect(transferWith({ amountMinor: -100 }, acrossName('Joint', family))).toBe('Transfer to Joint · Family')
  })

  it('is never folded, whatever this list has under its other side’s id', () => {
    const row = (id: number, amountMinor: number, transferPairId: number, transferLedger: typeof family | null) => ({ id, date: '2026-12-01', status: 'cleared' as const, amountMinor, transferPairId, transferLedger })
    const all = [row(1, -100, 2, family), row(2, 100, 1, family)]
    expect(foldTransfers(all).items).toEqual(all)
    expect(foldTransfers([row(1, -100, 2, null), row(2, 100, 1, null)]).items).toHaveLength(1)
  })

  it('ending it or deleting this side leaves the other record in its ledger, counted again', () => {
    expect(endingNote(linked, false, 'Joint · Family')).toBe('Saving ends this transfer. Both records stay, and the one in Joint · Family counts again there.')
    expect(endingNote(linked, true, 'Joint · Family')).toBe('The record in Joint · Family stops being the other side. It stays there and counts again.')
    expect(notTransferWords(linked, 'Joint · Family')).toEqual({
      note: 'Both records stay. The one in Joint · Family counts again there.',
      done: 'No longer a transfer. The record in Joint · Family stays there and counts again.',
    })
    expect(deleteWords(linked)).toEqual({ button: 'Delete this record', done: 'Record deleted. Its other side stays in Family and counts again there.' })
  })
})

describe('the totals tag of a row', () => {
  const cats = new Map([
    [1, { kind: 'expense' as const, excludeFromTotals: false }],
    [2, { kind: 'expense' as const, excludeFromTotals: true }],
    [3, { kind: 'income' as const, excludeFromTotals: true }],
    [7, { kind: 'transfer' as const, excludeFromTotals: true }],
    [8, { kind: 'transfer' as const, excludeFromTotals: false }],
  ])
  const of = (id: number) => cats.get(id)
  const tx = { counting: 'category' as const, counted: true, categoryId: 1, parts: null, transferPairId: null, transferAccountId: null, adjustment: false }
  const part = (categoryId: number | null) => ({ categoryId, amountMinor: -100, note: null })

  it('is Excluded when set by hand, or by an expense or income category with the switch on', () => {
    expect(totalsTag(tx, of)).toBe(null)
    expect(totalsTag({ ...tx, counting: 'exclude', counted: false }, of)).toBe('Excluded')
    expect(totalsTag({ ...tx, categoryId: 2, counted: false }, of)).toBe('Excluded')
    expect(totalsTag({ ...tx, categoryId: 3, counted: false }, of)).toBe('Excluded')
    // Set to count, it has none.
    expect(totalsTag({ ...tx, categoryId: 2, counting: 'include' }, of)).toBe(null)
    expect(totalsTag({ ...tx, categoryId: null }, of)).toBe(null)
  })

  it('has none on a balance adjustment, which is never counted', () => {
    expect(totalsTag({ ...tx, categoryId: null, counting: 'exclude', counted: false, adjustment: true }, of)).toBe(null)
  })

  it('a split into categories is Excluded only when every part is', () => {
    expect(totalsTag({ ...tx, categoryId: 2, parts: [part(2), part(3)], counted: false }, of)).toBe('Excluded')
    expect(totalsTag({ ...tx, categoryId: 2, parts: [part(2), part(1)] }, of)).toBe(null)
    expect(totalsTag({ ...tx, categoryId: 2, parts: [part(2), part(null)] }, of)).toBe(null)
  })

  it('is Counted on a transfer side that counts, and none on one that doesn’t', () => {
    const side = { ...tx, categoryId: 8, transferPairId: 12, transferAccountId: 2 }
    expect(totalsTag(side, of)).toBe('Counted')
    expect(totalsTag({ ...side, categoryId: 7, counted: false }, of)).toBe(null)
    expect(totalsTag({ ...side, categoryId: null, counting: 'include' }, of)).toBe('Counted')
    expect(totalsTag({ ...side, counting: 'exclude', counted: false }, of)).toBe('Excluded')
    // One with no other side in a transfer category whose switch is off.
    expect(totalsTag({ ...tx, categoryId: 8 }, of)).toBe('Counted')
  })
})
