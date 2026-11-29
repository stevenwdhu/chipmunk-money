import { describe, expect, it } from 'vitest'
import { recurringCreateSchema, transactionCreateSchema, transferCandidatesQuerySchema } from '@chipmunk/shared'
import { categoryId, makeAccount, testLedger, testStorage } from '../test/helpers'
import { addTx } from '../test/transaction-twins'
import { deleteAccount } from './accounts'
import { applyRemoteTransactions } from './bank/apply'
import { setCategoryEnabled } from './categories'
import { setParts } from './category-splits'
import { setLinks } from './links'
import { matchTransactions } from './matching'
import { addPayment, createRecurring } from './recurring'
import { periodSummary } from './reports'
import { bulkUpdate, createTransaction, deleteTransaction, getTransaction, listTransferCandidates, restoreTransaction, updateTransaction } from './transactions'

/**
 * Transfers with two sides, each with its own fee and discount (.claude/plans/transfers.md): one
 * ledger with a chequing account, a savings account that syncs with a bank, a cash account that
 * doesn't, and a credit card.
 */
function world() {
  const storage = testStorage({ now: '2026-09-25T12:00:00Z' })
  const ctx = storage.registry.defaultContext()
  const chequing = makeAccount(ctx, 'Chequing', 'chequing', 500_000)
  const savings = makeAccount(ctx, 'Savings', 'savings')
  const cash = makeAccount(ctx, 'Cash', 'cash')
  const card = makeAccount(ctx, 'Visa', 'credit')
  storage.sqlite.prepare("INSERT INTO bank_connections (id, provider, name, secret) VALUES ('c1', 'simplefin', 'Bank', 'x')").run()
  storage.sqlite.prepare("INSERT INTO bank_accounts (id, connection_id, remote_id, name, currency, account_id) VALUES ('b1', 'c1', 'r1', 'Savings', 'CAD', ?)").run(savings)
  const create = (input: Record<string, unknown>) => createTransaction(ctx, transactionCreateSchema.parse({ date: '2026-09-20', payee: 'To savings', ...input }), { useAi: false })
  /** A row as a bank sends it. */
  const bank = (accountId: number, date: string, amountMinor: number, category?: string) =>
    addTx(ctx, accountId, date, amountMinor, 'TRANSFER', { origin: 'sync', categoryId: category ? categoryId(ctx, category) : null })
  const get = (id: number) => getTransaction(ctx, id)
  const transfer = categoryId(ctx, 'Transfer')
  return { storage, ctx, chequing, savings, cash, card, create, bank, get, transfer }
}

