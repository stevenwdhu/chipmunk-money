import { describe, expect, it } from 'vitest'
import { categoryCreateSchema, categoryKind, kindFlags, sentKindFlags, transactionCreateSchema, transactionQuerySchema } from '@chipmunk/shared'
import { categoryId, fileLegacy, makeAccount, testContext, testStorage } from '../test/helpers'
import { leaveSharedList } from './catalog'
import { createCatalogCategory, updateCatalogCategory } from './catalog-edit'
import { createCategory, getCategory, listCategories, updateCategory } from './categories'
import type { AppContext } from './context'
import { setLinks } from './links'
import { matchTransactions } from './matching'
import { detectRecurring } from './recurring'
import { exportRows, monthSummary, periodSummary } from './reports'
import { monthToDate } from './totals'
import { bulkUpdate, createTransaction, getTransaction, insertTransaction, listTransactionDays, listTransactions, updateTransaction } from './transactions'

/**
 * What counts: a record set by hand to be excluded through the older `notCounted` field (which
 * must behave as it always did: Exclude from totals is in exclude-from-totals.test.ts), the "looks
 * like a transfer" mark, the list of what reports leave out, and a category's kind.
 */

const tx = (input: Record<string, unknown>) => transactionCreateSchema.parse(input)
const add = async (ctx: AppContext, input: Record<string, unknown>) => (await createTransaction(ctx, tx(input), { useAi: false })).id
/** The app's mark, as the suggestions set it (builder 3's part): here by hand. */
const hint = (ctx: AppContext, id: number) => ctx.q.run('UPDATE transactions SET transfer_hint = 1 WHERE ledger_id = @ledger AND id = ?', id)
const SEPTEMBER = ['2026-09-01', '2026-09-30'] as const

