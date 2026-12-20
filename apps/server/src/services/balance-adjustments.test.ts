import type { HTTPException } from 'hono/http-exception'
import { describe, expect, it } from 'vitest'
import { bulkUpdateSchema, filterSchema, recurringCreateSchema, transactionCreateSchema, transactionQuerySchema, transferCandidatesQuerySchema } from '@chipmunk/shared'
import { createApp } from '../app'
import { categoryId, makeAccount, testStorage } from '../test/helpers'
import { sharedWorld, TESTER } from '../test/shared-accounts'
import { addTx } from '../test/transaction-twins'
import { accountHistory, getAccount, listSnapshots, setBalance, updateBalance } from './accounts'
import { setParts } from './category-splits'
import type { AppContext } from './context'
import { payeesWaiting } from './import'
import { setLinks, setLinksTogether } from './links'
import { matchTransactions } from './matching'
import { moveTransactions } from './moves'
import { searchPayees, setPayeeChoice } from './payees'
import { addPayment, createRecurring, detectRecurring, listRecurring } from './recurring'
import { byCategory, incomeVsExpense, monthSummary, netWorth, periodSummary } from './reports'
import { setSharing } from './sharing'
import { setSplit } from './splits'
import {
  bulkUpdate,
  createTransaction,
  deleteTransaction,
  getTransaction,
  linkCandidates,
  listTransactions,
  listTransferCandidates,
  recurringPaymentCandidates,
  restoreTransaction,
  updateTransaction,
} from './transactions'

/**
 * Balance adjustments (.claude/plans/balance-adjustments.md): on an account with no bank link that
 * isn't shared, Update balance adds a record for the difference. It has no category, is never
 * counted, and nothing picks it.
 */

const ONLY = 'A balance adjustment only has a date, an amount, a name, notes and tags.'
const ADJUSTMENT = { adjustment: true, categoryId: null, counting: 'exclude', notCounted: true, counted: false, needsReview: false, transferHint: false, origin: 'manual', status: 'cleared', payee: 'Balance adjustment', name: null }

const status = async (fn: () => unknown) => {
  try {
    await fn()
  } catch (err) {
    return [(err as HTTPException).status, (err as Error).message]
  }
  return [200, '']
}

/** One ledger with a cash account that opened at $100.00, a chequing account and Groceries. Today is 2026-09-25. */
function ledger() {
  const storage = testStorage({ now: '2026-09-25T12:00:00Z' })
  const ctx = storage.registry.defaultContext()
  const cash = makeAccount(ctx, 'Cash', 'cash', 10_000)
  const chequing = makeAccount(ctx, 'Chequing')
  const groceries = categoryId(ctx, 'Groceries')
  /** Update balance, and the adjustment it added. */
  const adjust = (balanceMinor: number, date = '2026-09-20', accountId = cash) => {
    updateBalance(ctx, accountId, { date, balanceMinor })
    return ctx.q.pluck<number>('SELECT max(id) FROM transactions WHERE ledger_id = @ledger AND adjustment = 1 AND account_id = ?', accountId)!
  }
  const adjustments = () => ctx.q.all<{ date: string; amount: number }>('SELECT date, amount_minor AS amount FROM transactions WHERE ledger_id = @ledger AND adjustment = 1 ORDER BY id')
  return { storage, ctx, cash, chequing, groceries, adjust, adjustments }
}