describe('making a transfer with another account', () => {
  it('bonds with the row that fits in that account, and both take the transfer category', async () => {
    const w = world()
    const far = w.bank(w.savings, '2026-09-24', 20_000)
    const near = w.bank(w.savings, '2026-09-21', 20_000)
    w.bank(w.savings, '2026-09-20', 19_999)
    w.bank(w.savings, '2026-09-26', 20_000)
    const out = await w.create({ accountId: w.chequing, amountMinor: -20_000, transferAccountId: w.savings })
    expect(out).toMatchObject({ transferPairId: near, transferAccountId: w.savings, transferWaiting: false, transferMatched: true, categoryId: w.transfer, categorySource: 'user' })
    expect(w.get(near)).toMatchObject({ transferPairId: out.id, transferAccountId: w.chequing, categoryId: w.transfer, categorySource: 'user', origin: 'sync', amountMinor: 20_000 })
    expect(w.get(far).transferPairId).toBeNull()

    // An existing expense becomes a transfer the same way: the type can change when editing.
    const spent = await w.create({ accountId: w.chequing, date: '2026-09-23', amountMinor: -20_000, payee: 'Shop', categoryId: categoryId(w.ctx, 'Groceries') })
    expect(updateTransaction(w.ctx, spent.id, { transferAccountId: w.savings })).toMatchObject({ transferPairId: far, categoryId: w.transfer })
  })

  it('counts the other side’s fee and discount when it looks, and gives them to the row it bonds', async () => {
    const w = world()
    const arrived = w.bank(w.savings, '2026-09-20', 9_900)
    // $100.00 sent, $99.00 arrived: the bank kept $1.00 on the way in.
    const out = await w.create({ accountId: w.chequing, amountMinor: -10_000, transferAccountId: w.savings, pairFeeMinor: 100 })
    expect(out.transferPairId).toBe(arrived)
    expect(w.get(arrived)).toMatchObject({ amountMinor: 9_900, transferFeeMinor: 100, transferDiscountMinor: 0 })
  })

  it('waits when that account syncs with a bank, and bonds when the row arrives', async () => {
    const w = world()
    const out = await w.create({ accountId: w.chequing, amountMinor: -20_000, transferAccountId: w.savings })
    expect(out).toMatchObject({ transferPairId: null, transferAccountId: w.savings, transferWaiting: true, categoryId: w.transfer })
    expect(w.ctx.q.pluck('SELECT count(*) FROM transactions WHERE ledger_id = @ledger')).toBe(1)
    // A waiting transfer is one already: no part of spending, no payment of a recurring item, not split, not linked.
    expect(periodSummary(w.ctx, '2026-09-01', '2026-09-30').spentMinor).toBe(0)
    expect(() => setParts(w.ctx, out.id, [{ categoryId: null, amountMinor: -10_000 }, { categoryId: w.transfer, amountMinor: -10_000 }])).toThrow('A transfer can’t be split into categories.')
    const item = createRecurring(w.ctx, recurringCreateSchema.parse({ name: 'Saving', payee: 'To savings', expectedAmountMinor: -20_000, cadence: 'monthly', anchorDate: '2026-09-20' }))
    expect(() => addPayment(w.ctx, item.id, out.id)).toThrow('That’s a transfer, not a payment')
    // The other side's fee can't be kept until it's there.
    expect(() => updateTransaction(w.ctx, out.id, { transferAccountId: w.savings, pairFeeMinor: 100 })).toThrow('hasn’t arrived from the bank yet')

    // Rows that don't fit arrive first: too far, another amount, the same direction.
    w.bank(w.savings, '2026-09-27', 20_000)
    w.bank(w.savings, '2026-09-21', 20_001)
    w.bank(w.savings, '2026-09-21', -20_000)
    expect(matchTransactions(w.ctx).transfers).toBe(0)
    const arrived = w.bank(w.savings, '2026-09-22', 20_000)
    expect(matchTransactions(w.ctx).transfers).toBe(1)
    expect(w.get(out.id)).toMatchObject({ transferPairId: arrived, transferWaiting: false, transferAccountId: w.savings })
    expect(w.get(arrived)).toMatchObject({ transferPairId: out.id, categoryId: w.transfer, transferAccountId: w.chequing })
  })

  it('is the bank’s own row when its account syncs, whatever the bank calls it, and bonds with the row a sync brings', async () => {
    const w = world()
    const out = await w.create({ accountId: w.chequing, amountMinor: -20_000, transferAccountId: w.savings })
    const sent = (remoteId: string, amountMinor: number, payee: string) => ({ remoteId, date: '2026-09-21', amountMinor, payee, description: payee, pending: false, raw: {} })
    const scope = { removed: [], floor: null }
    expect(applyRemoteTransactions(w.ctx, w.storage.ctxOf, w.chequing, [sent('c1', -20_000, 'TFR 0042 ONLINE')], scope, 'plaid')).toMatchObject({ added: 0, adopted: 1 })
    expect(w.get(out.id)).toMatchObject({ externalId: 'c1', transferWaiting: true, transferAccountId: w.savings })
    expect(applyRemoteTransactions(w.ctx, w.storage.ctxOf, w.savings, [sent('s1', 20_000, 'DEPOSIT 0042')], scope, 'plaid')).toMatchObject({ added: 1 })
    expect(matchTransactions(w.ctx).transfers).toBe(1)
    expect(w.get(out.id)).toMatchObject({ transferWaiting: false, transferAccountId: w.savings })
    expect(w.get(w.get(out.id).transferPairId!)).toMatchObject({ externalId: 's1', origin: 'sync', categoryId: w.transfer })
  })

  it('adds the record in an account that isn’t synced: cleared, entered here, with no notes', async () => {
    const w = world()
    const out = await w.create({ accountId: w.chequing, amountMinor: -6_000, payee: 'ATM', notes: 'for the trip', status: 'pending', transferAccountId: w.cash, datetime: '2026-09-20T09:30' })
    expect(out).toMatchObject({ transferWaiting: false, transferAccountId: w.cash, transferMatched: false, notes: 'for the trip' })
    expect(w.get(out.transferPairId!)).toMatchObject({
      accountId: w.cash,
      amountMinor: 6_000,
      date: '2026-09-20',
      datetime: '2026-09-20T09:30:00',
      payee: 'ATM',
      notes: null,
      status: 'cleared',
      origin: 'manual',
      transferPairId: out.id,
      transferAccountId: w.chequing,
      categoryId: w.transfer,
    })
    // Onto a credit card, it's a card payment.
    const paid = await w.create({ accountId: w.chequing, amountMinor: -5_000, payee: 'Visa', transferAccountId: w.card })
    expect(paid.categoryId).toBe(categoryId(w.ctx, 'Credit card payment'))
  })

  it('works each side’s total out from the transfer’s amount, its fee and its discount', async () => {
    const w = world()
    // $100.00 moves. Out: a $1.50 fee, so $101.50 leaves. In: a $2.00 fee and a $5.00 bonus, so $103.00 arrives.
    const out = await w.create({ accountId: w.chequing, amountMinor: -10_150, transferAccountId: w.cash, transferFeeMinor: 150, pairFeeMinor: 200, pairDiscountMinor: 500 })
    expect(out).toMatchObject({ amountMinor: -10_150, transferFeeMinor: 150, transferDiscountMinor: 0 })
    expect(w.get(out.transferPairId!)).toMatchObject({ amountMinor: 10_300, transferFeeMinor: 200, transferDiscountMinor: 500 })

    // Entered from the side that receives: $50.00 moves, $49.00 arrives after a $1.00 fee, and $50.25 leaves the other account.
    const into = await w.create({ accountId: w.cash, amountMinor: 4_900, transferAccountId: w.chequing, transferFeeMinor: 100, pairFeeMinor: 25 })
    expect(w.get(into.transferPairId!)).toMatchObject({ accountId: w.chequing, amountMinor: -5_025, transferFeeMinor: 25 })

    // A fee that leaves nothing to transfer, and one on what isn't a transfer.
    await expect(w.create({ accountId: w.chequing, amountMinor: -100, transferAccountId: w.cash, transferFeeMinor: 100 })).rejects.toThrow('leave nothing to transfer')
    await expect(w.create({ accountId: w.chequing, amountMinor: -10_000, transferAccountId: w.cash, pairFeeMinor: 10_000 })).rejects.toThrow('leave nothing to transfer')
    await expect(w.create({ accountId: w.chequing, amountMinor: -100, transferFeeMinor: 10, categoryId: categoryId(w.ctx, 'Groceries') })).rejects.toThrow('Only a transfer has a fee or a discount.')
    await expect(w.create({ accountId: w.chequing, amountMinor: -100, pairFeeMinor: 10 })).rejects.toThrow('Only a transfer with another account')
    // A transfer to outside the app has its own fee, and no other side.
    expect(await w.create({ accountId: w.chequing, amountMinor: -10_100, transferFeeMinor: 100, categoryId: w.transfer })).toMatchObject({ transferFeeMinor: 100, transferAccountId: null, transferPairId: null })
  })

  it('leaves reports as they were, fee or no fee', async () => {
    const w = world()
    await w.create({ accountId: w.chequing, amountMinor: -4_000, payee: 'Shop', categoryId: categoryId(w.ctx, 'Groceries') })
    /** What reports count: everything but the transfers they leave out. */
    const counted = () => {
      const { excluded: _, ...rest } = periodSummary(w.ctx, '2026-09-01', '2026-09-30')
      return rest
    }
    const before = counted()
    expect(before.spentMinor).toBe(4_000)
    const out = await w.create({ accountId: w.chequing, amountMinor: -10_150, transferAccountId: w.cash, transferFeeMinor: 150, pairDiscountMinor: 500 })
    updateTransaction(w.ctx, out.id, { transferFeeMinor: 300, amountMinor: -10_300 })
    await w.create({ accountId: w.chequing, amountMinor: -2_000, transferAccountId: w.savings, transferFeeMinor: 100 })
    expect(counted()).toEqual(before)
  })
})