describe('what counts', () => {
  it('leaves a record marked Not counted, and one that looks like a transfer, out of spending and income everywhere', async () => {
    const ctx = testContext()
    const chequing = makeAccount(ctx)
    const groceries = categoryId(ctx, 'Groceries')
    await add(ctx, { accountId: chequing, date: '2026-09-02', amountMinor: -4_000, payee: 'Loblaws', categoryId: groceries })
    const gift = await add(ctx, { accountId: chequing, date: '2026-09-03', amountMinor: -9_000, payee: 'Gift', categoryId: groceries, notCounted: true })
    const pay = await add(ctx, { accountId: chequing, date: '2026-09-04', amountMinor: 50_000, payee: 'Sold the car', notCounted: true })
    const moved = await add(ctx, { accountId: chequing, date: '2026-09-05', amountMinor: -30_000, payee: 'To savings' })
    hint(ctx, moved)
    expect(getTransaction(ctx, gift)).toMatchObject({ notCounted: true, transferHint: false, categoryId: groceries })
    expect(getTransaction(ctx, moved)).toMatchObject({ notCounted: false, transferHint: true })

    const month = monthSummary(ctx, '2026-09')
    expect([month.spentMinor, month.incomeMinor, month.uncategorizedCount]).toEqual([4_000, 0, 0])
    expect(month.byCategory.map((c) => [c.name, c.amountMinor])).toEqual([['Groceries', 4_000]])
    expect(monthToDate(ctx, ['2026-09-30']).get(chequing)).toEqual([-4_000])
    // The list still has all four, and each day's money is only what counts.
    const days = listTransactionDays(ctx, { from: SEPTEMBER[0], to: SEPTEMBER[1] }).days
    expect(days.map((d) => [d.date, d.count, d.spentMinor, d.incomeMinor])).toEqual([
      ['2026-09-02', 1, 4_000, 0],
      ['2026-09-03', 1, 0, 0],
      ['2026-09-04', 1, 0, 0],
      ['2026-09-05', 1, 0, 0],
    ])
    // Only what reports count as spending.
    expect(listTransactions(ctx, transactionQuerySchema.parse({ side: 'spending' })).items.map((t) => t.payee)).toEqual(['Loblaws'])
    // By label, the list is what the summary's labels add up: Groceries is a Need, and nothing else here counts.
    const needs = ctx.q.pluck<number>("SELECT id FROM ledger_labels WHERE ledger_id = @ledger AND name = 'Needs'")!
    expect(periodSummary(ctx, ...SEPTEMBER).labels).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ labelId: needs, spentMinor: 4_000 })]), unlabelledSpentMinor: 0 })
    expect(listTransactions(ctx, transactionQuerySchema.parse({ labelId: String(needs) })).items.map((t) => t.payee)).toEqual(['Loblaws'])
    expect(listTransactions(ctx, transactionQuerySchema.parse({ labelId: 'none' })).items).toEqual([])
    // The filter for the switch.
    expect(listTransactions(ctx, transactionQuerySchema.parse({ notCounted: 'true' })).items.map((t) => t.id)).toEqual([pay, gift])
    // A filtered list skips records, so it has no running balances. The account's whole list has.
    const balances = (query: Record<string, unknown>) => listTransactions(ctx, transactionQuerySchema.parse({ accountId: String(chequing), ...query })).items.map((t) => t.balanceAfterMinor)
    expect(balances({ notCounted: 'true' })).toEqual([null, null])
    expect(balances({}).every((b) => typeof b === 'number')).toBe(true)

    // Counted again.
    updateTransaction(ctx, gift, { notCounted: false })
    updateTransaction(ctx, pay, { notCounted: false })
    expect(monthSummary(ctx, '2026-09')).toMatchObject({ spentMinor: 13_000, incomeMinor: 50_000 })
  })

  it('lists what’s left out with why: transfers, Not counted and what looks like a transfer', async () => {
    const ctx = testContext()
    const chequing = makeAccount(ctx)
    const savings = makeAccount(ctx, 'Savings', 'savings')
    const groceries = categoryId(ctx, 'Groceries')
    await add(ctx, { accountId: chequing, date: '2026-09-01', amountMinor: -20_000, payee: 'To savings', transferAccountId: savings })
    // A legacy row: in a transfer category with no other side.
    fileLegacy(ctx, await add(ctx, { accountId: chequing, date: '2026-09-02', amountMinor: -7_000, payee: 'Old transfer' }), 'Transfer')
    await add(ctx, { accountId: chequing, date: '2026-09-03', amountMinor: -9_000, payee: 'Gift', categoryId: groceries, notCounted: true })
    await add(ctx, { accountId: chequing, date: '2026-09-04', amountMinor: 1_500, payee: 'Found', notCounted: true })
    hint(ctx, await add(ctx, { accountId: chequing, date: '2026-09-05', amountMinor: -30_000, payee: 'E-transfer' }))
    // Both: the person's switch is the reason said.
    const both = await add(ctx, { accountId: chequing, date: '2026-09-06', amountMinor: -100, payee: 'Both', notCounted: true })
    hint(ctx, both)
    await add(ctx, { accountId: chequing, date: '2026-09-07', amountMinor: -4_000, payee: 'Loblaws', categoryId: groceries })

    const p = periodSummary(ctx, ...SEPTEMBER)
    expect([p.spentMinor, p.incomeMinor]).toEqual([4_000, 0])
    expect(p.excluded.amountMinor).toBe(-7_000 - 9_000 + 1_500 - 30_000 - 100)
    expect(p.excluded.categories.map((c) => [c.reason, c.name, c.amountMinor, c.count])).toEqual([
      ['transferHint', 'Looks like a transfer', -30_000, 1],
      ['notCounted', 'Groceries', -9_000, 1],
      ['transfer', 'Transfer', -7_000, 3],
      ['notCounted', 'Uncategorized', 1_400, 2],
    ])
  })

  it('leaves money in linked to a purchase that isn’t counted out of that purchase’s category', async () => {
    const ctx = testContext()
    const card = makeAccount(ctx, 'Visa', 'credit')
    const shopping = categoryId(ctx, 'General shopping')
    const shoes = await add(ctx, { accountId: card, date: '2026-09-10', amountMinor: -10_000, payee: 'Shoes', categoryId: shopping })
    const back = await add(ctx, { accountId: card, date: '2026-09-12', amountMinor: 2_500, payee: 'Shoes' })
    setLinks(ctx, back, [{ transactionId: shoes, kind: 'refund', amountMinor: 2_500 }])
    expect(monthSummary(ctx, '2026-09').spentMinor).toBe(7_500)
    updateTransaction(ctx, shoes, { notCounted: true })
    expect(monthSummary(ctx, '2026-09')).toMatchObject({ spentMinor: 0, incomeMinor: 0 })
    expect(periodSummary(ctx, ...SEPTEMBER).excluded.categories.map((c) => [c.reason, c.name, c.amountMinor, c.count])).toEqual([['notCounted', 'General shopping', -7_500, 2]])
    // Nor is it listed under the category's label, with or without one.
    for (const labelId of ['none', ...ctx.q.column<number>('SELECT id FROM ledger_labels WHERE ledger_id = @ledger').map(String)]) {
      expect(listTransactions(ctx, transactionQuerySchema.parse({ labelId })).items, labelId).toEqual([])
    }
  })

  it('doesn’t suggest a recurring item from payments that aren’t counted', async () => {
    const ctx = testContext()
    const card = makeAccount(ctx, 'Amex', 'credit')
    const ids: number[] = []
    for (const date of ['2026-05-28', '2026-06-28', '2026-07-28', '2026-08-28', '2026-09-28']) {
      ids.push(await add(ctx, { accountId: card, date, amountMinor: -2_099, payee: 'NETFLIX.COM', notCounted: true }))
    }
    expect(detectRecurring(ctx).created).toBe(0)
    bulkUpdate(ctx, { ids, notCounted: false })
    expect(detectRecurring(ctx).created).toBe(1)
  })

  it('says Not counted in the CSV export', async () => {
    const ctx = testContext()
    const chequing = makeAccount(ctx)
    await add(ctx, { accountId: chequing, date: '2026-09-02', amountMinor: -4_000, payee: 'Loblaws' })
    await add(ctx, { accountId: chequing, date: '2026-09-03', amountMinor: -9_000, payee: 'Gift', notCounted: true })
    expect(exportRows(ctx).map((r) => [r.payee, r.notCounted])).toEqual([
      ['Loblaws', ''],
      ['Gift', 'yes'],
    ])
  })
})