describe('Update balance on an account that isn’t shared', () => {
  it('adds a balance adjustment for the difference from the balance at the end of that day', () => {
    const { ctx, cash, adjustments } = ledger()
    addTx(ctx, cash, '2026-09-10', -2_500, 'Market')
    addTx(ctx, cash, '2026-09-22', -1_000, 'Later')
    const { account, adjustedMinor } = updateBalance(ctx, cash, { date: '2026-09-20', balanceMinor: 12_000 })
    // $75.00 at the end of the 20th, so $45.00 is added, and the record of the 22nd still comes off.
    expect(adjustedMinor).toBe(4_500)
    expect(account).toMatchObject({ balanceMinor: 11_000, balanceAsOf: null, monthMinor: -3_500 })
    expect(adjustments()).toEqual([{ date: '2026-09-20', amount: 4_500 }])
    const id = ctx.q.pluck<number>('SELECT id FROM transactions WHERE ledger_id = @ledger AND adjustment = 1')!
    expect(getTransaction(ctx, id)).toMatchObject({ ...ADJUSTMENT, accountId: cash, date: '2026-09-20', amountMinor: 4_500, currency: account.currency })
    expect(listSnapshots(ctx, cash)).toEqual([])
    // A lower balance is a negative one, and no difference adds nothing.
    expect(updateBalance(ctx, cash, { date: '2026-09-21', balanceMinor: 11_500 }).adjustedMinor).toBe(-500)
    expect(updateBalance(ctx, cash, { date: '2026-09-21', balanceMinor: 11_500 }).adjustedMinor).toBe(0)
    expect(adjustments()).toHaveLength(2)
    expect(getAccount(ctx, cash).balanceMinor).toBe(10_500)
  })

  it('deletes a balance recorded on that day, and leaves the ones recorded on other days to rule their days', () => {
    const { ctx, cash, adjustments } = ledger()
    setBalance(ctx, cash, { date: '2026-09-05', balanceMinor: 8_000 })
    setBalance(ctx, cash, { date: '2026-09-20', balanceMinor: 9_000 })
    setBalance(ctx, cash, { date: '2026-09-24', balanceMinor: 20_000 })
    // The balance recorded on the 20th goes, so the day starts from the one of the 5th.
    expect(updateBalance(ctx, cash, { date: '2026-09-20', balanceMinor: 9_500 }).adjustedMinor).toBe(1_500)
    expect(listSnapshots(ctx, cash).map((s) => s.date)).toEqual(['2026-09-24', '2026-09-05'])
    expect(adjustments()).toEqual([{ date: '2026-09-20', amount: 1_500 }])
    // The one recorded on the 24th still rules the days from its date.
    expect(getAccount(ctx, cash)).toMatchObject({ balanceMinor: 20_000, balanceAsOf: '2026-09-24' })
    expect(accountHistory(ctx, cash, 2, '2026-09-25').at(-1)).toMatchObject({ balanceMinor: 20_000 })
  })

  it('refuses a date before the account’s opening date', async () => {
    const { ctx, cash, adjustments } = ledger()
    ctx.q.run("UPDATE accounts SET opening_date = '2026-09-10' WHERE ledger_id = @ledger AND id = ?", cash)
    expect(await status(() => updateBalance(ctx, cash, { date: '2026-09-09', balanceMinor: 5_000 }))).toEqual([400, 'Cash starts on 2026-09-10. Pick that day or later.'])
    expect(adjustments()).toEqual([])
    expect(updateBalance(ctx, cash, { date: '2026-09-10', balanceMinor: 5_000 }).adjustedMinor).toBe(-5_000)
  })

  it('records the balance of a shared account as before, and a sync’s balance', () => {
    const w = sharedWorld({ now: '2026-09-25T12:00:00Z' })
    expect(updateBalance(w.personal, w.visa, { date: '2026-09-20', balanceMinor: -3_000 })).toMatchObject({ adjustedMinor: null, account: { balanceAsOf: '2026-09-20' } })
    expect(listSnapshots(w.personal, w.visa)).toMatchObject([{ date: '2026-09-20', balanceMinor: -3_000, source: 'manual' }])
    const cash = makeAccount(w.personal, 'Cash', 'cash')
    setBalance(w.personal, cash, { date: '2026-09-20', balanceMinor: 700 }, 'sync')
    expect(listSnapshots(w.personal, cash)).toMatchObject([{ balanceMinor: 700, source: 'sync' }])
    expect(w.storage.sqlite.prepare('SELECT count(*) FROM transactions WHERE adjustment = 1').pluck().get()).toBe(0)
  })
})