describe('a transfer’s two sides', () => {
  it('keeps a side entered here in step with the other: amount, date, status and payee, each with its own fee and discount', async () => {
    const w = world()
    const out = await w.create({ accountId: w.chequing, amountMinor: -10_100, transferAccountId: w.cash, transferFeeMinor: 100, pairDiscountMinor: 500 })
    const pairId = out.transferPairId!
    expect(w.get(pairId).amountMinor).toBe(10_500)
    // $200.00 moves now.
    updateTransaction(w.ctx, out.id, { amountMinor: -20_100, date: '2026-09-21', status: 'pending', payee: 'Cash out' })
    expect(w.get(pairId)).toMatchObject({ amountMinor: 20_500, date: '2026-09-21', status: 'pending', payee: 'Cash out', transferDiscountMinor: 500 })
    // From the other side, and its own fee: $300.00 moves, $300.00 + $5.00 − $2.00 arrives.
    updateTransaction(w.ctx, pairId, { amountMinor: 30_300, transferFeeMinor: 200 })
    expect(w.get(out.id)).toMatchObject({ amountMinor: -30_100, transferFeeMinor: 100 })
    // The other side's fee, set from this one.
    updateTransaction(w.ctx, out.id, { pairFeeMinor: 0, pairDiscountMinor: 0 })
    expect(w.get(pairId)).toMatchObject({ amountMinor: 30_000, transferFeeMinor: 0, transferDiscountMinor: 0 })
    // Notes are each side's own, and change nothing on the other.
    updateTransaction(w.ctx, out.id, { notes: 'mine' })
    expect(w.get(pairId)).toMatchObject({ notes: null, amountMinor: 30_000 })
    expect(() => updateTransaction(w.ctx, out.id, { transferFeeMinor: 40_000 })).toThrow('leave nothing to transfer')
    expect(() => updateTransaction(w.ctx, out.id, { accountId: w.cash })).toThrow('A transfer needs two different accounts')
  })

  it('never changes a side from a bank, which the side entered here follows', async () => {
    const w = world()
    const arrived = w.bank(w.savings, '2026-09-21', 20_000)
    const out = await w.create({ accountId: w.chequing, amountMinor: -20_000, transferAccountId: w.savings })
    expect(out.transferPairId).toBe(arrived)
    updateTransaction(w.ctx, out.id, { amountMinor: -25_000, date: '2026-09-19', status: 'pending' })
    expect(w.get(arrived)).toMatchObject({ amountMinor: 20_000, date: '2026-09-21', status: 'cleared' })
    // The bank's side corrected: the one entered here follows it.
    updateTransaction(w.ctx, arrived, { amountMinor: 21_000, date: '2026-09-22' })
    expect(w.get(out.id)).toMatchObject({ amountMinor: -21_000, date: '2026-09-22' })
    // A fee on the bank's side: its total stays, the transfer's amount is worked out, and this side follows.
    updateTransaction(w.ctx, out.id, { pairFeeMinor: 500 })
    expect(w.get(arrived)).toMatchObject({ amountMinor: 21_000, transferFeeMinor: 500 })
    expect(w.get(out.id).amountMinor).toBe(-21_500)
  })

  it('unbonds: a side entered here is deleted, a side from a bank stays and is never bonded again', async () => {
    const w = world()
    // Back to an expense: the record the app added goes, and can be restored.
    const out = await w.create({ accountId: w.chequing, amountMinor: -10_100, transferAccountId: w.cash, transferFeeMinor: 100 })
    const added = out.transferPairId!
    const groceries = categoryId(w.ctx, 'Groceries')
    expect(updateTransaction(w.ctx, out.id, { categoryId: groceries })).toMatchObject({
      transferPairId: null,
      transferAccountId: null,
      transferWaiting: false,
      transferFeeMinor: 0,
      categoryId: groceries,
      amountMinor: -10_100,
    })
    expect(() => w.get(added)).toThrow('Transaction not found')
    expect(restoreTransaction(w.ctx, added)).toMatchObject({ transferPairId: null, transferAccountId: null, categoryId: w.transfer })

    // A bank's side stays, with its category, and the two are remembered as not a transfer.
    const arrived = w.bank(w.savings, '2026-09-21', 20_000)
    const sent = await w.create({ accountId: w.chequing, amountMinor: -20_000, transferAccountId: w.savings })
    expect(sent.transferPairId).toBe(arrived)
    expect(updateTransaction(w.ctx, sent.id, { transferPairId: null })).toMatchObject({ transferPairId: null, transferAccountId: null, categoryId: w.transfer })
    expect(w.get(arrived)).toMatchObject({ transferPairId: null, transferAccountId: null, categoryId: w.transfer })
    expect(matchTransactions(w.ctx).transfers).toBe(0)
    // Named again by you, the row that is there is its other side again: only the matching goes by what was said before.
    expect(updateTransaction(w.ctx, sent.id, { transferAccountId: w.savings })).toMatchObject({ transferPairId: arrived, transferWaiting: false })

    // To another account: the old other side goes, and the new account gets the record.
    const moved = await w.create({ accountId: w.chequing, amountMinor: -3_000, transferAccountId: w.cash })
    const first = moved.transferPairId!
    const now = updateTransaction(w.ctx, moved.id, { transferAccountId: w.card })
    expect(now).toMatchObject({ transferAccountId: w.card, transferWaiting: false })
    expect(now.transferPairId).not.toBe(first)
    expect(() => w.get(first)).toThrow('Transaction not found')
    // To outside the app: no other side, still a transfer with its fee.
    updateTransaction(w.ctx, moved.id, { transferFeeMinor: 50, amountMinor: -3_050 })
    expect(updateTransaction(w.ctx, moved.id, { transferAccountId: null })).toMatchObject({ transferPairId: null, transferAccountId: null, transferFeeMinor: 50, categoryId: now.categoryId })
    expect(() => w.get(now.transferPairId!)).toThrow('Transaction not found')
  })

  it('deletes and restores: two sides entered here together, a bank’s side with the one entered here, and a bank’s side stays', async () => {
    const w = world()
    const out = await w.create({ accountId: w.chequing, amountMinor: -6_000, transferAccountId: w.cash })
    deleteTransaction(w.ctx, out.id)
    expect(() => w.get(out.transferPairId!)).toThrow('Transaction not found')
    expect(restoreTransaction(w.ctx, out.transferPairId!)).toMatchObject({ transferPairId: out.id })
    expect(w.get(out.id).transferPairId).toBe(out.transferPairId)

    // The bank's side deleted: the one entered here goes with it, and comes back with it.
    const arrived = w.bank(w.savings, '2026-09-21', 20_000)
    const sent = await w.create({ accountId: w.chequing, amountMinor: -20_000, transferAccountId: w.savings })
    deleteTransaction(w.ctx, arrived)
    expect(() => w.get(sent.id)).toThrow('Transaction not found')
    expect(restoreTransaction(w.ctx, arrived)).toMatchObject({ transferPairId: sent.id })
    expect(w.get(sent.id)).toMatchObject({ transferPairId: arrived, transferAccountId: w.savings })

    // The side entered here deleted: the bank's stays, a transfer to outside the app.
    deleteTransaction(w.ctx, sent.id)
    expect(w.get(arrived)).toMatchObject({ transferPairId: null, transferAccountId: null, categoryId: w.transfer })
    expect(restoreTransaction(w.ctx, sent.id)).toMatchObject({ transferPairId: null, transferAccountId: null })

    // One that waits is restored waiting, and bonds if its other side came meanwhile.
    const waiting = await w.create({ accountId: w.chequing, date: '2026-09-10', amountMinor: -7_000, transferAccountId: w.savings })
    deleteTransaction(w.ctx, waiting.id)
    const came = w.bank(w.savings, '2026-09-11', 7_000)
    expect(matchTransactions(w.ctx).transfers).toBe(0)
    expect(restoreTransaction(w.ctx, waiting.id)).toMatchObject({ transferPairId: came, transferWaiting: false })
  })

  it('refuses what can’t be a transfer, in plain words, and undoes a split into categories', async () => {
    const w = world()
    const groceries = categoryId(w.ctx, 'Groceries')
    const bill = await w.create({ accountId: w.chequing, amountMinor: -8_000, payee: 'Dinner', categoryId: groceries })
    const back = await w.create({ accountId: w.chequing, amountMinor: 4_000, payee: 'Sam' })
    setLinks(w.ctx, back.id, [{ transactionId: bill.id, kind: 'payback', amountMinor: 4_000 }])
    for (const id of [bill.id, back.id]) expect(() => updateTransaction(w.ctx, id, { transferAccountId: w.cash })).toThrow('It’s linked as a refund or payback')

    const rent = await w.create({ accountId: w.chequing, amountMinor: -90_000, payee: 'Landlord', categoryId: groceries })
    const item = createRecurring(w.ctx, recurringCreateSchema.parse({ name: 'Rent', payee: 'Landlord', expectedAmountMinor: -90_000, cadence: 'monthly', anchorDate: '2026-09-20' }))
    expect(w.get(rent.id).recurringItemId).toBe(item.id)
    expect(() => updateTransaction(w.ctx, rent.id, { transferAccountId: w.cash })).toThrow('Take it off the item first.')
    expect(w.get(rent.id)).toMatchObject({ transferAccountId: null, recurringItemId: item.id })
    // To outside the app is refused the same way.
    expect(() => updateTransaction(w.ctx, rent.id, { transferAccountId: null })).toThrow('Take it off the item first.')
    for (const id of [bill.id, back.id]) expect(() => updateTransaction(w.ctx, id, { transferAccountId: null })).toThrow('It’s linked as a refund or payback')
    expect(w.get(rent.id)).toMatchObject({ categoryId: groceries, recurringItemId: item.id })

    const plain = await w.create({ accountId: w.chequing, amountMinor: -1_000, payee: 'Shop', categoryId: groceries })
    expect(() => updateTransaction(w.ctx, plain.id, { transferAccountId: w.chequing })).toThrow('Pick a different account to transfer to')
    expect(() => updateTransaction(w.ctx, plain.id, { transferAccountId: 9_999 })).toThrow('The transfer account does not exist')
    expect(() => updateTransaction(w.ctx, plain.id, { transferAccountId: w.cash, categoryId: categoryId(w.ctx, 'Fuel') })).toThrow('A transfer’s category is one left out of totals.')
    expect(() => updateTransaction(w.ctx, plain.id, { transferFeeMinor: 10 })).toThrow('Only a transfer has a fee or a discount.')
    expect(() => updateTransaction(w.ctx, plain.id, { pairFeeMinor: 10 })).toThrow('It has no other side')
    expect(() => deleteTransaction(w.ctx, plain.id)).not.toThrow()
    expect(() => updateTransaction(w.ctx, plain.id, { transferAccountId: w.cash })).toThrow('Transaction not found')
    expect(w.ctx.q.pluck('SELECT count(*) FROM transactions WHERE ledger_id = @ledger AND account_id = ?', w.cash)).toBe(0)

    const split = await w.create({ accountId: w.chequing, amountMinor: -5_000, payee: 'Mall' })
    setParts(w.ctx, split.id, [{ categoryId: groceries, amountMinor: -3_000 }, { categoryId: null, amountMinor: -2_000 }])
    expect(() => updateTransaction(w.ctx, split.id, { transferAccountId: w.cash, parts: [{ categoryId: groceries, amountMinor: -3_000, note: null }, { categoryId: null, amountMinor: -2_000, note: null }] })).toThrow(
      'A transfer can’t be split into categories.',
    )
    expect(updateTransaction(w.ctx, split.id, { transferAccountId: w.cash })).toMatchObject({ parts: null, categoryId: w.transfer, transferAccountId: w.cash })
  })

  it('treats a side the bank adopted as the bank’s: never changed or deleted by its other side', async () => {
    const w = world()
    const into = await w.create({ accountId: w.savings, amountMinor: 20_000, transferAccountId: w.cash })
    const cashSide = into.transferPairId!
    const sent = { remoteId: 's1', date: '2026-09-21', amountMinor: 20_000, payee: 'DEPOSIT', description: 'DEPOSIT', pending: false, raw: {} }
    expect(applyRemoteTransactions(w.ctx, w.storage.ctxOf, w.savings, [sent], { removed: [], floor: null }, 'plaid')).toMatchObject({ added: 0, adopted: 1 })
    updateTransaction(w.ctx, cashSide, { amountMinor: -25_000 })
    expect(w.get(into.id)).toMatchObject({ externalId: 's1', amountMinor: 20_000 })
    updateTransaction(w.ctx, cashSide, { categoryId: categoryId(w.ctx, 'Groceries') })
    expect(w.get(into.id)).toMatchObject({ externalId: 's1', transferPairId: null })
  })

  it('follows the bank’s side when a sync changes it, keeping its own fee', async () => {
    const w = world()
    const sent = (amountMinor: number, date: string, pending: boolean) => ({ remoteId: 's1', date, amountMinor, payee: 'DEPOSIT', description: 'DEPOSIT', pending, raw: {} })
    const scope = { removed: [], floor: null }
    applyRemoteTransactions(w.ctx, w.storage.ctxOf, w.savings, [sent(20_000, '2026-09-20', true)], scope, 'plaid')
    const out = await w.create({ accountId: w.cash, amountMinor: -20_100, transferAccountId: w.savings, transferFeeMinor: 100, datetime: '2026-09-20T09:30' })
    expect(w.get(out.transferPairId!)).toMatchObject({ externalId: 's1', status: 'pending' })
    expect(applyRemoteTransactions(w.ctx, w.storage.ctxOf, w.savings, [sent(20_500, '2026-09-22', false)], scope, 'plaid')).toMatchObject({ updated: 1 })
    expect(w.get(out.id)).toMatchObject({ amountMinor: -20_600, date: '2026-09-22', datetime: '2026-09-22T09:30:00', status: 'cleared', transferFeeMinor: 100 })
  })

  it('is left as it is by a bulk category change that would make it an expense', async () => {
    const w = world()
    const out = await w.create({ accountId: w.chequing, amountMinor: -5_000, transferAccountId: w.cash })
    const outside = await w.create({ accountId: w.chequing, amountMinor: -700, categoryId: w.transfer })
    const groceries = categoryId(w.ctx, 'Groceries')
    bulkUpdate(w.ctx, { ids: [out.id, outside.id], categoryId: groceries })
    expect(w.get(out.id)).toMatchObject({ transferPairId: out.transferPairId, categoryId: w.transfer })
    expect(w.get(out.transferPairId!).transferPairId).toBe(out.id)
    // One to or from outside the app has no other side to lose.
    expect(w.get(outside.id).categoryId).toBe(groceries)
    // Another category left out of totals is only a category.
    const payment = categoryId(w.ctx, 'Credit card payment')
    bulkUpdate(w.ctx, { ids: [out.id], categoryId: payment })
    expect(w.get(out.id)).toMatchObject({ transferPairId: out.transferPairId, categoryId: payment })
  })

  it('needs a category left out of totals, so a waiting transfer never counts as spending', async () => {
    const w = world()
    for (const id of w.ctx.q.column<number>('SELECT id FROM ledger_categories WHERE ledger_id = @ledger AND exclude_from_totals = 1')) setCategoryEnabled(w.ctx, id, { enabled: false })
    await expect(w.create({ accountId: w.chequing, amountMinor: -5_100, categoryId: categoryId(w.ctx, 'Groceries'), transferAccountId: w.savings, transferFeeMinor: 100 })).rejects.toThrow(
      'Add a category left out of totals first, like Transfer.',
    )
    expect(periodSummary(w.ctx, '2026-09-01', '2026-09-30').spentMinor).toBe(0)
  })

  it('lets go of the account it names when that account is deleted', async () => {
    const w = world()
    const waiting = await w.create({ accountId: w.chequing, amountMinor: -7_000, transferAccountId: w.savings })
    const out = await w.create({ accountId: w.chequing, amountMinor: -6_000, transferAccountId: w.cash })
    deleteAccount(w.ctx, w.storage.ctxOf, w.savings)
    deleteAccount(w.ctx, w.storage.ctxOf, w.cash)
    for (const id of [waiting.id, out.id]) expect(w.get(id)).toMatchObject({ transferPairId: null, transferAccountId: null, transferWaiting: false, categoryId: w.transfer })
  })
})