describe('the Not counted switch', () => {
  it('stays as it is when the category changes, by one edit or many', async () => {
    const ctx = testContext()
    const chequing = makeAccount(ctx)
    const [groceries, fuel] = [categoryId(ctx, 'Groceries'), categoryId(ctx, 'Fuel')]
    const on = await add(ctx, { accountId: chequing, date: '2026-09-02', amountMinor: -4_000, payee: 'Loblaws', categoryId: groceries, notCounted: true })
    const off = await add(ctx, { accountId: chequing, date: '2026-09-03', amountMinor: -5_000, payee: 'Esso', categoryId: fuel })
    expect(updateTransaction(ctx, on, { categoryId: fuel })).toMatchObject({ categoryId: fuel, notCounted: true })
    expect(updateTransaction(ctx, on, { categoryId: null })).toMatchObject({ categoryId: null, notCounted: true })
    expect(updateTransaction(ctx, off, { categoryId: groceries })).toMatchObject({ categoryId: groceries, notCounted: false })
    bulkUpdate(ctx, { ids: [on, off], categoryId: fuel })
    expect([on, off].map((id) => getTransaction(ctx, id).notCounted)).toEqual([true, false])
  })

  it('is left aside on a transfer: when one is made, when a record becomes one, and on a record found as its other side', async () => {
    const ctx = testContext()
    const chequing = makeAccount(ctx)
    const savings = makeAccount(ctx, 'Savings', 'savings')
    // Made as a transfer with the switch sent.
    const made = await add(ctx, { accountId: chequing, date: '2026-09-01', amountMinor: -20_000, payee: 'To savings', transferAccountId: savings, notCounted: true })
    const madePair = getTransaction(ctx, made).transferPairId!
    expect([made, madePair].map((id) => getTransaction(ctx, id).notCounted)).toEqual([false, false])
    // Sent to a transfer: nothing changes.
    expect(updateTransaction(ctx, made, { notCounted: true }).notCounted).toBe(false)

    // An expense with the switch on becomes a transfer, and finds a record with the switch on as its other side.
    const out = await add(ctx, { accountId: chequing, date: '2026-09-10', amountMinor: -5_000, payee: 'Moved', notCounted: true })
    const arrived = insertTransaction(ctx, tx({ accountId: savings, date: '2026-09-10', amountMinor: 5_000, payee: 'Deposit', notCounted: true }), { origin: 'import', suggestion: null })
    expect(getTransaction(ctx, arrived).notCounted).toBe(true)
    expect(updateTransaction(ctx, out, { transferAccountId: savings })).toMatchObject({ transferPairId: arrived, notCounted: false })
    expect(getTransaction(ctx, arrived)).toMatchObject({ transferPairId: out, notCounted: false })
    // No longer a transfer: the switch stays off until it's set again.
    expect(updateTransaction(ctx, out, { transferPairId: null, notCounted: true })).toMatchObject({ transferPairId: null, notCounted: true })
  })

  it('goes off on a card payment and the withdrawal the matching pairs', () => {
    const ctx = testContext()
    const chequing = makeAccount(ctx)
    const card = makeAccount(ctx, 'Visa', 'credit')
    const synced = (accountId: number, amountMinor: number, payee: string) =>
      insertTransaction(ctx, tx({ accountId, date: '2026-09-20', amountMinor, payee, notCounted: true }), { origin: 'sync', skipRecurring: true, suggestion: null })
    const payment = synced(card, 50_000, 'PAYMENT - THANK YOU')
    const withdrawal = synced(chequing, -50_000, 'Visa payment')
    // A card credit with no withdrawal to pair keeps its switch.
    const alone = synced(card, 1_234, 'PAYMENT RECEIVED')
    expect(matchTransactions(ctx).payments).toBe(1)
    expect(getTransaction(ctx, payment)).toMatchObject({ transferPairId: withdrawal, notCounted: false })
    expect(getTransaction(ctx, withdrawal)).toMatchObject({ transferPairId: payment, notCounted: false })
    expect(getTransaction(ctx, alone)).toMatchObject({ transferPairId: null, notCounted: true })
  })

  it('is set on many at once, skipping transfers', async () => {
    const ctx = testContext()
    const chequing = makeAccount(ctx)
    const savings = makeAccount(ctx, 'Savings', 'savings')
    const a = await add(ctx, { accountId: chequing, date: '2026-09-02', amountMinor: -4_000, payee: 'Loblaws' })
    const b = await add(ctx, { accountId: chequing, date: '2026-09-03', amountMinor: 700, payee: 'Found' })
    const transfer = await add(ctx, { accountId: chequing, date: '2026-09-04', amountMinor: -20_000, payee: 'To savings', transferAccountId: savings })
    expect(bulkUpdate(ctx, { ids: [a, b, transfer], notCounted: true })).toEqual({ updated: 3 })
    expect([a, b, transfer].map((id) => getTransaction(ctx, id).notCounted)).toEqual([true, true, false])
    bulkUpdate(ctx, { ids: [a], notCounted: false })
    expect([a, b].map((id) => getTransaction(ctx, id).notCounted)).toEqual([false, true])
  })
})

