import { describe, expect, it } from 'vitest'
import { recurringCreateSchema, transactionCreateSchema, transferCandidatesQuerySchema } from '@chipmunk/shared'
import { categoryId, fileLegacy, makeAccount, testLedger, testStorage } from '../test/helpers'
import { addTx } from '../test/transaction-twins'
import { deleteAccount } from './accounts'
import { applyRemoteTransactions } from './bank/apply'
import { setCategoryEnabled } from './categories'
import { setParts } from './category-splits'
import { setLinks } from './links'
import { matchTransactions } from './matching'
import { addPayment, createRecurring, getRecurring, updateRecurring } from './recurring'
import { periodSummary } from './reports'
import { bulkUpdate, createTransaction, deleteTransaction, getTransaction, listTransferCandidates, purgeDeleted, restoreTransaction, updateTransaction } from './transactions'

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

/** Each record's "linked" note (transfer_linked): 1 on both sides of a pair made of two records that were both there. */
const linked = (w: ReturnType<typeof world>, ...ids: number[]) =>
  ids.map((id) => w.ctx.q.pluck<number>('SELECT transfer_linked FROM transactions WHERE ledger_id = @ledger AND id = ?', id))
const count = (w: ReturnType<typeof world>, table = 'transactions') => (w.storage.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n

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
    // A waiting transfer is one already: no part of spending, not split, not linked. A recurring item can have it.
    expect(periodSummary(w.ctx, '2026-09-01', '2026-09-30').spentMinor).toBe(0)
    expect(() => setParts(w.ctx, out.id, [{ categoryId: null, amountMinor: -10_000 }, { categoryId: w.transfer, amountMinor: -10_000 }])).toThrow('A transfer can’t be split into categories.')
    const item = createRecurring(w.ctx, recurringCreateSchema.parse({ name: 'Saving', payee: 'To savings', expectedAmountMinor: -20_000, cadence: 'monthly', anchorDate: '2026-09-20' }))
    // A new item for its payee takes it by itself, as it takes any record. Taken off and added by hand, it's its payment again.
    expect(item).toMatchObject({ occurrences: 1, transfer: true })
    expect(updateTransaction(w.ctx, out.id, { recurringItemId: null })).toMatchObject({ recurringItemId: null, transferWaiting: true, categoryId: w.transfer })
    expect(addPayment(w.ctx, item.id, out.id)).toMatchObject({ occurrences: 1, transfer: true })
    expect(w.get(out.id)).toMatchObject({ recurringItemId: item.id, transferWaiting: true, categoryId: w.transfer })
    expect(periodSummary(w.ctx, '2026-09-01', '2026-09-30').spentMinor).toBe(0)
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
    expect(out).toMatchObject({ transferWaiting: false, transferAccountId: w.cash, transferMatched: false, transferPairAdded: true, notes: 'for the trip' })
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
    // A transfer is with an account: a transfer category alone makes none, with a fee or without.
    await expect(w.create({ accountId: w.chequing, amountMinor: -10_100, transferFeeMinor: 100, categoryId: w.transfer })).rejects.toThrow('A transfer category is for a transfer. Make this a transfer with its other account')
    await expect(w.create({ accountId: w.chequing, amountMinor: -10_100, transferFeeMinor: 100 })).rejects.toThrow('Only a transfer has a fee or a discount.')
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

  it('with one side from a bank: that side’s amount is fixed, the hand-entered side’s can change, and the two must balance', async () => {
    const w = world()
    const arrived = w.bank(w.savings, '2026-09-21', 20_000)
    const out = await w.create({ accountId: w.chequing, amountMinor: -20_000, transferAccountId: w.savings })
    // Two records that were both there, linked: a matched transfer.
    expect(out).toMatchObject({ transferPairId: arrived, transferMatched: true, transferEntered: false, transferPairAdded: false })
    expect(linked(w, out.id, arrived)).toEqual([1, 1])
    // Each record keeps its own date, status and name.
    updateTransaction(w.ctx, out.id, { date: '2026-09-19', status: 'pending', name: 'Saving' })
    expect(w.get(arrived)).toMatchObject({ amountMinor: 20_000, date: '2026-09-21', status: 'cleared', name: null })
    updateTransaction(w.ctx, arrived, { date: '2026-09-22', name: 'From chequing' })
    expect(w.get(out.id)).toMatchObject({ date: '2026-09-19', name: 'Saving', amountMinor: -20_000 })
    // The bank's side's amount can't be changed by a request, and nothing else of the request is saved.
    expect(() => updateTransaction(w.ctx, arrived, { amountMinor: 21_000, notes: 'changed' })).toThrow(
      'The Savings side is from a bank or a file, so its amount can’t be changed. Change the Chequing side’s amount, or set a fee or a discount.',
    )
    expect(w.get(arrived)).toMatchObject({ amountMinor: 20_000, notes: null, correctedAt: null })
    // The hand-entered side's can, when the two still balance.
    expect(() => updateTransaction(w.ctx, out.id, { amountMinor: -25_000, notes: 'changed' })).toThrow(
      'The two sides are $50.00 apart: $250.00 leaves Chequing and $200.00 reaches Savings, with each side’s fee and discount counted.',
    )
    expect(w.get(out.id)).toMatchObject({ amountMinor: -20_000, notes: null })
    expect(updateTransaction(w.ctx, out.id, { amountMinor: -20_300, transferFeeMinor: 300 })).toMatchObject({ amountMinor: -20_300, transferFeeMinor: 300 })
    expect(() => updateTransaction(w.ctx, out.id, { transferFeeMinor: 0, amountMinor: -20_300 })).toThrow('The two sides are $3.00 apart')
    // A fee on the bank's side, set from either side: its total stays, and the hand-entered side follows when its amount isn't sent.
    updateTransaction(w.ctx, out.id, { pairFeeMinor: 500 })
    expect(w.get(arrived)).toMatchObject({ amountMinor: 20_000, transferFeeMinor: 500 })
    expect(w.get(out.id)).toMatchObject({ amountMinor: -20_800, transferFeeMinor: 300 })
    updateTransaction(w.ctx, arrived, { transferFeeMinor: 0, transferDiscountMinor: 1_000 })
    expect(w.get(arrived)).toMatchObject({ amountMinor: 20_000, transferFeeMinor: 0, transferDiscountMinor: 1_000 })
    expect(w.get(out.id).amountMinor).toBe(-19_300)
    // Its own fee alone: it follows the bank's side too.
    expect(updateTransaction(w.ctx, out.id, { transferFeeMinor: 0 }).amountMinor).toBe(-19_000)
    // The bank's side went the way the bank says.
    expect(() => updateTransaction(w.ctx, out.id, { amountMinor: 19_000 })).toThrow(/can’t go the other way/)
    // Nothing of the amounts touched: a pair a sync left unbalanced holds nothing up.
    w.ctx.q.run('UPDATE transactions SET amount_minor = 23_000 WHERE ledger_id = @ledger AND id = ?', arrived)
    expect(updateTransaction(w.ctx, out.id, { notes: 'still saved' }).notes).toBe('still saved')
    expect(updateTransaction(w.ctx, arrived, { categoryId: categoryId(w.ctx, 'Savings & investments') }).categoryId).toBe(categoryId(w.ctx, 'Savings & investments'))
    expect(() => updateTransaction(w.ctx, out.id, { transferDiscountMinor: 100, amountMinor: -19_000 })).toThrow('The two sides are $29.00 apart: $191.00 leaves Chequing and $220.00 reaches Savings')
  })

  it('with both sides from a bank: no amount can be changed, a fee or a discount can on either side, and they must balance', () => {
    const w = world()
    // $100.00 left chequing, and $98.50 reached savings.
    const out = w.bank(w.chequing, '2026-09-20', -10_000, 'Transfer')
    const into = w.bank(w.savings, '2026-09-21', 9_850, 'Transfer')
    w.ctx.q.run('UPDATE transactions SET transfer_fee_minor = 150 WHERE ledger_id = @ledger AND id = ?', into)
    expect(matchTransactions(w.ctx).transfers).toBe(1)
    expect(w.get(out)).toMatchObject({ transferPairId: into, transferMatched: true, transferEntered: false })
    expect(linked(w, out, into)).toEqual([1, 1])
    for (const id of [out, into]) {
      expect(() => updateTransaction(w.ctx, id, { amountMinor: id === out ? -9_850 : 10_000 })).toThrow(
        'Both sides of this transfer are from a bank or a file, so neither amount can be changed. Set a fee or a discount on a side instead.',
      )
    }
    expect(w.get(out).amountMinor).toBe(-10_000)
    expect(w.get(into).amountMinor).toBe(9_850)
    // The fee moved to the side that leaves: still balanced. Neither total follows.
    expect(() => updateTransaction(w.ctx, into, { transferFeeMinor: 0 })).toThrow('The two sides are $1.50 apart: $100.00 leaves Chequing and $98.50 reaches Savings')
    updateTransaction(w.ctx, into, { transferFeeMinor: 0, pairFeeMinor: 150 })
    expect(w.get(out)).toMatchObject({ amountMinor: -10_000, transferFeeMinor: 150 })
    expect(w.get(into)).toMatchObject({ amountMinor: 9_850, transferFeeMinor: 0 })
    updateTransaction(w.ctx, out, { transferFeeMinor: 200, transferDiscountMinor: 50 })
    expect(() => updateTransaction(w.ctx, out, { transferDiscountMinor: 0 })).toThrow('The two sides are $0.50 apart')
    expect(() => updateTransaction(w.ctx, out, { pairDiscountMinor: 10 })).toThrow('The two sides are $0.10 apart')
    // Dates, notes and the category are each record's to change. The category is the transfer's.
    updateTransaction(w.ctx, out, { date: '2026-09-19', notes: 'mine' })
    expect(w.get(into)).toMatchObject({ date: '2026-09-21', notes: null })
    // A sync left the two unbalanced. A save that sends the amount and the fees as they are (a form does) isn't held up. One that changes any is.
    w.ctx.q.run('UPDATE transactions SET amount_minor = 9_900 WHERE ledger_id = @ledger AND id = ?', into)
    const asItIs = { amountMinor: -10_000, transferFeeMinor: 200, transferDiscountMinor: 50, pairFeeMinor: 0, pairDiscountMinor: 0 }
    expect(updateTransaction(w.ctx, out, { ...asItIs, notes: 'saved' }).notes).toBe('saved')
    expect(() => updateTransaction(w.ctx, out, { ...asItIs, transferFeeMinor: 100 })).toThrow('The two sides are $0.50 apart')
    expect(() => updateTransaction(w.ctx, out, { ...asItIs, pairFeeMinor: 10 })).toThrow('The two sides are $0.60 apart')
  })

  it('keeps a bank side’s amount in the request that makes it a transfer or moves it to another account, and while it waits', () => {
    const w = world()
    const fixed = 'The Chequing side is from a bank or a file, so its amount can’t be changed. Set a fee or a discount instead.'
    const row = w.bank(w.chequing, '2026-09-20', -20_000)
    expect(() => updateTransaction(w.ctx, row, { transferAccountId: w.cash, amountMinor: -25_000 })).toThrow(fixed)
    expect(w.get(row)).toMatchObject({ amountMinor: -20_000, transferPairId: null, correctedAt: null })
    const made = updateTransaction(w.ctx, row, { transferAccountId: w.cash, amountMinor: -20_000 })
    expect(() => updateTransaction(w.ctx, row, { transferAccountId: w.card, amountMinor: -26_000 })).toThrow(fixed)
    expect(w.get(row)).toMatchObject({ amountMinor: -20_000, transferPairId: made.transferPairId })
    const other = w.bank(w.cash, '2026-09-20', 20_000)
    expect(() => updateTransaction(w.ctx, row, { transferPairId: other, amountMinor: -20_000 - 1 })).toThrow(fixed)
    // Waiting for its other side from the bank.
    const waiting = w.bank(w.chequing, '2026-09-21', -30_000)
    expect(updateTransaction(w.ctx, waiting, { transferAccountId: w.savings })).toMatchObject({ transferWaiting: true })
    expect(() => updateTransaction(w.ctx, waiting, { amountMinor: -31_000 })).toThrow(fixed)
    // No transfer any more after the request: its amount is corrected as any bank record's is.
    expect(updateTransaction(w.ctx, waiting, { transferAccountId: null, amountMinor: -31_000 })).toMatchObject({ amountMinor: -31_000, transferWaiting: false, categoryId: null })
  })

  it('ends when the bank removes its side: the other side is uncategorized again, or goes too when the app added it', () => {
    const w = world()
    const sent = (remoteId: string, amountMinor: number) => ({ remoteId, date: '2026-09-20', amountMinor, payee: 'DEPOSIT', description: 'DEPOSIT', pending: true, raw: {} })
    applyRemoteTransactions(w.ctx, w.storage.ctxOf, w.savings, [sent('s1', 20_000), sent('s2', 5_000)], { removed: [], floor: null }, 'plaid')
    const row = (id: number) =>
      w.ctx.q.get('SELECT deleted_at IS NOT NULL AS deleted, transfer_pair_id AS pair, transfer_account_id AS account, category_id AS category, transfer_fee_minor AS fee FROM transactions WHERE ledger_id = @ledger AND id = ?', id)
    const [s1, s2] = ['s1', 's2'].map((x) => w.ctx.q.pluck<number>('SELECT id FROM transactions WHERE ledger_id = @ledger AND external_id = ?', x)!)
    // One linked with a record that was there, with a fee. One with a record the app added in Cash.
    const there = w.bank(w.chequing, '2026-09-20', -20_100)
    expect(updateTransaction(w.ctx, there, { transferPairId: s1!, transferFeeMinor: 100 })).toMatchObject({ transferPairId: s1, categoryId: w.transfer })
    updateTransaction(w.ctx, s1!, { transferFeeMinor: 50, pairFeeMinor: 50 })
    const added = updateTransaction(w.ctx, s2!, { transferAccountId: w.cash }).transferPairId!
    expect(w.get(added)).toMatchObject({ origin: 'manual', transferEntered: false })

    const gone = { removed: [{ remoteId: 's1' }, { remoteId: 's2' }], floor: null }
    expect(applyRemoteTransactions(w.ctx, w.storage.ctxOf, w.savings, [], gone, 'plaid')).toMatchObject({ removed: 2 })
    const free = { pair: null, account: null, category: null, fee: 0 }
    expect(row(s1!)).toEqual({ deleted: 1, ...free })
    expect(row(there)).toEqual({ deleted: 0, ...free })
    expect(row(s2!)).toEqual({ deleted: 1, ...free })
    expect(row(added)).toEqual({ deleted: 1, ...free })
    // The record that stays is an expense again, and counts.
    expect(periodSummary(w.ctx, '2026-09-01', '2026-09-30').spentMinor).toBe(20_100)
  })

  it('keeps a hand-entered side that was there before the bank’s record, in a pair from before pairs said how they were made', async () => {
    const w = world()
    // As v0.5.0 left it: you entered your side in Cash, the bank's record came later and was bonded to it. No note on the pair (transfer_linked 0).
    const mine = (await w.create({ accountId: w.cash, amountMinor: -5_000 })).id
    applyRemoteTransactions(w.ctx, w.storage.ctxOf, w.savings, [{ remoteId: 's1', date: '2026-09-20', amountMinor: 5_000, payee: 'DEPOSIT', description: 'DEPOSIT', pending: true, raw: {} }], { removed: [], floor: null }, 'plaid')
    const banks = w.ctx.q.pluck<number>('SELECT id FROM transactions WHERE ledger_id = @ledger AND external_id = ?', 's1')!
    w.ctx.q.run("UPDATE transactions SET created_at = '2026-09-19T10:00:00.000Z' WHERE ledger_id = @ledger AND id = ?", mine)
    w.ctx.q.run("UPDATE transactions SET created_at = '2026-09-20T10:00:00.000Z' WHERE ledger_id = @ledger AND id = ?", banks)
    w.ctx.q.run('UPDATE transactions SET transfer_pair_id = ?, category_id = ?, transfer_linked = 0 WHERE ledger_id = @ledger AND id = ?', banks, w.transfer, mine)
    w.ctx.q.run('UPDATE transactions SET transfer_pair_id = ?, category_id = ?, transfer_linked = 0 WHERE ledger_id = @ledger AND id = ?', mine, w.transfer, banks)
    // Two records and a link, from either side: neither goes with the other.
    expect(w.get(banks)).toMatchObject({ transferPairAdded: false, transferEntered: false })
    expect(w.get(mine)).toMatchObject({ transferPairAdded: false, transferEntered: false })

    // The bank drops its record: yours stays, an expense again.
    expect(applyRemoteTransactions(w.ctx, w.storage.ctxOf, w.savings, [], { removed: [{ remoteId: 's1' }], floor: null }, 'plaid')).toMatchObject({ removed: 1 })
    expect(w.ctx.q.get('SELECT deleted_at IS NOT NULL AS deleted, transfer_pair_id AS pair FROM transactions WHERE ledger_id = @ledger AND id = ?', mine)).toEqual({ deleted: 0, pair: null })
  })

  it('unlinks: an entered transfer’s other side is deleted, a matched one’s records both stay with no category and are never linked again', async () => {
    const w = world()
    const groceries = categoryId(w.ctx, 'Groceries')
    // Entered: back to an expense, and the record the app added goes. It can be restored, as an income with no category.
    const out = await w.create({ accountId: w.chequing, amountMinor: -10_100, transferAccountId: w.cash, transferFeeMinor: 100 })
    const added = out.transferPairId!
    expect(out).toMatchObject({ transferEntered: true, transferMatched: false })
    expect(linked(w, out.id, added)).toEqual([0, 0])
    expect(updateTransaction(w.ctx, out.id, { categoryId: groceries })).toMatchObject({
      transferPairId: null,
      transferAccountId: null,
      transferWaiting: false,
      transferEntered: false,
      transferFeeMinor: 0,
      categoryId: groceries,
      amountMinor: -10_100,
    })
    expect(() => w.get(added)).toThrow('Transaction not found')
    expect(restoreTransaction(w.ctx, added)).toMatchObject({ transferPairId: null, transferAccountId: null, categoryId: null })
    // The other ways of saying it leave the edited side with no category: it can't keep a transfer category.
    for (const how of [{ transferPairId: null }, { transferAccountId: null }, { categoryId: null }]) {
      const made = await w.create({ accountId: w.chequing, amountMinor: -4_000, transferAccountId: w.cash })
      expect(updateTransaction(w.ctx, made.id, how)).toMatchObject({ transferPairId: null, transferAccountId: null, categoryId: null, categorySource: null })
      expect(() => w.get(made.transferPairId!)).toThrow('Transaction not found')
      expect(count(w, 'transfer_rejections')).toBe(0)
    }

    // Matched: the bank's record stays, both have no category, and the two are remembered as not a transfer.
    const arrived = w.bank(w.savings, '2026-09-21', 20_000)
    const sent = await w.create({ accountId: w.chequing, amountMinor: -20_100, transferAccountId: w.savings, transferFeeMinor: 100 })
    expect(sent.transferPairId).toBe(arrived)
    expect(updateTransaction(w.ctx, sent.id, { transferPairId: null })).toMatchObject({ transferPairId: null, transferAccountId: null, categoryId: null, transferFeeMinor: 0, amountMinor: -20_100 })
    expect(w.get(arrived)).toMatchObject({ transferPairId: null, transferAccountId: null, categoryId: null, categorySource: null, needsReview: false })
    expect(linked(w, sent.id, arrived)).toEqual([0, 0])
    // The pair, and the bank's record by itself (it's never marked as looking like a transfer afterwards).
    expect(count(w, 'transfer_rejections')).toBe(2)
    expect(matchTransactions(w.ctx).transfers).toBe(0)
    // Named again by you, the row that is there is its other side again: only the matching goes by what was said before.
    expect(updateTransaction(w.ctx, sent.id, { transferAccountId: w.savings, transferFeeMinor: 100 })).toMatchObject({ transferPairId: arrived, transferWaiting: false, categoryId: w.transfer })
    // `transferAccountId: null` says the same as `transferPairId: null`, and an expense category ends it with that category.
    expect(updateTransaction(w.ctx, sent.id, { transferAccountId: null })).toMatchObject({ transferPairId: null, transferAccountId: null, categoryId: null })
    expect(w.get(arrived)).toMatchObject({ transferPairId: null, categoryId: null })
    updateTransaction(w.ctx, sent.id, { transferAccountId: w.savings, transferFeeMinor: 100 })
    expect(updateTransaction(w.ctx, arrived, { categoryId: categoryId(w.ctx, 'Salary') })).toMatchObject({ transferPairId: null, categoryId: categoryId(w.ctx, 'Salary') })
    expect(w.get(sent.id)).toMatchObject({ transferPairId: null, transferAccountId: null, categoryId: null })

    // Matched, with a hand-entered side the app added for a bank's record: that one has no meaning alone, and goes.
    const charge = w.bank(w.chequing, '2026-09-12', -3_000)
    const toCash = updateTransaction(w.ctx, charge, { transferAccountId: w.cash })
    const cashSide = toCash.transferPairId!
    expect(toCash).toMatchObject({ transferMatched: true, transferEntered: false, transferPairAdded: true })
    expect(linked(w, charge, cashSide)).toEqual([0, 0])
    expect(updateTransaction(w.ctx, charge, { transferPairId: null })).toMatchObject({ transferPairId: null, categoryId: null })
    expect(() => w.get(cashSide)).toThrow('Transaction not found')
    // Unlinked from the added side itself: the edited record stays, and the bank's does too.
    const again = updateTransaction(w.ctx, charge, { transferAccountId: w.cash, transferNew: true }).transferPairId!
    expect(updateTransaction(w.ctx, again, { transferPairId: null })).toMatchObject({ transferPairId: null, categoryId: null })
    expect(w.get(charge)).toMatchObject({ transferPairId: null, categoryId: null })

    // To another account: the old other side the app added goes, and the new account gets the record, in the same category.
    const moved = await w.create({ accountId: w.chequing, amountMinor: -3_000, transferAccountId: w.cash, categoryId: categoryId(w.ctx, 'Savings & investments') })
    const first = moved.transferPairId!
    const now = updateTransaction(w.ctx, moved.id, { transferAccountId: w.card })
    expect(now).toMatchObject({ transferAccountId: w.card, transferWaiting: false, categoryId: categoryId(w.ctx, 'Savings & investments') })
    expect(now.transferPairId).not.toBe(first)
    expect(() => w.get(first)).toThrow('Transaction not found')
    expect(w.get(now.transferPairId!).categoryId).toBe(categoryId(w.ctx, 'Savings & investments'))
  })

  it('deletes and restores: an entered transfer as one thing, a matched transfer’s side alone', async () => {
    const w = world()
    const out = await w.create({ accountId: w.chequing, amountMinor: -6_000, transferAccountId: w.cash })
    deleteTransaction(w.ctx, out.id)
    expect(() => w.get(out.transferPairId!)).toThrow('Transaction not found')
    expect(restoreTransaction(w.ctx, out.transferPairId!)).toMatchObject({ transferPairId: out.id, transferEntered: true })
    expect(w.get(out.id)).toMatchObject({ transferPairId: out.transferPairId, categoryId: w.transfer })
    // From the other side too.
    deleteTransaction(w.ctx, out.transferPairId!)
    expect(() => w.get(out.id)).toThrow('Transaction not found')
    expect(restoreTransaction(w.ctx, out.id).transferPairId).toBe(out.transferPairId)

    // Matched, two records that were both there. The bank's side deleted: the other stays, unlinked, with no category.
    const arrived = w.bank(w.savings, '2026-09-21', 20_000)
    const sent = await w.create({ accountId: w.chequing, amountMinor: -20_000, transferAccountId: w.savings })
    expect(sent.transferPairId).toBe(arrived)
    deleteTransaction(w.ctx, arrived)
    expect(w.get(sent.id)).toMatchObject({ transferPairId: null, transferAccountId: null, categoryId: null })
    expect(linked(w, sent.id, arrived)).toEqual([0, 0])
    // Restored, it's a record of its own, and the matching leaves the two alone.
    expect(restoreTransaction(w.ctx, arrived)).toMatchObject({ transferPairId: null, transferAccountId: null, categoryId: null })
    expect(matchTransactions(w.ctx).transfers).toBe(0)
    // The hand-entered side deleted: the bank's stays the same way.
    updateTransaction(w.ctx, sent.id, { transferPairId: arrived })
    deleteTransaction(w.ctx, sent.id)
    expect(w.get(arrived)).toMatchObject({ transferPairId: null, transferAccountId: null, categoryId: null })
    expect(restoreTransaction(w.ctx, sent.id)).toMatchObject({ transferPairId: null, transferAccountId: null, categoryId: null })

    // Matched, with a side the app added for a bank's record: deleting the bank's takes it along, and both come back.
    const charge = w.bank(w.chequing, '2026-09-12', -3_000)
    const cashSide = updateTransaction(w.ctx, charge, { transferAccountId: w.cash }).transferPairId!
    deleteTransaction(w.ctx, charge)
    expect(() => w.get(cashSide)).toThrow('Transaction not found')
    expect(restoreTransaction(w.ctx, charge)).toMatchObject({ transferPairId: cashSide })
    // Deleting the added side leaves the bank's record, unlinked.
    deleteTransaction(w.ctx, cashSide)
    expect(w.get(charge)).toMatchObject({ transferPairId: null, transferAccountId: null, categoryId: null })

    // Two bank records: either goes alone.
    const left = w.bank(w.chequing, '2026-09-15', -30_000, 'Transfer')
    const came = w.bank(w.savings, '2026-09-15', 30_000, 'Transfer')
    expect(matchTransactions(w.ctx).transfers).toBe(1)
    deleteTransaction(w.ctx, left)
    expect(w.get(came)).toMatchObject({ transferPairId: null, categoryId: null })

    // One that waits is restored waiting, and bonds if its other side came meanwhile.
    const waiting = await w.create({ accountId: w.chequing, date: '2026-09-10', amountMinor: -7_000, transferAccountId: w.savings })
    deleteTransaction(w.ctx, waiting.id)
    const later = w.bank(w.savings, '2026-09-11', 7_000)
    expect(matchTransactions(w.ctx).transfers).toBe(0)
    expect(restoreTransaction(w.ctx, waiting.id)).toMatchObject({ transferPairId: later, transferWaiting: false })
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
    // No other account, said of what isn't a transfer: nothing changes.
    for (const how of [{ transferAccountId: null }, { transferPairId: null }]) {
      expect(updateTransaction(w.ctx, rent.id, how)).toMatchObject({ categoryId: groceries, recurringItemId: item.id, transferAccountId: null })
      expect(updateTransaction(w.ctx, back.id, how).links).toHaveLength(1)
    }

    const plain = await w.create({ accountId: w.chequing, amountMinor: -1_000, payee: 'Shop', categoryId: groceries })
    expect(() => updateTransaction(w.ctx, plain.id, { transferAccountId: w.chequing })).toThrow('Pick a different account to transfer to')
    expect(() => updateTransaction(w.ctx, plain.id, { transferAccountId: 9_999 })).toThrow('The transfer account does not exist')
    expect(() => updateTransaction(w.ctx, plain.id, { transferAccountId: w.cash, categoryId: categoryId(w.ctx, 'Fuel') })).toThrow('A transfer’s category is a transfer category, like Transfer.')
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
    expect(into.transferEntered).toBe(true)
    const sent = { remoteId: 's1', date: '2026-09-21', amountMinor: 20_000, payee: 'DEPOSIT', description: 'DEPOSIT', pending: false, raw: {} }
    expect(applyRemoteTransactions(w.ctx, w.storage.ctxOf, w.savings, [sent], { removed: [], floor: null }, 'plaid')).toMatchObject({ added: 0, adopted: 1 })
    // Adopted by the bank, the pair is a matched transfer by itself.
    expect(w.get(cashSide)).toMatchObject({ transferEntered: false, transferMatched: true })
    expect(() => updateTransaction(w.ctx, cashSide, { amountMinor: -25_000 })).toThrow('The two sides are $50.00 apart: $250.00 leaves Cash and $200.00 reaches Savings')
    expect(() => updateTransaction(w.ctx, into.id, { amountMinor: 25_000 })).toThrow('The Savings side is from a bank or a file')
    updateTransaction(w.ctx, cashSide, { date: '2026-09-18' })
    expect(w.get(into.id)).toMatchObject({ externalId: 's1', amountMinor: 20_000, date: '2026-09-21' })
    updateTransaction(w.ctx, cashSide, { categoryId: categoryId(w.ctx, 'Groceries') })
    expect(w.get(into.id)).toMatchObject({ externalId: 's1', transferPairId: null, categoryId: null })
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
    const legacy = (await w.create({ accountId: w.chequing, amountMinor: -700 })).id
    fileLegacy(w.ctx, legacy, 'Transfer')
    const groceries = categoryId(w.ctx, 'Groceries')
    bulkUpdate(w.ctx, { ids: [out.id, legacy], categoryId: groceries })
    expect(w.get(out.id)).toMatchObject({ transferPairId: out.transferPairId, categoryId: w.transfer })
    expect(w.get(out.transferPairId!).transferPairId).toBe(out.id)
    // A legacy row has no other side to lose: it's an expense, and takes the category.
    expect(w.get(legacy).categoryId).toBe(groceries)
    // Another transfer category is the transfer's: both sides take it.
    const payment = categoryId(w.ctx, 'Credit card payment')
    bulkUpdate(w.ctx, { ids: [out.id], categoryId: payment })
    expect(w.get(out.id)).toMatchObject({ transferPairId: out.transferPairId, categoryId: payment })
    expect(w.get(out.transferPairId!).categoryId).toBe(payment)
    // With one that has no other side among them, nothing changes for any.
    expect(() => bulkUpdate(w.ctx, { ids: [out.id, legacy], categoryId: w.transfer })).toThrow('A transfer category is for a transfer. Make this a transfer with its other account')
    expect(w.get(out.id).categoryId).toBe(payment)
    expect(w.get(legacy).categoryId).toBe(groceries)
  })

  it('needs a transfer category, so a waiting transfer never counts as spending', async () => {
    const w = world()
    for (const id of w.ctx.q.column<number>('SELECT id FROM ledger_categories WHERE ledger_id = @ledger AND exclude_from_totals = 1')) setCategoryEnabled(w.ctx, id, { enabled: false })
    await expect(w.create({ accountId: w.chequing, amountMinor: -5_100, categoryId: categoryId(w.ctx, 'Groceries'), transferAccountId: w.savings, transferFeeMinor: 100 })).rejects.toThrow(
      'Add a transfer category first, like Transfer.',
    )
    expect(periodSummary(w.ctx, '2026-09-01', '2026-09-30').spentMinor).toBe(0)
  })

  it('lets go of the account it names when that account is deleted', async () => {
    const w = world()
    const waiting = await w.create({ accountId: w.chequing, amountMinor: -7_000, transferAccountId: w.savings })
    const out = await w.create({ accountId: w.chequing, amountMinor: -6_100, transferAccountId: w.cash, transferFeeMinor: 100 })
    deleteAccount(w.ctx, w.storage.ctxOf, w.savings)
    deleteAccount(w.ctx, w.storage.ctxOf, w.cash)
    // No transfer any more: a fee is a transfer's, so it goes. Its total stays.
    for (const id of [waiting.id, out.id]) expect(w.get(id)).toMatchObject({ transferPairId: null, transferAccountId: null, transferWaiting: false, categoryId: w.transfer, transferFeeMinor: 0 })
    expect(w.get(out.id).amountMinor).toBe(-6_100)
  })

  it('loses its fee and discount when its other side is deleted for good', () => {
    const w = world()
    const out = w.bank(w.chequing, '2026-09-20', -10_000, 'Transfer')
    const into = w.bank(w.cash, '2026-09-20', 9_850, 'Transfer')
    w.ctx.q.run('UPDATE transactions SET transfer_fee_minor = 150 WHERE ledger_id = @ledger AND id = ?', out)
    expect(matchTransactions(w.ctx).transfers).toBe(1)
    // As a version before left it: one side in the trash, the two still bonded.
    w.ctx.q.run("UPDATE transactions SET deleted_at = '2026-01-01T00:00:00Z' WHERE ledger_id = @ledger AND id = ?", into)
    purgeDeleted(w.ctx)
    expect(w.get(out)).toMatchObject({ transferPairId: null, transferAccountId: null, transferFeeMinor: 0, amountMinor: -10_000 })
  })
})