describe('the matching pass for transfers', () => {
  it('bonds two bank rows both called transfers, nearest first and each once', () => {
    const w = world()
    const out = w.bank(w.chequing, '2026-09-20', -30_000, 'Transfer')
    const far = w.bank(w.savings, '2026-09-23', 30_000, 'Transfer')
    const near = w.bank(w.savings, '2026-09-21', 30_000, 'Transfer')
    // Not called a transfer, the wrong amount, the same account, too far.
    w.bank(w.savings, '2026-09-20', 30_000)
    w.bank(w.savings, '2026-09-20', 30_001, 'Transfer')
    w.bank(w.chequing, '2026-09-20', 30_000, 'Transfer')
    w.bank(w.cash, '2026-09-27', 30_000, 'Transfer')
    expect(matchTransactions(w.ctx).transfers).toBe(1)
    expect(w.get(out)).toMatchObject({ transferPairId: near, transferAccountId: w.savings, transferMatched: true, categoryId: w.transfer })
    expect(w.get(near).transferPairId).toBe(out)
    expect(w.get(far).transferPairId).toBeNull()
    expect(matchTransactions(w.ctx).transfers).toBe(0)
  })

  it('never bonds a pair you said isn’t one, nor rows named for another account', async () => {
    const w = world()
    const out = w.bank(w.chequing, '2026-09-20', -30_000, 'Transfer')
    const into = w.bank(w.savings, '2026-09-21', 30_000, 'Transfer')
    expect(matchTransactions(w.ctx).transfers).toBe(1)
    updateTransaction(w.ctx, out, { transferPairId: null })
    expect(matchTransactions(w.ctx).transfers).toBe(0)
    expect(w.get(into).transferPairId).toBeNull()

    // Named for cash: neither pass gives it the row in savings.
    const named = w.bank(w.chequing, '2026-09-10', -4_000, 'Transfer')
    w.ctx.q.run('UPDATE transactions SET transfer_account_id = ? WHERE id = ? AND ledger_id = @ledger', w.cash, named)
    const other = w.bank(w.savings, '2026-09-10', 4_000, 'Transfer')
    expect(matchTransactions(w.ctx).transfers).toBe(0)
    expect(w.get(other).transferPairId).toBeNull()
    expect(w.get(named)).toMatchObject({ transferPairId: null, transferWaiting: true })
    // The card payment rule leaves named rows to the transfer rule. Waiting for savings: money onto the card isn't its other side.
    const waiting = await w.create({ accountId: w.chequing, date: '2026-08-20', amountMinor: -50_000, transferAccountId: w.savings })
    w.bank(w.card, '2026-08-21', 50_000)
    expect(matchTransactions(w.ctx, { since: '2026-08-01' }).transfers).toBe(0)
    expect(w.get(waiting.id)).toMatchObject({ transferPairId: null, transferWaiting: true, categoryId: w.transfer })
    const arrived = w.bank(w.savings, '2026-08-21', 50_000)
    expect(matchTransactions(w.ctx, { since: '2026-08-01' }).transfers).toBe(1)
    expect(w.get(waiting.id).transferPairId).toBe(arrived)
    // Waiting for $99.00 on the card ($100.00 less its fee): $100.00 there isn't it.
    w.storage.sqlite.prepare("INSERT INTO bank_accounts (id, connection_id, remote_id, name, currency, account_id) VALUES ('b2', 'c1', 'r2', 'Visa', 'CAD', ?)").run(w.card)
    const withFee = await w.create({ accountId: w.chequing, date: '2026-08-10', amountMinor: -10_000, transferAccountId: w.card, transferFeeMinor: 100 })
    w.bank(w.card, '2026-08-10', 10_000)
    expect(matchTransactions(w.ctx, { since: '2026-08-01' }).transfers).toBe(0)
    expect(w.get(withFee.id).transferWaiting).toBe(true)
    // Money onto the card named for savings isn't paired with a withdrawal from chequing.
    const onCard = w.bank(w.card, '2026-08-02', 7_000, 'Transfer')
    w.ctx.q.run('UPDATE transactions SET transfer_account_id = ? WHERE id = ? AND ledger_id = @ledger', w.savings, onCard)
    w.bank(w.chequing, '2026-08-02', -7_000)
    expect(matchTransactions(w.ctx, { since: '2026-08-01' }).transfers).toBe(0)
    // The card payment rule is as it was.
    const payment = w.bank(w.card, '2026-09-15', 12_000)
    const withdrawal = w.bank(w.chequing, '2026-09-14', -12_000)
    expect(matchTransactions(w.ctx)).toMatchObject({ transfers: 1 })
    expect(w.get(payment)).toMatchObject({ transferPairId: withdrawal, categoryId: categoryId(w.ctx, 'Credit card payment'), categorySource: 'rule' })
  })
})