describe('a category’s kind', () => {
  const flags = (ctx: AppContext, id: number) =>
    ctx.q.get<{ income: number; excluded: number }>('SELECT is_income AS income, exclude_from_totals AS excluded FROM ledger_categories WHERE ledger_id = @ledger AND id = ?', id)

  it('is worked out from the two flags a row has, and gives the two flags', () => {
    expect(categoryKind({ isIncome: 0, isTransfer: 0 })).toBe('expense')
    expect(categoryKind({ isIncome: 1, isTransfer: 0 })).toBe('income')
    expect(categoryKind({ isIncome: 0, isTransfer: 1 })).toBe('transfer')
    // A transfer category wins over income.
    expect(categoryKind({ isIncome: true, isTransfer: true })).toBe('transfer')
    expect(kindFlags('expense')).toEqual({ isIncome: false, isTransfer: false })
    expect(kindFlags('income')).toEqual({ isIncome: true, isTransfer: false })
    expect(kindFlags('transfer')).toEqual({ isIncome: false, isTransfer: true })
    expect(kindFlags(undefined)).toEqual({})
    // What a request sets: its kind, or the older `isIncome`, which leaves a transfer category one. `excludeFromTotals` says nothing of it.
    expect(sentKindFlags({})).toEqual({})
    expect(sentKindFlags({ kind: 'transfer', isIncome: true })).toEqual({ isIncome: false, isTransfer: true })
    expect(sentKindFlags({ isIncome: true })).toEqual({ isIncome: true, isTransfer: false })
    expect(sentKindFlags({ isIncome: false }, { kind: 'income' })).toEqual({ isIncome: false, isTransfer: false })
    expect(sentKindFlags({ isIncome: true }, { kind: 'transfer' })).toEqual({ isIncome: false, isTransfer: true })
  })

  it('is on every category of the default list, with the flags as they were', () => {
    const ctx = testContext()
    const kinds = Object.fromEntries(listCategories(ctx).categories.map((c) => [c.name, [c.kind, c.isIncome, c.excludeFromTotals]]))
    expect(kinds.Groceries).toEqual(['expense', false, false])
    expect(kinds.Salary).toEqual(['income', true, false])
    for (const name of ['Transfer', 'Credit card payment', 'Savings & investments']) expect(kinds[name], name).toEqual(['transfer', false, true])
  })

  it('is set on create and update in a ledger’s own list, and `isIncome` is still taken when no kind is sent', () => {
    const ctx = testContext()
    leaveSharedList(ctx)
    const create = (input: Record<string, unknown>) => createCategory(ctx, categoryCreateSchema.parse(input))
    const moving = create({ name: 'Moving money', kind: 'transfer' })
    expect(moving).toMatchObject({ kind: 'transfer', isIncome: false, excludeFromTotals: true })
    expect(flags(ctx, moving.id)).toEqual({ income: 0, excluded: 1 })
    // The kind wins over `isIncome` sent with it.
    expect(create({ name: 'Tips', kind: 'income', isIncome: false })).toMatchObject({ kind: 'income', isIncome: true, excludeFromTotals: false })
    expect(create({ name: 'Plain' })).toMatchObject({ kind: 'expense', excludeFromTotals: false })
    // As before: `isIncome` alone.
    expect(create({ name: 'Bonus', isIncome: true })).toMatchObject({ kind: 'income', isIncome: true })
    // `excludeFromTotals` is the switch now: it no longer makes a transfer category, or unmakes one.
    const work = create({ name: 'Work', excludeFromTotals: true })
    expect(work).toMatchObject({ kind: 'expense', isIncome: false, excludeFromTotals: true })
    expect(flags(ctx, work.id)).toEqual({ income: 0, excluded: 0 })

    expect(updateCategory(ctx, moving.id, { kind: 'income' })).toMatchObject({ kind: 'income', isIncome: true, excludeFromTotals: false })
    expect(flags(ctx, moving.id)).toEqual({ income: 1, excluded: 0 })
    expect(updateCategory(ctx, moving.id, { kind: 'expense' })).toMatchObject({ kind: 'expense', isIncome: false, excludeFromTotals: false })
    expect(updateCategory(ctx, moving.id, { excludeFromTotals: true })).toMatchObject({ kind: 'expense', excludeFromTotals: true })
    expect(updateCategory(ctx, moving.id, { excludeFromTotals: false, isIncome: true })).toMatchObject({ kind: 'income', excludeFromTotals: false })
    // A change of something else leaves the kind.
    expect(updateCategory(ctx, moving.id, { name: 'Renamed' })).toMatchObject({ name: 'Renamed', kind: 'income' })
    // The older `isIncome` never leaves a category both income and transfer: a transfer category stays one.
    const both = create({ name: 'Both', kind: 'transfer', isIncome: true })
    expect(both).toMatchObject({ kind: 'transfer', isIncome: false })
    expect(flags(ctx, both.id)).toEqual({ income: 0, excluded: 1 })
    expect(updateCategory(ctx, both.id, { isIncome: true })).toMatchObject({ kind: 'transfer', isIncome: false })
    expect(flags(ctx, both.id)).toEqual({ income: 0, excluded: 1 })
    expect(updateCategory(ctx, both.id, { excludeFromTotals: false })).toMatchObject({ kind: 'transfer', excludeFromTotals: false })
    expect(flags(ctx, both.id)).toEqual({ income: 0, excluded: 1 })
  })

  it('is set on create and update in the shared list', () => {
    const storage = testStorage()
    const ctx = storage.registry.defaultContext()
    const made = createCatalogCategory(storage, { name: 'Moving money', kind: 'transfer' })
    expect(made).toMatchObject({ kind: 'transfer', isIncome: false, excludeFromTotals: true })
    expect(getCategory(ctx, made.id).kind).toBe('transfer')
    expect(updateCatalogCategory(storage, made.id, { kind: 'income' })).toMatchObject({ kind: 'income', isIncome: true, excludeFromTotals: false })
    expect(flags(ctx, made.id)).toEqual({ income: 1, excluded: 0 })
    expect(updateCatalogCategory(storage, made.id, { isIncome: false })).toMatchObject({ kind: 'expense' })
    const old = createCatalogCategory(storage, { name: 'Between accounts', kind: 'transfer' })
    // The older income flag alone on a transfer category: still a transfer one, and not income underneath.
    expect(updateCatalogCategory(storage, old.id, { isIncome: true })).toMatchObject({ kind: 'transfer', isIncome: false })
    expect(flags(ctx, old.id)).toEqual({ income: 0, excluded: 1 })
    // The switch alone leaves the kind.
    expect(updateCatalogCategory(storage, old.id, { excludeFromTotals: false })).toMatchObject({ kind: 'transfer', excludeFromTotals: false })
    expect(createCatalogCategory(storage, { name: 'Work', excludeFromTotals: true })).toMatchObject({ kind: 'expense', excludeFromTotals: true })
  })

  it('reads a row with both flags as a transfer category, and never rewrites it', () => {
    const ctx = testContext()
    leaveSharedList(ctx)
    const id = categoryId(ctx, 'Savings & investments')
    ctx.q.run('UPDATE categories SET is_income = 1 WHERE ledger_id = @ledger AND id = ?', id)
    const row = () => ctx.q.get('SELECT * FROM categories WHERE ledger_id = @ledger AND id = ?', id)
    const before = row()
    expect(getCategory(ctx, id)).toMatchObject({ kind: 'transfer', isIncome: false, excludeFromTotals: true })
    expect(listCategories(ctx).categories.find((c) => c.id === id)?.kind).toBe('transfer')
    expect(row()).toEqual(before)
    expect(flags(ctx, id)).toEqual({ income: 1, excluded: 1 })
  })
})