describe('transfer categories are for transfers', () => {
  it('refuses one on a record with no other side, unless it has it already', async () => {
    const w = world()
    const refused = 'A transfer category is for a transfer. Make this a transfer with its other account, or with an account not in Chipmunk, or pick an expense or income category.'
    const payment = categoryId(w.ctx, 'Credit card payment')
    const plain = await w.create({ accountId: w.chequing, amountMinor: -1_000, payee: 'Shop', categoryId: categoryId(w.ctx, 'Groceries') })
    expect(() => updateTransaction(w.ctx, plain.id, { categoryId: w.transfer, notes: 'changed' })).toThrow(refused)
    expect(w.get(plain.id)).toMatchObject({ categoryId: categoryId(w.ctx, 'Groceries'), notes: null })
    // With the other side made by the same request, it's the transfer's category, on both sides.
    const made = updateTransaction(w.ctx, plain.id, { categoryId: payment, transferAccountId: w.cash })
    expect(made).toMatchObject({ categoryId: payment, transferEntered: true })
    expect(w.get(made.transferPairId!).categoryId).toBe(payment)
    // Ending the transfer and asking for a transfer category at once is refused, and nothing changes.
    for (const how of [{ transferPairId: null }, { transferAccountId: null }]) {
      expect(() => updateTransaction(w.ctx, plain.id, { ...how, categoryId: w.transfer })).toThrow(refused)
      expect(() => updateTransaction(w.ctx, plain.id, { ...how, categoryId: payment })).toThrow(refused)
    }
    expect(w.get(plain.id)).toMatchObject({ transferPairId: made.transferPairId, categoryId: payment })
    // A transfer always has a transfer category: it can't be left with none while it stays one.
    expect(() => updateTransaction(w.ctx, plain.id, { transferAccountId: w.cash, categoryId: null })).toThrow('A transfer’s category is a transfer category, like Transfer.')
    expect(w.get(plain.id).categoryId).toBe(payment)
    expect(w.get(made.transferPairId!).categoryId).toBe(payment)
    // No category sent with the request that makes one is the ledger's default.
    const shop = await w.create({ accountId: w.chequing, amountMinor: -1_500, payee: 'Shop', categoryId: categoryId(w.ctx, 'Groceries') })
    expect(updateTransaction(w.ctx, shop.id, { transferAccountId: w.cash, categoryId: null })).toMatchObject({ categoryId: w.transfer, transferEntered: true })

    // A legacy row (saved under a transfer category with no other side) is a transfer with an account not in Chipmunk. It keeps
    // its category through any save that doesn't change it, may take another transfer category, and nothing rewrites it.
    const legacy = (await w.create({ accountId: w.chequing, amountMinor: -10_100, payee: 'Bob' })).id
    fileLegacy(w.ctx, legacy, 'Transfer')
    expect(w.get(legacy)).toMatchObject({ categoryId: w.transfer, transferPairId: null, transferAccountId: null, transferWaiting: false, transferEntered: false, transferMatched: false })
    expect(periodSummary(w.ctx, '2026-09-01', '2026-09-30')).toMatchObject({ spentMinor: 0, excluded: { amountMinor: -10_100 } })
    for (const how of [{ notes: 'a loan' }, { categoryId: w.transfer }, { transferPairId: null }, { transferAccountId: null }, { amountMinor: -10_200 }]) {
      expect(updateTransaction(w.ctx, legacy, how)).toMatchObject({ categoryId: w.transfer, categorySource: 'user', transferPairId: null, transferAccountId: null })
    }
    expect(updateTransaction(w.ctx, legacy, { categoryId: payment })).toMatchObject({ categoryId: payment, transferOutside: true })
    expect(updateTransaction(w.ctx, legacy, { categoryId: w.transfer })).toMatchObject({ categoryId: w.transfer, transferOutside: true })
    // A fee is a transfer's: it has none, and can't be given one.
    expect(() => updateTransaction(w.ctx, legacy, { transferFeeMinor: 100 })).toThrow('Only a transfer has a fee or a discount.')
    // It leaves that state by another category, or by being linked: then its category is the transfer's.
    const savings = categoryId(w.ctx, 'Savings & investments')
    fileLegacy(w.ctx, legacy, 'Savings & investments')
    const linkedNow = updateTransaction(w.ctx, legacy, { transferAccountId: w.cash })
    expect(linkedNow).toMatchObject({ categoryId: savings, transferEntered: true })
    expect(w.get(linkedNow.transferPairId!).categoryId).toBe(savings)
    expect(updateTransaction(w.ctx, legacy, { categoryId: categoryId(w.ctx, 'Groceries') })).toMatchObject({ transferPairId: null, categoryId: categoryId(w.ctx, 'Groceries') })

    // A legacy row with a fee (a transfer with no other side could have one) keeps it through a save that leaves its category, and loses it with the category.
    const old = (await w.create({ accountId: w.chequing, amountMinor: -650, payee: 'Bob' })).id
    fileLegacy(w.ctx, old, 'Transfer')
    w.ctx.q.run('UPDATE transactions SET transfer_fee_minor = 150 WHERE ledger_id = @ledger AND id = ?', old)
    expect(updateTransaction(w.ctx, old, { notes: 'kept', amountMinor: -650 })).toMatchObject({ transferFeeMinor: 150, notes: 'kept' })
    expect(updateTransaction(w.ctx, old, { categoryId: categoryId(w.ctx, 'Groceries') })).toMatchObject({ transferFeeMinor: 0, amountMinor: -650 })
  })

  it('is no recurring item’s: refused on one, and an item that had one from before files nothing under it', () => {
    const w = world()
    const refused = 'A transfer category is for a transfer between two of your accounts. Pick an expense or income category for a recurring item.'
    const item = (category: number | null) =>
      recurringCreateSchema.parse({ name: 'Investing', payee: 'WS INVEST', expectedAmountMinor: -20_000, cadence: 'monthly', anchorDate: '2026-09-20', categoryId: category })
    expect(() => createRecurring(w.ctx, item(w.transfer))).toThrow(refused)
    const made = createRecurring(w.ctx, item(categoryId(w.ctx, 'Groceries')))
    expect(() => updateRecurring(w.ctx, made.id, { categoryId: w.transfer })).toThrow(refused)
    expect(getRecurring(w.ctx, made.id).categoryId).toBe(categoryId(w.ctx, 'Groceries'))
    // One from before: saved as it is, and its payments get no category from it.
    w.ctx.q.run('UPDATE recurring_items SET category_id = ? WHERE ledger_id = @ledger AND id = ?', w.transfer, made.id)
    expect(updateRecurring(w.ctx, made.id, { categoryId: w.transfer, name: 'Saving' })).toMatchObject({ name: 'Saving', categoryId: w.transfer })
    const payment = w.bank(w.chequing, '2026-09-20', -20_000)
    addPayment(w.ctx, made.id, payment)
    expect(w.get(payment)).toMatchObject({ recurringItemId: made.id, categoryId: null, transferPairId: null })
  })

  it('keeps both sides of a transfer in the same one, whichever side sets it and however the pair was made', async () => {
    const w = world()
    const payment = categoryId(w.ctx, 'Credit card payment')
    const savings = categoryId(w.ctx, 'Savings & investments')
    const both = (a: number, b: number) => [w.get(a).categoryId, w.get(b).categoryId]
    // Entered.
    const out = await w.create({ accountId: w.chequing, amountMinor: -5_000, transferAccountId: w.cash })
    updateTransaction(w.ctx, out.transferPairId!, { categoryId: savings })
    expect(both(out.id, out.transferPairId!)).toEqual([savings, savings])
    // One side from a bank, set from the bank's side.
    const arrived = w.bank(w.savings, '2026-09-21', 20_000)
    const sent = await w.create({ accountId: w.chequing, amountMinor: -20_000, transferAccountId: w.savings })
    expect(both(sent.id, arrived)).toEqual([w.transfer, w.transfer])
    expect(updateTransaction(w.ctx, arrived, { categoryId: savings })).toMatchObject({ transferPairId: sent.id, categoryId: savings })
    expect(both(sent.id, arrived)).toEqual([savings, savings])
    // Two bank records the matching linked, each in its own transfer category: either side sets the pair's.
    const left = w.bank(w.chequing, '2026-09-15', -30_000, 'Transfer')
    const came = w.bank(w.savings, '2026-09-15', 30_000, 'Savings & investments')
    expect(matchTransactions(w.ctx).transfers).toBe(1)
    updateTransaction(w.ctx, left, { categoryId: payment })
    expect(both(left, came)).toEqual([payment, payment])
    // A waiting transfer in a category you chose gives it to the record that arrives.
    const waiting = await w.create({ accountId: w.chequing, date: '2026-09-05', amountMinor: -7_000, transferAccountId: w.savings, categoryId: savings })
    expect(waiting).toMatchObject({ transferWaiting: true, categoryId: savings })
    const later = w.bank(w.savings, '2026-09-06', 7_000)
    expect(matchTransactions(w.ctx).transfers).toBe(1)
    expect(both(waiting.id, later)).toEqual([savings, savings])
    // A record chosen as the other side that was filed under a transfer category already gives it to a new transfer that has none.
    const filed = w.bank(w.chequing, '2026-09-02', -900, 'Savings & investments')
    const into = await w.create({ accountId: w.cash, date: '2026-09-02', amountMinor: 900, transferPairId: filed })
    expect(both(into.id, filed)).toEqual([savings, savings])
    expect(linked(w, into.id, filed)).toEqual([1, 1])
  })

  it('treats two hand-entered records that were linked as a matched transfer: both stay when it ends', async () => {
    const w = world()
    const deposit = addTx(w.ctx, w.cash, '2026-09-21', 5_000, 'Deposit')
    const out = await w.create({ accountId: w.chequing, amountMinor: -5_000, transferAccountId: w.cash })
    expect(out).toMatchObject({ transferPairId: deposit, transferEntered: false, transferMatched: true })
    expect(linked(w, out.id, deposit)).toEqual([1, 1])
    // Two records: a date is each one's own. A hand-entered side's amount follows the other's, so they balance.
    updateTransaction(w.ctx, out.id, { amountMinor: -6_000, date: '2026-09-19', payee: 'Cash out' })
    expect(w.get(deposit)).toMatchObject({ amountMinor: 6_000, date: '2026-09-21', payee: 'Deposit' })
    // Deleting one leaves the other, and so does unlinking.
    deleteTransaction(w.ctx, out.id)
    expect(w.get(deposit)).toMatchObject({ transferPairId: null, categoryId: null })
    restoreTransaction(w.ctx, out.id)
    updateTransaction(w.ctx, out.id, { transferPairId: deposit })
    expect(updateTransaction(w.ctx, out.id, { transferPairId: null }).transferPairId).toBeNull()
    expect(w.get(deposit)).toMatchObject({ transferPairId: null, categoryId: null })
    // Asked for none of the records there, the app adds one: an entered transfer.
    const fresh = updateTransaction(w.ctx, out.id, { transferAccountId: w.cash, transferNew: true })
    expect(fresh).toMatchObject({ transferEntered: true, transferMatched: false })
    expect(fresh.transferPairId).not.toBe(deposit)
    expect(linked(w, out.id, fresh.transferPairId!)).toEqual([0, 0])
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

  it('is each record’s own in a matched transfer, and while it waits', async () => {
    const w = world()
    const arrived = w.bank(w.savings, '2026-09-20', 20_000)
    const out = await w.create({ accountId: w.chequing, amountMinor: -20_000, transferAccountId: w.savings, name: 'Saving' })
    expect(out).toMatchObject({ transferPairId: arrived, name: 'Saving' })
    expect(updateTransaction(w.ctx, out.id, { name: 'September saving' }).name).toBe('September saving')
    expect(w.get(arrived).name).toBeNull()
    // The bank's row has a name of its own too.
    updateTransaction(w.ctx, arrived, { name: 'From chequing' })
    expect(w.get(out.id).name).toBe('September saving')
    const waits = await w.create({ accountId: w.chequing, amountMinor: -3_000, transferAccountId: w.savings, name: 'Waiting' })
    expect(waits).toMatchObject({ transferWaiting: true, name: 'Waiting' })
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
    expect((await w.create({ accountId: w.chequing, amountMinor: -4_000, payee: 'Transfer' })).payeeName).toBe('Transfer')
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
    expect(() => updateTransaction(w.ctx, out.id, { transferPairId: free, transferAccountId: null })).toThrow('Choose a record as the other side, or say it has no other account, not both.')
    expect(() => updateTransaction(w.ctx, out.id, { transferPairId: free, transferNew: true, transferAccountId: w.savings })).toThrow('not both')
    expect(() => updateTransaction(w.ctx, out.id, { transferNew: true })).toThrow('Say which account')
    expect(() => updateTransaction(w.ctx, out.id, { transferPairId: free, categoryId: categoryId(w.ctx, 'Groceries') })).toThrow('A transfer’s category is a transfer category')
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
    // The pair, and the bank's record by itself: no rule marks it as looking like a transfer either.
    expect(count(w, 'transfer_rejections')).toBe(2)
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

  it('with `near`, also offers the records with another amount, after the others and the closest first', async () => {
    const w = world()
    const list = (query: Record<string, unknown>) =>
      listTransferCandidates(w.ctx, transferCandidatesQuerySchema.parse({ date: '2026-09-20', ...query })).map((c) => ({ id: c.transaction.id, auto: c.auto, exact: c.exact }))
    const later = w.bank(w.savings, '2026-09-22', 10_000)
    const exact = w.bank(w.savings, '2026-09-21', 10_000)
    const far = w.bank(w.savings, '2026-09-20', 9_000)
    const close = w.bank(w.savings, '2026-09-25', 10_200)
    const closeToo = w.bank(w.savings, '2026-09-23', 9_800)
    // Never: the other direction, another month, another transfer's side, split.
    w.bank(w.savings, '2026-09-20', -9_900)
    w.bank(w.savings, '2026-10-22', 9_900)
    await w.create({ accountId: w.cash, amountMinor: -9_900, transferPairId: w.bank(w.savings, '2026-09-20', 9_900) })
    setParts(w.ctx, w.bank(w.savings, '2026-09-20', 9_950), [{ categoryId: null, amountMinor: 5_000 }, { categoryId: categoryId(w.ctx, 'Salary'), amountMinor: 4_950 }])
    const asked = { accountId: w.savings, ownAccountId: w.chequing, amountMinor: 10_000, side: 'in' }
    const exactOnes = [{ id: exact, auto: true, exact: true }, { id: later, auto: false, exact: true }]
    expect(list(asked)).toEqual(exactOnes)
    expect(list({ ...asked, near: 'false' })).toEqual(exactOnes)
    expect(list({ ...asked, near: 'true' })).toEqual([...exactOnes, { id: closeToo, auto: false, exact: false }, { id: close, auto: false, exact: false }, { id: far, auto: false, exact: false }])
    // With a fee typed for the other side, another one is exact. One with another amount is never the app's pick.
    expect(list({ ...asked, near: true, feeMinor: 200 }).slice(0, 2)).toEqual([{ id: closeToo, auto: true, exact: true }, { id: exact, auto: false, exact: false }])
    expect(list({ ...asked, near: true, amountMinor: 9_500 }).every((c) => !c.auto && !c.exact)).toBe(true)
    // 20 at most.
    for (let i = 0; i < 20; i++) w.bank(w.savings, '2026-09-20', 5_000 + i)
    expect(list({ ...asked, near: true })).toHaveLength(20)
  })

  it('takes a record with another amount once a fee or a discount makes up the difference, and both keep their totals', async () => {
    const w = world()
    const sides = (id: number) => {
      const t = w.get(id)
      return { amountMinor: t.amountMinor, fee: t.transferFeeMinor, discount: t.transferDiscountMinor, pair: t.transferPairId }
    }
    // The bank's record pays $100.00, the bank's record chosen receives $98.00: a $2.00 fee on the side that pays.
    const pays = w.bank(w.chequing, '2026-09-20', -10_000)
    const less = w.bank(w.savings, '2026-09-20', 9_800)
    expect(() => updateTransaction(w.ctx, pays, { transferPairId: less })).toThrow('can’t be this transfer’s other side')
    updateTransaction(w.ctx, pays, { transferAccountId: w.savings, transferPairId: less, transferFeeMinor: 200, transferDiscountMinor: 0 })
    expect(sides(pays)).toEqual({ amountMinor: -10_000, fee: 200, discount: 0, pair: less })
    expect(sides(less)).toEqual({ amountMinor: 9_800, fee: 0, discount: 0, pair: pays })
    // Chosen back: one of the same amount, and the fee the choice filled in is gone.
    const same = w.bank(w.savings, '2026-09-21', 10_000)
    updateTransaction(w.ctx, pays, { transferPairId: same, transferFeeMinor: 0 })
    expect(sides(pays)).toEqual({ amountMinor: -10_000, fee: 0, discount: 0, pair: same })
    expect(sides(less)).toEqual({ amountMinor: 9_800, fee: 0, discount: 0, pair: null })
    // It receives more: a discount on the side that pays.
    const pays2 = w.bank(w.chequing, '2026-09-20', -5_000)
    const more = w.bank(w.savings, '2026-09-20', 5_300)
    updateTransaction(w.ctx, pays2, { transferAccountId: w.savings, transferPairId: more, transferFeeMinor: 0, transferDiscountMinor: 300 })
    expect(sides(pays2)).toEqual({ amountMinor: -5_000, fee: 0, discount: 300, pair: more })
    expect(sides(more)).toEqual({ amountMinor: 5_300, fee: 0, discount: 0, pair: pays2 })

    // The open record receives: the fee or the discount is the chosen record's, the side that pays.
    const got = w.bank(w.savings, '2026-09-10', 7_000)
    const paidMore = w.bank(w.chequing, '2026-09-10', -7_150)
    updateTransaction(w.ctx, got, { transferAccountId: w.chequing, transferPairId: paidMore, pairFeeMinor: 150, pairDiscountMinor: 0 })
    expect(sides(got)).toEqual({ amountMinor: 7_000, fee: 0, discount: 0, pair: paidMore })
    expect(sides(paidMore)).toEqual({ amountMinor: -7_150, fee: 150, discount: 0, pair: got })
    const got2 = w.bank(w.savings, '2026-09-11', 6_000)
    const paidLess = w.bank(w.chequing, '2026-09-11', -5_900)
    updateTransaction(w.ctx, got2, { transferAccountId: w.chequing, transferPairId: paidLess, pairFeeMinor: 0, pairDiscountMinor: 100 })
    expect(sides(got2)).toEqual({ amountMinor: 6_000, fee: 0, discount: 0, pair: paidLess })
    expect(sides(paidLess)).toEqual({ amountMinor: -5_900, fee: 0, discount: 100, pair: got2 })

    // A new one entered by hand: $40.00 leaves, the record chosen receives $39.00.
    const arrived = w.bank(w.savings, '2026-09-15', 3_900)
    const before = count(w)
    const entered = await w.create({ accountId: w.cash, date: '2026-09-15', amountMinor: -4_000, transferAccountId: w.savings, transferPairId: arrived, transferFeeMinor: 100, transferDiscountMinor: 0 })
    expect(sides(entered.id)).toEqual({ amountMinor: -4_000, fee: 100, discount: 0, pair: arrived })
    expect(sides(arrived)).toEqual({ amountMinor: 3_900, fee: 0, discount: 0, pair: entered.id })
    expect(count(w)).toBe(before + 1)
  })

  it('offers and takes another ledger’s record only with that ledger’s context (cross-ledger-transfers.test.ts)', async () => {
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

describe('a transfer between accounts in two currencies is at face value', () => {
  /** The world with Savings (synced) and Cash in US dollars. */
  function twoCurrencies() {
    const w = world()
    w.ctx.q.run("UPDATE accounts SET currency = 'USD' WHERE ledger_id = @ledger AND id IN (?, ?)", w.savings, w.cash)
    return w
  }

  it('offers a record in the other currency, marked as the one the app would pick', () => {
    const w = twoCurrencies()
    const arrived = w.bank(w.cash, '2026-09-21', 10_000)
    expect(w.get(arrived).currency).toBe('USD')
    const found = listTransferCandidates(w.ctx, transferCandidatesQuerySchema.parse({ date: '2026-09-20', accountId: w.cash, ownAccountId: w.chequing, amountMinor: 10_000, side: 'in' }))
    expect(found.map((c) => ({ id: c.transaction.id, auto: c.auto }))).toEqual([{ id: arrived, auto: true }])
  })

  it('bonds with the matching record there, and waits for it when that account syncs with a bank', async () => {
    const w = twoCurrencies()
    const waiting = await w.create({ accountId: w.chequing, amountMinor: -20_000, transferAccountId: w.savings })
    expect(waiting).toMatchObject({ transferPairId: null, transferWaiting: true })
    const arrived = w.bank(w.cash, '2026-09-21', 10_000)
    const out = await w.create({ accountId: w.chequing, amountMinor: -10_000, transferAccountId: w.cash })
    expect(out).toMatchObject({ transferPairId: arrived, transferMatched: true, currency: 'CAD' })
    expect(w.get(arrived)).toMatchObject({ transferPairId: out.id, amountMinor: 10_000, currency: 'USD' })
    expect(count(w)).toBe(3)
  })

  it('takes a fee, and the other side’s number follows', async () => {
    const w = twoCurrencies()
    const out = await w.create({ accountId: w.chequing, amountMinor: -10_000, transferAccountId: w.cash, pairFeeMinor: 100 })
    expect(w.get(out.transferPairId!)).toMatchObject({ amountMinor: 9_900, transferFeeMinor: 100, currency: 'USD' })
    expect(updateTransaction(w.ctx, out.id, { transferFeeMinor: 200 })).toMatchObject({ amountMinor: -10_000, transferFeeMinor: 200 })
    expect(w.get(out.transferPairId!)).toMatchObject({ amountMinor: 9_700, transferFeeMinor: 100 })
  })

  it('refuses two sides that don’t balance', async () => {
    const w = twoCurrencies()
    const out = w.bank(w.chequing, '2026-09-20', -10_000)
    const into = w.bank(w.cash, '2026-09-20', 10_000)
    expect(updateTransaction(w.ctx, out, { transferAccountId: w.cash }).transferPairId).toBe(into)
    expect(() => updateTransaction(w.ctx, out, { pairFeeMinor: 100 })).toThrow('The two sides are $1.00 apart: $100.00 leaves Chequing and US$101.00 reaches Cash')
  })

  it('links two bank rows that look like a transfer', () => {
    const w = twoCurrencies()
    const out = w.bank(w.chequing, '2026-09-20', -30_000, 'Transfer')
    const into = w.bank(w.cash, '2026-09-21', 30_000, 'Transfer')
    expect(matchTransactions(w.ctx).transfers).toBe(1)
    expect(w.get(out)).toMatchObject({ transferPairId: into, transferAccountId: w.cash })
  })
})