describe('a transfer’s name', () => {
  it('is on both sides, and stays so, when the other one was entered here', async () => {
    const w = world()
    const out = await w.create({ accountId: w.chequing, amountMinor: -5_000, transferAccountId: w.cash, name: 'Rent share' })
    expect(w.get(out.transferPairId!).name).toBe('Rent share')
    updateTransaction(w.ctx, out.id, { name: 'Rent' })
    expect(w.get(out.transferPairId!).name).toBe('Rent')
    // Something else changed: the name stays.
    updateTransaction(w.ctx, out.id, { notes: 'half' })
    expect(w.get(out.transferPairId!).name).toBe('Rent')
  })

  it('is its own while it waits or goes outside the app, and never renames a bank’s row', async () => {
    const w = world()
    const arrived = w.bank(w.savings, '2026-09-20', 20_000)
    const out = await w.create({ accountId: w.chequing, amountMinor: -20_000, transferAccountId: w.savings, name: 'Saving' })
    expect(out).toMatchObject({ transferPairId: arrived, name: 'Saving' })
    expect(updateTransaction(w.ctx, out.id, { name: 'September saving' }).name).toBe('September saving')
    expect(w.get(arrived).name).toBeNull()
    // The bank's row has a name of its own, and gives it to the side entered here.
    updateTransaction(w.ctx, arrived, { name: 'From chequing' })
    expect(w.get(out.id).name).toBe('From chequing')
    const waits = await w.create({ accountId: w.chequing, amountMinor: -3_000, transferAccountId: w.savings, name: 'Waiting' })
    expect(waits).toMatchObject({ transferWaiting: true, name: 'Waiting' })
    const outside = await w.create({ accountId: w.chequing, amountMinor: -4_000, payee: 'Bob', categoryId: w.transfer, name: 'Loan' })
    expect(updateTransaction(w.ctx, outside.id, { name: 'Loan to Bob' })).toMatchObject({ payee: 'Bob', name: 'Loan to Bob' })
  })
})