describe('POST /accounts/{id}/balance', () => {
  const setup = () => {
    const l = ledger()
    const app = createApp(l.storage, { trustedHeader: null })
    const call = async (path: string, body?: unknown) => {
      const res = await app.request(`/api/v1/ledgers/personal${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'sec-fetch-site': 'same-origin', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: res.status, body: (await res.json()) as any } // eslint-disable-line @typescript-eslint/no-explicit-any
    }
    const said = () => l.ctx.q.column<string>("SELECT summary FROM activity WHERE ledger_id = @ledger AND action = 'record_balance' ORDER BY id")
    return { ...l, call, said }
  }

  it('answers the account, and its activity says what was added', async () => {
    const { cash, call, said, adjustments } = setup()
    const first = await call(`/accounts/${cash}/balance`, { date: '2026-09-20', balanceMinor: 12_000 })
    expect([first.status, first.body.balanceMinor, first.body.id]).toEqual([200, 12_000, cash])
    await call(`/accounts/${cash}/balance`, { date: '2026-09-20', balanceMinor: 12_000 })
    expect(said()).toEqual([
      'Adjusted Cash’s balance to $120.00 on 2026-09-20 with a balance adjustment of $20.00',
      'Cash’s balance was already $120.00 on 2026-09-20, so nothing was added',
    ])
    expect(adjustments()).toEqual([{ date: '2026-09-20', amount: 2_000 }])
    const listed = await call(`/transactions?accountId=${cash}`)
    expect(listed.body.items).toMatchObject([{ adjustment: true, amountMinor: 2_000, balanceAfterMinor: 12_000 }])
  })

  it('with dryRun answers the account as it would be and adds nothing', async () => {
    const { cash, call, said, adjustments } = setup()
    const dry = await call(`/accounts/${cash}/balance?dryRun=true`, { date: '2026-09-20', balanceMinor: 12_000 })
    expect([dry.status, dry.body.balanceMinor]).toEqual([200, 12_000])
    expect(adjustments()).toEqual([])
    expect(said()).toEqual([])
    expect((await call(`/accounts/${cash}`)).body.balanceMinor).toBe(10_000)
  })

  it('refuses a date before the opening date, and takes no `adjustment` on a new transaction', async () => {
    const { ctx, cash, call, adjustments } = setup()
    ctx.q.run("UPDATE accounts SET opening_date = '2026-09-10' WHERE ledger_id = @ledger AND id = ?", cash)
    const early = await call(`/accounts/${cash}/balance`, { date: '2026-09-01', balanceMinor: 1 })
    expect([early.status, early.body.error?.message ?? early.body.message]).toEqual([400, 'Cash starts on 2026-09-10. Pick that day or later.'])
    const made = await call('/transactions', { accountId: cash, date: '2026-09-12', amountMinor: -100, payee: 'Balance adjustment', adjustment: true })
    expect([made.status < 500, made.body.adjustment ?? false]).toEqual([true, false])
    expect(adjustments()).toEqual([])
  })
})

describe('what a balance adjustment takes', () => {
  it('changes its date, amount, name, payee, notes and tags, and stays what it is', () => {
    const { ctx, cash, adjust } = ledger()
    const id = adjust(12_000)
    const after = updateTransaction(ctx, id, { date: '2026-09-18', amountMinor: -700, name: 'Lost a bill', payee: 'Counted the jar', notes: 'Under the couch', tags: ['cash'] })
    expect(after).toMatchObject({ ...ADJUSTMENT, date: '2026-09-18', amountMinor: -700, name: 'Lost a bill', payee: 'Counted the jar', notes: 'Under the couch', tags: [{ name: 'cash' }] })
    expect(getAccount(ctx, cash).balanceMinor).toBe(9_300)
    // The values it has already are no change.
    expect(updateTransaction(ctx, id, { categoryId: null, counting: 'exclude', notCounted: true, accountId: cash, transferOutside: false, transferAccountId: null, transferPairId: null, recurringItemId: null })).toEqual(after)
  })

  it('refuses a category, parts, counting, a transfer, a recurring item and another account', async () => {
    const { ctx, cash, chequing, groceries, adjust } = ledger()
    const id = adjust(12_000)
    const other = addTx(ctx, chequing, '2026-09-20', -2_000, 'Withdrawal')
    const item = createRecurring(ctx, recurringCreateSchema.parse({ name: 'Top up', payee: 'Balance adjustment', expectedAmountMinor: 2_000, cadence: 'monthly', anchorDate: '2026-10-20' }))
    const before = getTransaction(ctx, id)
    for (const update of [
      { categoryId: groceries },
      { parts: [{ categoryId: groceries, amountMinor: 1_000, note: null }, { categoryId: null, amountMinor: 1_000, note: null }] },
      { counting: 'category' as const },
      { counting: 'include' as const },
      { notCounted: false },
      { transferAccountId: chequing },
      { transferPairId: other },
      { transferAccountId: chequing, transferNew: true },
      { transferOutside: true },
      { recurringItemId: item.id },
      { accountId: chequing },
    ]) {
      expect(await status(() => updateTransaction(ctx, id, update)), JSON.stringify(update)).toEqual([400, ONLY])
    }
    expect(await status(() => setParts(ctx, id, [{ categoryId: groceries, amountMinor: 1_000 }, { categoryId: null, amountMinor: 1_000 }]))).toEqual([400, ONLY])
    expect(await status(() => addPayment(ctx, item.id, id))).toEqual([400, ONLY])
    expect(getTransaction(ctx, id)).toEqual(before)
    expect(cash).toBe(before.accountId)
  })

  it('can’t be linked as a refund or payback, from either side', async () => {
    const { storage, ctx, cash, adjust } = ledger()
    const up = adjust(12_000)
    const down = adjust(11_000, '2026-09-21')
    const bill = addTx(ctx, cash, '2026-09-19', -2_000, 'Dinner')
    const paid = addTx(ctx, cash, '2026-09-21', 1_000, 'Friend')
    const link = (transactionId: number, kind: 'refund' | 'payback' = 'payback') => [{ transactionId, kind, amountMinor: 1_000 }]
    expect(await status(() => setLinks(ctx, up, link(bill)))).toEqual([400, ONLY])
    expect(await status(() => setLinks(ctx, bill, link(up)))).toEqual([400, ONLY])
    expect(await status(() => setLinks(ctx, down, link(paid)))).toEqual([400, ONLY])
    expect(await status(() => setLinks(ctx, paid, link(down, 'refund')))).toEqual([400, ONLY])
    expect(await status(() => setLinksTogether(ctx, [{ id: up, links: link(bill) }]))).toEqual([400, ONLY])
    expect(await status(() => setLinksTogether(ctx, [{ id: paid, links: link(down) }]))).toEqual([400, ONLY])
    expect(storage.sqlite.prepare('SELECT count(*) FROM transaction_links').pluck().get()).toBe(0)
  })

  it('is skipped by a bulk change of category or counting, and takes its tags and its delete', () => {
    const { ctx, cash, groceries, adjust } = ledger()
    const id = adjust(12_000)
    const shop = addTx(ctx, cash, '2026-09-21', -500, 'Shop')
    const bulk = (input: Record<string, unknown>) => bulkUpdate(ctx, bulkUpdateSchema.parse({ ids: [id, shop], ...input }))
    bulk({ categoryId: groceries, addTags: ['counted'] })
    bulk({ counting: 'include' })
    expect(getTransaction(ctx, shop)).toMatchObject({ categoryId: groceries, counting: 'include' })
    expect(getTransaction(ctx, id)).toMatchObject({ ...ADJUSTMENT, tags: [{ name: 'counted' }] })
    bulk({ notCounted: false })
    bulk({ acceptSuggestions: true })
    expect(getTransaction(ctx, id)).toMatchObject(ADJUSTMENT)
    bulk({ delete: true })
    expect(getAccount(ctx, cash).balanceMinor).toBe(10_000)
  })

  it('is deleted, listed in the trash and restored like any record', () => {
    const { ctx, cash, adjust } = ledger()
    const id = adjust(12_000)
    deleteTransaction(ctx, id)
    expect(getAccount(ctx, cash).balanceMinor).toBe(10_000)
    expect(restoreTransaction(ctx, id)).toMatchObject(ADJUSTMENT)
    expect(getAccount(ctx, cash).balanceMinor).toBe(12_000)
  })
})

describe('nothing picks a balance adjustment', () => {
  it('is not uncategorized, to review, or a payee’s record to set', async () => {
    const { ctx, cash, groceries, adjust } = ledger()
    const id = adjust(12_000)
    const loose = addTx(ctx, cash, '2026-09-20', 2_000, 'Balance adjustment')
    const list = (q: Record<string, unknown>) => listTransactions(ctx, transactionQuerySchema.parse(q)).items.map((t) => t.id)
    expect(list({})).toEqual(expect.arrayContaining([id, loose]))
    expect(list({ categoryId: 'none' })).toEqual([loose])
    expect(list({ needsReview: true })).toEqual([])
    expect(monthSummary(ctx, '2026-09')).toMatchObject({ uncategorizedCount: 1, needsReviewCount: 0, transactionCount: 1 })
    // AI is asked about the loose record's payee only because that record waits: with it filed, no payee waits.
    expect(payeesWaiting(ctx).size).toBe(1)
    expect(setPayeeChoice(ctx, { payeeKey: getTransaction(ctx, id).payeeKey, mode: 'always', categoryId: groceries })).toMatchObject({ updated: 1 })
    expect(getTransaction(ctx, loose)).toMatchObject({ categoryId: groceries })
    expect(getTransaction(ctx, id)).toMatchObject(ADJUSTMENT)
    expect(payeesWaiting(ctx).size).toBe(0)
    expect(searchPayees(ctx, { limit: 10 })).toMatchObject([{ count: 1 }])
  })

  it('is no candidate for a link, a transfer or a recurring item, and no rule pairs it', async () => {
    const { ctx, cash, chequing, adjust } = ledger()
    const up = adjust(12_000)
    const down = adjust(11_000, '2026-09-21')
    const bill = addTx(ctx, cash, '2026-09-19', -1_000, 'Dinner')
    const paid = addTx(ctx, cash, '2026-09-21', 2_000, 'Friend')
    for (const kind of ['refund', 'payback'] as const) {
      expect(linkCandidates(ctx, up, { kind })).toEqual([])
      expect(linkCandidates(ctx, down, { kind })).toEqual([])
      expect(linkCandidates(ctx, paid, { kind }).map((c) => c.transaction.id)).toEqual([bill])
    }
    expect(linkCandidates(ctx, bill, { kind: 'payback' }).map((c) => c.transaction.id)).toEqual([paid])
    // A transfer from Chequing that names Cash: the adjustment of the same amount, the other way, is not its other side.
    const candidates = listTransferCandidates(ctx, transferCandidatesQuerySchema.parse({ accountId: cash, ownAccountId: chequing, amountMinor: 2_000, side: 'in', date: '2026-09-20', near: true }))
    expect(candidates.map((c) => c.transaction.id)).toEqual([paid])
    const out = addTx(ctx, chequing, '2026-09-21', -1_000, 'To cash', { origin: 'sync' })
    expect(await status(() => updateTransaction(ctx, out, { transferPairId: down }))).toEqual([400, 'That record can’t be this transfer’s other side. Pick one of the records offered for its account.'])
    ctx.q.run('UPDATE transactions SET deleted_at = ? WHERE ledger_id = @ledger AND id = ?', '2026-09-22T00:00:00Z', paid)
    const waits = await createTransaction(ctx, transactionCreateSchema.parse({ accountId: chequing, date: '2026-09-20', amountMinor: -2_000, payee: 'ATM', transferAccountId: cash }), { useAi: false })
    // Cash isn't synced, so with no record that fits there the app adds one: the adjustment was not taken.
    expect(waits.transferPairId).not.toBe(up)
    expect(matchTransactions(ctx, { since: '2026-01-01' })).toMatchObject({ refunds: 0, transfers: 0, payments: 0 })
    expect(getTransaction(ctx, up)).toMatchObject(ADJUSTMENT)
    expect(getTransaction(ctx, down)).toMatchObject({ ...ADJUSTMENT, amountMinor: -1_000 })
    const item = createRecurring(ctx, recurringCreateSchema.parse({ name: 'Top up', payee: 'Balance adjustment', expectedAmountMinor: 2_000, cadence: 'monthly', anchorDate: '2026-09-20' }))
    // The side the app added on Cash for the transfer is offered, and neither adjustment.
    expect(recurringPaymentCandidates(ctx, item.id, {}).map((c) => c.transaction.id)).toEqual([waits.transferPairId])
    expect(recurringPaymentCandidates(ctx, item.id, { q: 'Balance' })).toEqual([])
    expect(listRecurring(ctx).find((r) => r.id === item.id)).toMatchObject({ occurrences: 0, possiblePayment: null })
    expect(getTransaction(ctx, up).recurringItemId).toBeNull()
  })

  it('makes no recurring item, however regular, and is no row a CSV file, a bank switch or a sync matches', () => {
    const { ctx, cash, adjust } = ledger()
    for (const [month, balance] of [['06', 12_000], ['07', 14_000], ['08', 16_000], ['09', 18_000]] as const) adjust(balance, `2026-${month}-20`)
    expect(detectRecurring(ctx)).toEqual({ created: 0 })
    expect(listRecurring(ctx)).toEqual([])
    expect(ctx.accountWide.importedRows(cash, { externalIds: [], from: '2026-01-01', to: '2026-12-31' })).toEqual([])
    expect(ctx.accountWide.switchRows(cash, '2026-01-01')).toEqual([])
    expect(ctx.accountWide.bankRows(cash, '2026-01-01')).toEqual([])
  })

  it('can’t be split between ledgers, and moves to another ledger as it is', async () => {
    const w = sharedWorld({ now: '2026-09-25T12:00:00Z', shareWith: [] })
    updateBalance(w.personal, w.visa, { date: '2026-09-20', balanceMinor: 5_000 })
    const id = w.personal.q.pluck<number>('SELECT id FROM transactions WHERE ledger_id = @ledger AND adjustment = 1')!
    w.share(w.family)
    expect((await status(() => setSplit(w.personal, w.ctxOf, id, { shares: [{ ledger: 'family', amountMinor: 1_000 }] }, { actor: TESTER, usable: null })))[0]).toBe(400)
    // Family's history would file the payee under Groceries: the adjustment keeps no category there.
    const groceries = categoryId(w.family, 'Groceries')
    for (const day of ['01', '02', '03']) {
      await createTransaction(w.family, transactionCreateSchema.parse({ accountId: w.visa, date: `2026-08-${day}`, amountMinor: 5_000, payee: 'Balance adjustment', categoryId: groceries }), { useAi: false })
    }
    moveTransactions(w.personal, w.ctxOf, { ids: [id], to: w.family.ledger.id }, TESTER)
    expect(getTransaction(w.family, id)).toMatchObject({ ...ADJUSTMENT, amountMinor: 5_000 })
  })

  it('goes along when its account moves to another ledger', () => {
    const w = sharedWorld({ now: '2026-09-25T12:00:00Z', shareWith: [] })
    const cash = makeAccount(w.personal, 'Cash', 'cash', 10_000)
    updateBalance(w.personal, cash, { date: '2026-09-20', balanceMinor: 12_000 })
    const id = w.personal.q.pluck<number>('SELECT id FROM transactions WHERE ledger_id = @ledger AND adjustment = 1')!
    setSharing(w.personal, w.ctxOf, cash, { ledgers: ['family'], home: 'family', rows: { personal: 'home' } }, { actor: TESTER, usable: null })
    expect(getTransaction(w.family, id)).toMatchObject({ ...ADJUSTMENT, accountId: cash, amountMinor: 2_000 })
    expect(getAccount(w.family, cash).balanceMinor).toBe(12_000)
    expect(periodSummary(w.family, '2026-09-01', '2026-09-30')).toMatchObject({ spentMinor: 0, incomeMinor: 0, excluded: { amountMinor: 0, categories: [] } })
  })
})

describe('reports', () => {
  /** Groceries of $30.00 and pay of $500.00 in September, then the cash balance set up by $45.00 and down by $5.00. */
  const world = () => {
    const l = ledger()
    const { ctx, cash, groceries } = l
    addTx(ctx, cash, '2026-09-10', -3_000, 'Market', { categoryId: groceries })
    addTx(ctx, cash, '2026-09-12', 50_000, 'Employer', { categoryId: categoryId(ctx, 'Salary') })
    l.adjust(61_500)
    const down = l.adjust(61_000, '2026-09-22')
    return { ...l, down }
  }

  it('leave it out of spending, income, cash flow, category totals, the month so far and what’s left out', () => {
    const { ctx, cash, groceries } = world()
    const p = periodSummary(ctx, '2026-09-01', '2026-09-30')
    expect(p).toMatchObject({ spentMinor: 3_000, incomeMinor: 50_000, transactionCount: 2, excluded: { amountMinor: 0, categories: [] } })
    expect(p.expenses.flatMap((g) => g.categories).map((c) => [c.categoryId, c.amountMinor])).toEqual([[groceries, 3_000]])
    expect(byCategory(ctx, '2026-09-01', '2026-09-30', 'income').map((c) => c.amountMinor)).toEqual([50_000])
    expect(monthSummary(ctx, '2026-09')).toMatchObject({ spentMinor: 3_000, incomeMinor: 50_000, netMinor: 47_000, uncategorizedCount: 0 })
    expect(incomeVsExpense(ctx, '2026-09', 1)).toEqual([{ month: '2026-09', incomeMinor: 50_000, spentMinor: 3_000, netMinor: 47_000 }])
    expect(getAccount(ctx, cash).monthMinor).toBe(47_000)
    expect(accountHistory(ctx, cash, 2, '2026-09-25').at(-1)).toMatchObject({ monthMinor: 47_000 })
  })

  it('leave it out of a custom report’s filter, whichever side would take it', () => {
    const { ctx, cash } = world()
    const filter = filterSchema.parse({ v: 1, spending: { only: [{ field: 'account', ids: [cash] }] }, income: { only: [{ field: 'category', ids: ['none'] }] } })
    expect(periodSummary(ctx, '2026-09-01', '2026-09-30', filter)).toMatchObject({ spentMinor: 3_000, incomeMinor: 0 })
    const side = (s: 'spending' | 'income') => listTransactions(ctx, transactionQuerySchema.parse({ side: s })).items.map((t) => t.adjustment)
    expect([side('spending'), side('income')]).toEqual([[false], [false]])
  })

  it('count it in the account’s balance, the balance after each record, the balance history and net worth', () => {
    const { ctx, cash, down } = world()
    expect(getAccount(ctx, cash).balanceMinor).toBe(61_000)
    const listed = listTransactions(ctx, transactionQuerySchema.parse({ accountId: cash })).items
    expect(listed.map((t) => [t.adjustment, t.amountMinor, t.balanceAfterMinor])).toEqual([
      [true, -500, 61_000],
      [true, 4_500, 61_500],
      [false, 50_000, 57_000],
      [false, -3_000, 7_000],
    ])
    expect(listed[0]!.id).toBe(down)
    expect(accountHistory(ctx, cash, 2, '2026-09-25').map((h) => h.balanceMinor)).toEqual([10_000, 61_000])
    expect(netWorth(ctx, 2)).toMatchObject({ current: { assetsMinor: 61_000, netWorthMinor: 61_000 }, byAccount: expect.arrayContaining([expect.objectContaining({ accountId: cash, balanceMinor: 61_000 })]) })
  })
})