describe('what a transfer with an account is called', () => {
  it('is its other account, each side its own way, while it has the app’s payee', async () => {
    const w = world()
    const out = await w.create({ accountId: w.chequing, amountMinor: -5_000, payee: 'Transfer', transferAccountId: w.cash })
    expect(out).toMatchObject({ payee: 'Transfer', payeeName: 'Transfer to Cash' })
    expect(w.get(out.transferPairId!)).toMatchObject({ payee: 'Transfer', payeeName: 'Transfer from Chequing' })
    // Turned round, each side says the other thing.
    expect(updateTransaction(w.ctx, out.id, { amountMinor: 5_000 }).payeeName).toBe('Transfer from Cash')
    expect(w.get(out.transferPairId!).payeeName).toBe('Transfer to Chequing')
    // Waiting for its other side, it's called by the account it names. A payee of its own stays, and so does one with no account.
    expect((await w.create({ accountId: w.chequing, amountMinor: -3_000, payee: 'Transfer', transferAccountId: w.savings })).payeeName).toBe('Transfer to Savings')
    expect((await w.create({ accountId: w.chequing, amountMinor: -6_000, payee: 'ATM', transferAccountId: w.cash })).payeeName).toBe('ATM')
    expect((await w.create({ accountId: w.chequing, amountMinor: -4_000, payee: 'Transfer', categoryId: w.transfer })).payeeName).toBe('Transfer')
  })
})

describe('swapping a transfer’s From and To', () => {
  it('turns both sides around when the other one was entered here, each keeping its fee and discount', async () => {
    const w = world()
    // $100.00 moves. Out: a $1.50 fee. In: a $2.00 fee and a $5.00 bonus.
    const out = await w.create({ accountId: w.chequing, amountMinor: -10_150, transferAccountId: w.cash, transferFeeMinor: 150, pairFeeMinor: 200, pairDiscountMinor: 500 })
    const pairId = out.transferPairId!
    // Swapped: this side receives $100.00 − $1.50, and $100.00 + $2.00 − $5.00 leaves the other.
    expect(updateTransaction(w.ctx, out.id, { amountMinor: 9_850, transferFeeMinor: 150, transferDiscountMinor: 0, pairFeeMinor: 200, pairDiscountMinor: 500 })).toMatchObject({
      amountMinor: 9_850,
      transferFeeMinor: 150,
      transferPairId: pairId,
      transferAccountId: w.cash,
      categoryId: w.transfer,
    })
    expect(w.get(pairId)).toMatchObject({ amountMinor: -9_700, transferFeeMinor: 200, transferDiscountMinor: 500, transferPairId: out.id, transferAccountId: w.chequing })
    // And back, by the amount alone.
    updateTransaction(w.ctx, out.id, { amountMinor: -10_150 })
    expect(w.get(pairId).amountMinor).toBe(10_300)
  })

  it('looks the other way for a waiting transfer, and adds the other side the other way for an expense made a transfer', async () => {
    const w = world()
    const waiting = await w.create({ accountId: w.chequing, amountMinor: -20_000, transferAccountId: w.savings })
    expect(updateTransaction(w.ctx, waiting.id, { amountMinor: 20_000, transferAccountId: w.savings })).toMatchObject({ transferWaiting: true, transferAccountId: w.savings })
    const left = w.bank(w.savings, '2026-09-21', -20_000)
    expect(matchTransactions(w.ctx).transfers).toBe(1)
    expect(w.get(waiting.id).transferPairId).toBe(left)
    // Bonded to the bank's side now, which went the way the bank says: no turning round.
    expect(() => updateTransaction(w.ctx, waiting.id, { amountMinor: -20_000 })).toThrow(/can’t go the other way/)
    expect(w.get(waiting.id).amountMinor).toBe(20_000)

    const spent = await w.create({ accountId: w.chequing, amountMinor: -5_000, payee: 'Shop', categoryId: categoryId(w.ctx, 'Groceries') })
    const now = updateTransaction(w.ctx, spent.id, { amountMinor: 5_000, transferAccountId: w.cash })
    expect(now).toMatchObject({ amountMinor: 5_000, categoryId: w.transfer })
    expect(w.get(now.transferPairId!)).toMatchObject({ accountId: w.cash, amountMinor: -5_000 })
  })
})

describe('choosing a transfer’s other side', () => {
  /** What the read offers, as ids with their marks. */
  const offered = (w: ReturnType<typeof world>, query: Record<string, unknown>) =>
    listTransferCandidates(w.ctx, transferCandidatesQuerySchema.parse({ date: '2026-09-20', ...query })).map((c) => ({ id: c.transaction.id, auto: c.auto, current: c.current }))
  const count = (w: ReturnType<typeof world>, table = 'transactions') => (w.storage.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n

  it('bonds the record the person picks, not the nearest, and it stays so after the matching', async () => {
    const w = world()
    // Two rows of $100.00 leaving chequing: an expense, and the transfer to cash two days later.
    const expense = w.bank(w.chequing, '2026-09-20', -10_000)
    const real = w.bank(w.chequing, '2026-09-22', -10_000)
    const asked = { accountId: w.chequing, ownAccountId: w.cash, amountMinor: 10_000, side: 'out' }
    expect(offered(w, asked)).toEqual([{ id: expense, auto: true, current: false }, { id: real, auto: false, current: false }])
    const into = await w.create({ accountId: w.cash, amountMinor: 10_000, transferAccountId: w.chequing })
    expect(into.transferPairId).toBe(expense)
    expect(offered(w, { ...asked, exceptId: into.id })).toEqual([{ id: expense, auto: true, current: true }, { id: real, auto: false, current: false }])

    expect(updateTransaction(w.ctx, into.id, { transferPairId: real })).toMatchObject({ transferPairId: real, transferAccountId: w.chequing, categoryId: w.transfer })
    expect(w.get(real)).toMatchObject({ transferPairId: into.id, transferAccountId: w.cash, categoryId: w.transfer, origin: 'sync' })
    // The bank's row it had stays, no longer bonded.
    expect(w.get(expense)).toMatchObject({ transferPairId: null, transferAccountId: null, amountMinor: -10_000 })
    expect(matchTransactions(w.ctx).transfers).toBe(0)
    expect(w.get(into.id).transferPairId).toBe(real)
    expect(w.get(expense).transferPairId).toBeNull()
    // Chosen again, nothing changes.
    expect(updateTransaction(w.ctx, into.id, { transferPairId: real }).transferPairId).toBe(real)
  })

  it('refuses a record that isn’t a candidate, and changes nothing', async () => {
    const w = world()
    const fits = w.bank(w.savings, '2026-09-21', 20_000)
    const out = await w.create({ accountId: w.chequing, amountMinor: -20_000, transferAccountId: w.savings })
    const refused = (pairId: number, extra: Record<string, unknown> = {}) => {
      expect(() => updateTransaction(w.ctx, out.id, { transferPairId: pairId, notes: 'changed', ...extra })).toThrow('can’t be this transfer’s other side')
      expect(w.get(out.id)).toMatchObject({ transferPairId: fits, notes: null })
      expect(w.get(fits).transferPairId).toBe(out.id)
    }
    refused(w.bank(w.savings, '2026-09-21', 20_001))
    refused(w.bank(w.savings, '2026-09-21', -20_000))
    refused(w.bank(w.savings, '2026-10-22', 20_000))
    refused(w.bank(w.chequing, '2026-09-21', 20_000))
    refused(999_999)
    const deleted = w.bank(w.savings, '2026-09-21', 20_000)
    deleteTransaction(w.ctx, deleted)
    refused(deleted)
    const split = w.bank(w.savings, '2026-09-21', 20_000)
    setParts(w.ctx, split, [{ categoryId: null, amountMinor: 10_000 }, { categoryId: categoryId(w.ctx, 'Salary'), amountMinor: 10_000 }])
    refused(split)
    const refund = w.bank(w.savings, '2026-09-21', 20_000)
    setLinks(w.ctx, refund, [{ transactionId: w.bank(w.savings, '2026-09-19', -20_000), amountMinor: 20_000, kind: 'refund' }])
    refused(refund)
    // Another transfer's side, and one waiting for another account.
    const other = await w.create({ accountId: w.cash, amountMinor: -20_000, transferAccountId: w.savings, transferNew: true })
    expect(other.transferWaiting).toBe(true)
    const taken = w.bank(w.savings, '2026-09-20', 20_000)
    expect(updateTransaction(w.ctx, other.id, { transferPairId: taken }).transferPairId).toBe(taken)
    refused(taken)
    refused((await w.create({ accountId: w.savings, amountMinor: 20_000, transferAccountId: w.card, transferNew: true })).id)

    const free = w.bank(w.savings, '2026-09-23', 20_000)
    expect(() => updateTransaction(w.ctx, out.id, { transferPairId: free, transferAccountId: w.cash })).toThrow('That record is in another account')
    expect(() => updateTransaction(w.ctx, out.id, { transferPairId: free, transferAccountId: null })).toThrow('has no other side to choose')
    expect(() => updateTransaction(w.ctx, out.id, { transferPairId: free, transferNew: true, transferAccountId: w.savings })).toThrow('not both')
    expect(() => updateTransaction(w.ctx, out.id, { transferNew: true })).toThrow('Say which account')
    expect(() => updateTransaction(w.ctx, out.id, { transferPairId: free, categoryId: categoryId(w.ctx, 'Groceries') })).toThrow('left out of totals')
    expect(w.get(out.id).transferPairId).toBe(fits)

    // A new one that's refused isn't added.
    const before = count(w)
    await expect(w.create({ accountId: w.chequing, amountMinor: -20_001, transferPairId: free })).rejects.toThrow('can’t be this transfer’s other side')
    await expect(w.create({ accountId: w.chequing, amountMinor: -20_000, transferPairId: free, transferAccountId: w.cash })).rejects.toThrow('That record is in another account')
    await expect(w.create({ accountId: w.chequing, amountMinor: -20_000, transferPairId: free, transferNew: true })).rejects.toThrow('not both')
    await expect(w.create({ accountId: w.chequing, amountMinor: -20_000, transferNew: true })).rejects.toThrow('Say which account')
    expect(count(w)).toBe(before)
    // 31 days away is as far as a choice goes.
    expect((await w.create({ accountId: w.chequing, date: '2026-10-24', amountMinor: -20_000, transferPairId: free })).transferPairId).toBe(free)
  })

  it('deletes the other side it had when that one was entered here', async () => {
    const w = world()
    const out = await w.create({ accountId: w.chequing, amountMinor: -5_000, transferAccountId: w.cash })
    const added = out.transferPairId!
    const deposit = addTx(w.ctx, w.cash, '2026-09-21', 5_000, 'Deposit')
    expect(offered(w, { accountId: w.cash, ownAccountId: w.chequing, amountMinor: 5_000, side: 'in', exceptId: out.id }).map((c) => c.id)).toEqual([added, deposit])
    expect(updateTransaction(w.ctx, out.id, { transferPairId: deposit, transferAccountId: w.cash }).transferPairId).toBe(deposit)
    expect(w.ctx.q.pluck('SELECT deleted_at IS NOT NULL FROM transactions WHERE ledger_id = @ledger AND id = ?', added)).toBe(1)
    expect(w.get(deposit)).toMatchObject({ transferPairId: out.id, payee: 'Deposit', categoryId: w.transfer })
  })

  it('always offers the other side it has, whatever amount, side or date is typed', async () => {
    const w = world()
    const out = await w.create({ accountId: w.chequing, amountMinor: -10_000, transferAccountId: w.cash })
    const added = out.transferPairId!
    const deposit = addTx(w.ctx, w.cash, '2026-09-21', 12_000, 'Deposit')
    const asked = { accountId: w.cash, ownAccountId: w.chequing, exceptId: out.id }
    expect(offered(w, { ...asked, amountMinor: 12_000, side: 'in' })).toEqual([{ id: added, auto: true, current: true }, { id: deposit, auto: false, current: false }])
    expect(offered(w, { ...asked, amountMinor: 10_000, side: 'out', date: '2027-01-01' })).toEqual([{ id: added, auto: false, current: true }])
    // Not for another transaction.
    expect(offered(w, { accountId: w.cash, ownAccountId: w.chequing, amountMinor: 10_000, side: 'in' })).toEqual([])
    // Naming it with another account than its own is refused, and nothing changes.
    expect(() => updateTransaction(w.ctx, out.id, { transferPairId: added, transferAccountId: w.card })).toThrow('That record is in another account')
    expect(updateTransaction(w.ctx, out.id, { transferPairId: added, transferAccountId: w.cash, amountMinor: -12_000 }).transferPairId).toBe(added)
    expect(w.get(added)).toMatchObject({ amountMinor: 12_000, transferPairId: out.id })
  })

  it('takes a pair once said not to be a transfer', async () => {
    const w = world()
    const arrived = w.bank(w.savings, '2026-09-21', 20_000)
    const out = await w.create({ accountId: w.chequing, amountMinor: -20_000, transferAccountId: w.savings })
    updateTransaction(w.ctx, out.id, { transferPairId: null })
    expect(count(w, 'transfer_rejections')).toBe(1)
    // It names no account now, and naming savings again forgets what was said: the app would pick it.
    expect(offered(w, { accountId: w.savings, ownAccountId: w.chequing, amountMinor: 20_000, side: 'in', exceptId: out.id })).toEqual([{ id: arrived, auto: true, current: false }])
    expect(updateTransaction(w.ctx, out.id, { transferPairId: arrived })).toMatchObject({ transferPairId: arrived, transferAccountId: w.savings })
    expect(count(w, 'transfer_rejections')).toBe(0)
  })

  it('takes a record filed as an expense, which takes the transfer category', async () => {
    const w = world()
    const filed = w.bank(w.chequing, '2026-09-10', -10_000, 'Groceries')
    expect(offered(w, { accountId: w.chequing, ownAccountId: w.cash, amountMinor: 10_000, side: 'out' })).toEqual([{ id: filed, auto: false, current: false }])
    // The account is the record's when left out.
    const into = await w.create({ accountId: w.cash, amountMinor: 10_000, transferPairId: filed })
    expect(into).toMatchObject({ transferPairId: filed, transferAccountId: w.chequing, categoryId: w.transfer })
    expect(w.get(filed)).toMatchObject({ transferPairId: into.id, categoryId: w.transfer, categorySource: 'user' })
    expect(count(w)).toBe(2)
  })

  it('with none of them, remembers each as not its other side, then waits or adds the record', async () => {
    const w = world()
    // Savings syncs with a bank: it waits, and the matching leaves the row that's there alone.
    const there = w.bank(w.savings, '2026-09-21', 20_000)
    const out = await w.create({ accountId: w.chequing, amountMinor: -20_000, transferAccountId: w.savings, transferNew: true })
    expect(out).toMatchObject({ transferPairId: null, transferWaiting: true })
    expect(count(w, 'transfer_rejections')).toBe(1)
    expect(matchTransactions(w.ctx).transfers).toBe(0)
    expect(offered(w, { accountId: w.savings, ownAccountId: w.chequing, amountMinor: 20_000, side: 'in', exceptId: out.id })).toEqual([{ id: there, auto: false, current: false }])
    // Naming the account it waits for again, with no choice, still passes it over, as `auto` says.
    expect(updateTransaction(w.ctx, out.id, { transferAccountId: w.savings })).toMatchObject({ transferPairId: null, transferWaiting: true })
    const arrives = w.bank(w.savings, '2026-09-22', 20_000)
    expect(matchTransactions(w.ctx).transfers).toBe(1)
    expect(w.get(out.id).transferPairId).toBe(arrives)
    // Bonded with a bank's row: none of them lets it go, and it waits again.
    expect(updateTransaction(w.ctx, out.id, { transferAccountId: w.savings, transferNew: true })).toMatchObject({ transferPairId: null, transferWaiting: true })
    expect(w.get(arrives).transferPairId).toBeNull()
    expect(matchTransactions(w.ctx).transfers).toBe(0)

    // Cash doesn't: the record is added beside the one that's there.
    const deposit = addTx(w.ctx, w.cash, '2026-09-20', 5_000, 'Deposit')
    const toCash = await w.create({ accountId: w.chequing, amountMinor: -5_000, transferAccountId: w.cash, transferNew: true })
    expect(toCash.transferPairId).not.toBeNull()
    expect(toCash.transferPairId).not.toBe(deposit)
    expect(w.get(deposit).transferPairId).toBeNull()
    // Its other side was entered here: asking again keeps it.
    expect(updateTransaction(w.ctx, toCash.id, { transferAccountId: w.cash, transferNew: true }).transferPairId).toBe(toCash.transferPairId)
  })

  it('counts the fee and discount typed for the other side, and gives them to the chosen record', async () => {
    const w = world()
    const arrived = w.bank(w.savings, '2026-09-20', 9_900)
    const asked = { accountId: w.savings, ownAccountId: w.chequing, amountMinor: 10_000, side: 'in' }
    expect(offered(w, asked)).toEqual([])
    expect(offered(w, { ...asked, feeMinor: 100 })).toEqual([{ id: arrived, auto: true, current: false }])
    await expect(w.create({ accountId: w.chequing, amountMinor: -10_000, transferPairId: arrived })).rejects.toThrow('can’t be this transfer’s other side')
    const out = await w.create({ accountId: w.chequing, amountMinor: -10_000, transferPairId: arrived, pairFeeMinor: 100 })
    expect(out.transferPairId).toBe(arrived)
    expect(w.get(arrived)).toMatchObject({ amountMinor: 9_900, transferFeeMinor: 100, transferDiscountMinor: 0 })
  })

  it('never offers or takes another ledger’s record', async () => {
    const w = world()
    const family = testLedger(w.storage)
    const account = makeAccount(family, 'Savings', 'savings')
    const theirs = addTx(family, account, '2026-09-20', 10_000, 'TRANSFER', { origin: 'sync' })
    expect(offered(w, { accountId: account, amountMinor: 10_000, side: 'in' })).toEqual([])
    await expect(w.create({ accountId: w.chequing, amountMinor: -10_000, transferPairId: theirs })).rejects.toThrow('can’t be this transfer’s other side')
    const out = await w.create({ accountId: w.chequing, amountMinor: -10_000, transferAccountId: w.cash })
    expect(() => updateTransaction(w.ctx, out.id, { transferPairId: theirs })).toThrow('can’t be this transfer’s other side')
    expect(getTransaction(family, theirs)).toMatchObject({ transferPairId: null, transferAccountId: null, categoryId: null })
    expect(count(w)).toBe(3)
  })
})
