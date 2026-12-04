import type { HTTPException } from 'hono/http-exception'
import { describe, expect, it } from 'vitest'
import { transactionCreateSchema, transactionQuerySchema, type Counting } from '@chipmunk/shared'
import { categoryId, fileLegacy, makeAccount, testStorage } from '../test/helpers'
import type { Storage } from '../storage'
import { sharedWorld, TESTER } from '../test/shared-accounts'
import { addTx } from '../test/transaction-twins'
import { joinSharedList, leaveSharedList } from './catalog'
import { createCatalogCategory, listCatalog, updateCatalogCategory } from './catalog-edit'
import { createCategory, getCategory, listCategories, updateCategory } from './categories'
import { setParts } from './category-splits'
import type { AppContext } from './context'
import { setLinks } from './links'
import { matchTransactions } from './matching'
import { moveTransactions } from './moves'
import { detectRecurring } from './recurring'
import { exportRows, monthSummary, periodSummary } from './reports'
import { setSplit } from './splits'
import { countable, IS_SPENDING } from './totals'
import { bulkUpdate, getTransaction, insertTransaction, listTransactionDays, listTransactions, updateTransaction, type Across } from './transactions'

/**
 * Exclude from totals (.claude/plans/exclude-from-totals-design.md): a switch on every category, on
 * by default for a transfer category and off for the others, which a record follows unless it is
 * set by hand to be left out or to count. Each test is named for the design's rule it proves.
 */

const SEPTEMBER = ['2026-09-01', '2026-09-30'] as const
const status = (fn: () => unknown) => {
  try {
    fn()
  } catch (err) {
    return [(err as HTTPException).status, (err as Error).message]
  }
  return [200, '']
}
const money = (ctx: AppContext) => {
  const p = periodSummary(ctx, ...SEPTEMBER)
  return [p.spentMinor, p.incomeMinor]
}
const leftOut = (ctx: AppContext) => periodSummary(ctx, ...SEPTEMBER).excluded.categories.map((c) => [c.reason, c.name, c.amountMinor, c.count])
const listed = (ctx: AppContext, query: Record<string, string>) => listTransactions(ctx, transactionQuerySchema.parse(query)).items.map((t) => t.id)
const state = (ctx: AppContext, id: number) => {
  const t = getTransaction(ctx, id)
  return [t.counting, t.counted, t.notCounted]
}
/** The switch as the row stores it: null is its kind's default. */
const stored = (storage: Storage, id: number) => storage.sqlite.prepare('SELECT off_totals FROM categories WHERE id = ?').pluck().get(id) as number | null

/** One ledger on its own category list, with a chequing and a savings account. */
function ledger() {
  const storage = testStorage({ now: '2026-09-25T12:00:00Z' })
  const ctx = storage.registry.defaultContext()
  leaveSharedList(ctx)
  const chequing = makeAccount(ctx)
  const savings = makeAccount(ctx, 'Savings', 'savings')
  const add = (date: string, amountMinor: number, payee: string, category?: string | null, more: Record<string, unknown> = {}) =>
    insertTransaction(ctx, transactionCreateSchema.parse({ accountId: chequing, date, amountMinor, payee, categoryId: category ? categoryId(ctx, category) : null, ...more }), {
      skipRecurring: true,
      suggestion: null,
    })
  const exclude = (name: string, on = true) => updateCategory(ctx, categoryId(ctx, name), { excludeFromTotals: on })
  return { storage, ctx, chequing, savings, add, exclude }
}

/**
 * Personal has Chequing and the credit card Visa, shared with Family, which has Joint. Both are on
 * their own category lists, so each ledger's transfer category and its switch are its own.
 */
function world() {
  const w = sharedWorld({ now: '2026-09-25T12:00:00Z' })
  const { personal, family, storage } = w
  leaveSharedList(personal)
  leaveSharedList(family)
  const chequing = makeAccount(personal, 'Chequing', 'chequing', 500_000)
  const joint = makeAccount(family, 'Joint', 'chequing')
  const across: Across = { ctxOf: storage.ctxOf, actor: TESTER }
  const bank = (ctx: AppContext, accountId: number, amountMinor: number, date = '2026-09-20') => addTx(ctx, accountId, date, amountMinor, 'TRANSFER', { origin: 'sync' })
  const only = (ctx: AppContext): AppContext => ({ ...ctx, usable: [ctx.ledger.id] })
  /** Personal sent $100.00 from Chequing and Family got it in Joint: two records, linked from Personal. */
  const linked = () => {
    const out = bank(personal, chequing, -10_000)
    const into = bank(family, joint, 10_000, '2026-09-21')
    updateTransaction(personal, out, { transferPairId: into }, across)
    return { out, into }
  }
  const exclude = (ctx: AppContext, name: string, on: boolean) => updateCategory(ctx, categoryId(ctx, name), { excludeFromTotals: on })
  return { ...w, chequing, joint, across, bank, only, linked, exclude }
}

describe('R2, R19, R20, R23, R24: an expense category with Exclude from totals on', () => {
  it('takes its records out of totals, lists them as left out by their category, and has them in the Excluded filter, the CSV and no day’s money', () => {
    const { ctx, add, exclude } = ledger()
    const work = add('2026-09-02', -9_000, 'Staples', 'General shopping')
    const food = add('2026-09-03', -4_000, 'Loblaws', 'Groceries')
    expect(getCategory(ctx, categoryId(ctx, 'General shopping'))).toMatchObject({ kind: 'expense', excludeFromTotals: false })
    expect(money(ctx)).toEqual([13_000, 0])
    expect(leftOut(ctx)).toEqual([])
    expect(listed(ctx, { notCounted: 'true' })).toEqual([])

    expect(exclude('General shopping')).toMatchObject({ kind: 'expense', isIncome: false, excludeFromTotals: true })
    expect(money(ctx)).toEqual([4_000, 0])
    expect(monthSummary(ctx, '2026-09').byCategory.map((c) => c.name)).toEqual(['Groceries'])
    expect(leftOut(ctx)).toEqual([['category', 'General shopping', -9_000, 1]])
    expect(state(ctx, work)).toEqual(['category', false, false])
    expect(state(ctx, food)).toEqual(['category', true, false])
    expect(listed(ctx, { notCounted: 'true' })).toEqual([work])
    expect(listed(ctx, { side: 'spending' })).toEqual([food])
    expect(exportRows(ctx).map((r) => [r.payee, r.notCounted])).toEqual([
      ['Staples', 'yes'],
      ['Loblaws', ''],
    ])
    expect(listTransactionDays(ctx, { from: SEPTEMBER[0], to: SEPTEMBER[1] }).days.map((d) => [d.date, d.count, d.totalMinor, d.spentMinor])).toEqual([
      ['2026-09-02', 1, -9_000, 0],
      ['2026-09-03', 1, -4_000, 4_000],
    ])

    // An income category the same way.
    add('2026-09-04', 50_000, 'Employer', 'Salary')
    expect(money(ctx)).toEqual([4_000, 50_000])
    expect(exclude('Salary')).toMatchObject({ kind: 'income', excludeFromTotals: true })
    expect(money(ctx)).toEqual([4_000, 0])
    // Off again: everything counts as before.
    exclude('General shopping', false)
    exclude('Salary', false)
    expect(money(ctx)).toEqual([13_000, 50_000])
    expect(leftOut(ctx)).toEqual([])
  })
})

describe('R1, R5: a record set by hand', () => {
  it('to Include counts in an excluded category, and to Exclude is left out of a category that counts', () => {
    const { ctx, add, exclude } = ledger()
    exclude('General shopping')
    const desk = add('2026-09-02', -9_000, 'Staples', 'General shopping')
    const gift = add('2026-09-03', -4_000, 'Loblaws', 'Groceries')
    const made = add('2026-09-04', -700, 'Kiosk', 'General shopping', { counting: 'include' })
    expect(state(ctx, made)).toEqual(['include', true, false])
    expect(money(ctx)).toEqual([4_700, 0])

    expect(updateTransaction(ctx, desk, { counting: 'include' })).toMatchObject({ counting: 'include', counted: true, notCounted: false })
    expect(updateTransaction(ctx, gift, { counting: 'exclude' })).toMatchObject({ counting: 'exclude', counted: false, notCounted: true })
    expect(money(ctx)).toEqual([9_700, 0])
    expect(leftOut(ctx)).toEqual([['notCounted', 'Groceries', -4_000, 1]])
    // The Excluded filter has what is excluded, not what a hand counted back in.
    expect(listed(ctx, { notCounted: 'true' })).toEqual([gift])
    // Never both columns.
    expect(ctx.q.pluck('SELECT count(*) FROM transactions WHERE ledger_id = @ledger AND not_counted = 1 AND included = 1')).toBe(0)

    // Back to its category, both ways. Changing the category never changes the choice.
    expect(updateTransaction(ctx, gift, { counting: 'include', categoryId: categoryId(ctx, 'General shopping') })).toMatchObject({ counting: 'include', counted: true })
    updateTransaction(ctx, desk, { counting: 'category' })
    updateTransaction(ctx, gift, { counting: 'category' })
    expect([state(ctx, desk), state(ctx, gift)]).toEqual([
      ['category', false, false],
      ['category', false, false],
    ])
    expect(money(ctx)).toEqual([700, 0])
    // `counting` wins over the older field sent with it.
    expect(updateTransaction(ctx, desk, { counting: 'include', notCounted: true })).toMatchObject({ counting: 'include', notCounted: false })
  })
})

describe('R6, R7: a transfer category with the switch off', () => {
  it('still leaves out a transfer inside the ledger and one waiting for its other side, and no `counting` changes that', () => {
    const { ctx, chequing, savings, add } = ledger()
    const out = add('2026-09-05', -20_000, 'To savings', null, { transferAccountId: savings })
    const into = getTransaction(ctx, out).transferPairId!
    const waiting = add('2026-09-06', -3_000, 'To savings later')
    fileLegacy(ctx, waiting, 'Transfer')
    ctx.q.run('UPDATE transactions SET transfer_account_id = ? WHERE ledger_id = @ledger AND id = ?', savings, waiting)
    expect(getTransaction(ctx, waiting)).toMatchObject({ transferWaiting: true, counted: false })
    const transfer = categoryId(ctx, 'Transfer')
    expect(getCategory(ctx, transfer)).toMatchObject({ kind: 'transfer', excludeFromTotals: true })

    expect(updateCategory(ctx, transfer, { excludeFromTotals: false })).toMatchObject({ kind: 'transfer', excludeFromTotals: false })
    expect(money(ctx)).toEqual([0, 0])
    expect(leftOut(ctx)).toEqual([['transfer', 'Transfer', -3_000, 3]])
    expect([out, into, waiting].map((id) => getTransaction(ctx, id).counted)).toEqual([false, false, false])

    // Sent to a transfer inside the ledger, or one that waits: left aside.
    for (const id of [out, into, waiting]) expect(updateTransaction(ctx, id, { counting: 'include' })).toMatchObject({ counting: 'category', counted: false, notCounted: false })
    expect(bulkUpdate(ctx, { ids: [out, waiting], counting: 'exclude' })).toEqual({ updated: 2 })
    expect([out, waiting].map((id) => getTransaction(ctx, id).counting)).toEqual(['category', 'category'])
    expect(money(ctx)).toEqual([0, 0])
    // Made as a transfer with it sent: left aside on both sides.
    const made = add('2026-09-07', -500, 'To savings again', null, { transferAccountId: savings, counting: 'include' })
    expect([made, getTransaction(ctx, made).transferPairId!].map((id) => getTransaction(ctx, id).counting)).toEqual(['category', 'category'])
    expect(chequing).not.toBe(savings)
  })
})

describe('R8, R10, R11: a transfer with a record in another ledger, in a transfer category with the switch off', () => {
  it('counts money out as spending in one ledger and money in as income in the other, each on its transfer category’s line, fee and all', () => {
    const w = world()
    // $103.00 leaves Chequing with a $3.00 fee, and $100.00 reaches Joint.
    const out = w.bank(w.personal, w.chequing, -10_300)
    const into = w.bank(w.family, w.joint, 10_000, '2026-09-21')
    updateTransaction(w.personal, out, { transferPairId: into, transferFeeMinor: 300 }, w.across)
    // As before the switch: neither ledger counts it.
    expect([money(w.personal), money(w.family)]).toEqual([
      [0, 0],
      [0, 0],
    ])
    expect([state(w.personal, out), state(w.family, into)]).toEqual([
      ['category', false, false],
      ['category', false, false],
    ])

    w.exclude(w.personal, 'Transfer', false)
    expect(money(w.personal)).toEqual([10_300, 0])
    expect(periodSummary(w.personal, ...SEPTEMBER).expenses.flatMap((g) => g.categories.map((c) => [g.name, c.name, c.amountMinor]))).toEqual([['Transfers', 'Transfer', 10_300]])
    expect(getTransaction(w.personal, out)).toMatchObject({ counting: 'category', counted: true, transferFeeMinor: 300 })
    // Each ledger decides for its own side.
    expect(money(w.family)).toEqual([0, 0])
    expect(leftOut(w.family)).toEqual([['transfer', 'Transfer', 10_000, 1]])

    w.exclude(w.family, 'Transfer', false)
    expect(money(w.family)).toEqual([0, 10_000])
    expect(periodSummary(w.family, ...SEPTEMBER).income.map((c) => [c.name, c.amountMinor])).toEqual([['Transfer', 10_000]])
    expect(leftOut(w.family)).toEqual([])
    // The Excluded tag's filter is for expenses and income: a transfer is in neither state of it.
    expect(listed(w.personal, { notCounted: 'true' })).toEqual([])
    // Exclude by hand leaves this side out again.
    expect(updateTransaction(w.personal, out, { counting: 'exclude' })).toMatchObject({ counting: 'exclude', counted: false, notCounted: true })
    expect([money(w.personal), money(w.family)]).toEqual([
      [0, 0],
      [0, 10_000],
    ])
  })
})

describe('R8: a transfer with a record in another ledger, in a transfer category with the switch on', () => {
  it('counts in the ledger whose side is set to Include, and only there', () => {
    const w = world()
    const { out, into } = w.linked()
    expect(updateTransaction(w.family, into, { counting: 'include' })).toMatchObject({ counting: 'include', counted: true, categoryId: categoryId(w.family, 'Transfer') })
    expect([money(w.personal), money(w.family)]).toEqual([
      [0, 0],
      [0, 10_000],
    ])
    expect(getTransaction(w.personal, out)).toMatchObject({ counting: 'category', counted: false })
    expect(periodSummary(w.family, ...SEPTEMBER).income.map((c) => [c.name, c.amountMinor])).toEqual([['Transfer', 10_000]])
  })

  it('with no category takes the transfer default, and set to Include counts under Uncategorized', () => {
    const w = world()
    const { out } = w.linked()
    w.personal.q.run('UPDATE transactions SET category_id = NULL, category_source = NULL WHERE ledger_id = @ledger AND id = ?', out)
    expect(getTransaction(w.personal, out)).toMatchObject({ categoryId: null, counting: 'category', counted: false })
    expect(money(w.personal)).toEqual([0, 0])
    expect(leftOut(w.personal)).toEqual([['transfer', 'Transfer', -10_000, 1]])

    expect(updateTransaction(w.personal, out, { counting: 'include' })).toMatchObject({ counting: 'include', counted: true })
    expect(money(w.personal)).toEqual([10_000, 0])
    expect(periodSummary(w.personal, ...SEPTEMBER).expenses.flatMap((g) => g.categories.map((c) => [g.name, c.name, c.amountMinor]))).toEqual([['Other', 'Uncategorized', 10_000]])
    // In an expense category it takes the transfer default too: left out unless set to Include.
    updateTransaction(w.personal, out, { counting: 'category' })
    w.personal.q.run('UPDATE transactions SET category_id = ? WHERE ledger_id = @ledger AND id = ?', categoryId(w.personal, 'Groceries'), out)
    expect([getTransaction(w.personal, out).counted, money(w.personal)]).toEqual([false, [0, 0]])
  })
})

describe('R9: a key limited to one of the two ledgers', () => {
  it('reads the same `counted` and totals as the app, and may set `counting` on its own side', () => {
    const w = world()
    const { out, into } = w.linked()
    w.exclude(w.personal, 'Transfer', false)
    const keyed = w.only(w.personal)
    expect(getTransaction(keyed, out)).toMatchObject({ counted: true, counting: 'category', transferLedger: null })
    expect(getTransaction(w.personal, out)).toMatchObject({ counted: true, counting: 'category', transferLedger: { slug: 'family' } })
    expect(money(keyed)).toEqual(money(w.personal))
    expect(money(keyed)).toEqual([10_000, 0])

    // With no way to the other ledger: only this ledger's side changes.
    expect(status(() => updateTransaction(keyed, out, { counting: 'exclude' }))).toEqual([200, ''])
    expect(getTransaction(keyed, out)).toMatchObject({ counting: 'exclude', counted: false, transferPairId: into })
    expect(money(keyed)).toEqual([0, 0])
    expect(getTransaction(w.family, into)).toMatchObject({ counting: 'category', transferPairId: out })
    expect(bulkUpdate(keyed, { ids: [out], counting: 'include' })).toEqual({ updated: 1 })
    expect(money(keyed)).toEqual([10_000, 0])
  })
})

describe('R18: pairing and ending a transfer', () => {
  it('pairing by the app clears a record’s Exclude or Include: a card payment the matching pairs, and a record found as a transfer’s other side', () => {
    const ctx = testStorage().registry.defaultContext()
    const chequing = makeAccount(ctx)
    const card = makeAccount(ctx, 'Visa', 'credit')
    const synced = (accountId: number, amountMinor: number, payee: string, counting: string) =>
      insertTransaction(ctx, transactionCreateSchema.parse({ accountId, date: '2026-09-20', amountMinor, payee, counting }), { origin: 'sync', skipRecurring: true, suggestion: null })
    const payment = synced(card, 50_000, 'PAYMENT - THANK YOU', 'include')
    const withdrawal = synced(chequing, -50_000, 'Visa payment', 'exclude')
    const alone = synced(card, 1_234, 'PAYMENT RECEIVED', 'include')
    expect([payment, withdrawal].map((id) => state(ctx, id)[0])).toEqual(['include', 'exclude'])
    expect(matchTransactions(ctx).payments).toBe(1)
    expect(getTransaction(ctx, payment)).toMatchObject({ transferPairId: withdrawal, counting: 'category', counted: false })
    expect(getTransaction(ctx, withdrawal)).toMatchObject({ transferPairId: payment, counting: 'category', counted: false })
    // One with nothing to pair keeps its choice.
    expect(getTransaction(ctx, alone)).toMatchObject({ transferPairId: null, counting: 'include' })

    // An expense set to Include becomes a transfer, and finds a record set to Include as its other side.
    const savings = makeAccount(ctx, 'Savings', 'savings')
    const out = synced(chequing, -5_000, 'Moved', 'include')
    const arrived = synced(savings, 5_000, 'Deposit', 'include')
    expect(updateTransaction(ctx, out, { transferAccountId: savings })).toMatchObject({ transferPairId: arrived, counting: 'category', counted: false })
    expect(getTransaction(ctx, arrived)).toMatchObject({ transferPairId: out, counting: 'category', counted: false })
    // Unlinked: both follow their categories, and count again.
    updateTransaction(ctx, out, { transferPairId: null })
    expect([out, arrived].map((id) => state(ctx, id))).toEqual([
      ['category', true, false],
      ['category', true, false],
    ])
  })

  it('linking across ledgers clears it on both records, keeps a `counting` sent with the link, and unlinking clears it again', () => {
    const w = world()
    const out = w.bank(w.personal, w.chequing, -10_000)
    const into = w.bank(w.family, w.joint, 10_000, '2026-09-21')
    updateTransaction(w.personal, out, { counting: 'exclude' })
    updateTransaction(w.family, into, { counting: 'include' })
    // Linked with nothing said: both follow their categories.
    updateTransaction(w.personal, out, { transferPairId: into }, w.across)
    expect([state(w.personal, out), state(w.family, into)]).toEqual([
      ['category', false, false],
      ['category', false, false],
    ])
    updateTransaction(w.personal, out, { transferPairId: null }, w.across)

    // Linked with `counting` in the same request: this side keeps it, as a record added with the link does.
    expect(updateTransaction(w.personal, out, { transferPairId: into, counting: 'include' }, w.across)).toMatchObject({ transferPairId: into, counting: 'include', counted: true })
    expect(state(w.family, into)).toEqual(['category', false, false])
    expect(money(w.personal)).toEqual([10_000, 0])
    updateTransaction(w.family, into, { counting: 'include' })
    // Unlinked: both are expenses or income that follow their categories.
    updateTransaction(w.personal, out, { transferPairId: null }, w.across)
    expect([getTransaction(w.personal, out), getTransaction(w.family, into)].map((t) => [t.transferPairId, t.counting, t.counted])).toEqual([
      [null, 'category', true],
      [null, 'category', true],
    ])
    const other = w.bank(w.family, w.joint, 2_500, '2026-09-22')
    const added = insertTransaction(
      w.personal,
      transactionCreateSchema.parse({ accountId: w.chequing, date: '2026-09-22', amountMinor: -2_500, payee: 'Sent', transferPairId: other, counting: 'include' }),
      { skipRecurring: true, suggestion: null, across: w.across },
    )
    expect(getTransaction(w.personal, added)).toMatchObject({ transferPairId: other, counting: 'include', counted: true })
  })
})

describe('R13: one split into categories', () => {
  it('counts each part by its own category, and Exclude or Include applies to every part', () => {
    const { ctx, add, exclude } = ledger()
    exclude('General shopping')
    const trip = add('2026-09-10', -10_000, 'Costco')
    setParts(ctx, trip, [
      { categoryId: categoryId(ctx, 'Groceries'), amountMinor: -6_000 },
      { categoryId: categoryId(ctx, 'General shopping'), amountMinor: -4_000 },
    ])
    expect(money(ctx)).toEqual([6_000, 0])
    expect(leftOut(ctx)).toEqual([['category', 'General shopping', -4_000, 1]])
    expect(state(ctx, trip)).toEqual(['category', true, false])
    expect(listed(ctx, { notCounted: 'true' })).toEqual([trip])
    expect(exportRows(ctx).map((r) => [r.category, r.amountMinor, r.notCounted])).toEqual([
      ['Groceries', -6_000, ''],
      ['General shopping', -4_000, 'yes'],
    ])

    updateTransaction(ctx, trip, { counting: 'include' })
    expect(money(ctx)).toEqual([10_000, 0])
    expect(listed(ctx, { notCounted: 'true' })).toEqual([])
    updateTransaction(ctx, trip, { counting: 'exclude' })
    expect(money(ctx)).toEqual([0, 0])
    expect(leftOut(ctx).map((r) => r[0])).toEqual(['notCounted', 'notCounted'])
    expect(exportRows(ctx).map((r) => r.notCounted)).toEqual(['yes', 'yes'])
  })
})

describe('R14: a refund linked to a bill', () => {
  it('isn’t counted while the bill follows an excluded category, and Include on the bill counts both', () => {
    const { ctx, add, exclude } = ledger()
    const shoes = add('2026-09-10', -10_000, 'Shoes', 'General shopping')
    const back = add('2026-09-12', 2_500, 'Shoes')
    setLinks(ctx, back, [{ transactionId: shoes, kind: 'refund', amountMinor: 2_500 }])
    expect(money(ctx)).toEqual([7_500, 0])

    exclude('General shopping')
    expect(money(ctx)).toEqual([0, 0])
    expect(leftOut(ctx)).toEqual([['category', 'General shopping', -7_500, 2]])
    expect([shoes, back].map((id) => getTransaction(ctx, id).counted)).toEqual([false, false])

    updateTransaction(ctx, shoes, { counting: 'include' })
    expect(money(ctx)).toEqual([7_500, 0])
    expect([shoes, back].map((id) => getTransaction(ctx, id).counted)).toEqual([true, true])
    expect(leftOut(ctx)).toEqual([])
    // The refund set to Exclude takes its line out, as before.
    updateTransaction(ctx, back, { counting: 'exclude' })
    expect(money(ctx)).toEqual([10_000, 0])
  })

  it('is less spending, not income, when the bill is in a transfer category that counts', () => {
    const { ctx, add, exclude } = ledger()
    const bill = add('2026-09-10', -5_000, 'Old transfer')
    fileLegacy(ctx, bill, 'Transfer')
    exclude('Transfer', false)
    expect(money(ctx)).toEqual([5_000, 0])
    const back = add('2026-09-12', 2_000, 'Old transfer back')
    setLinks(ctx, back, [{ transactionId: bill, kind: 'refund', amountMinor: 2_000 }])
    const p = periodSummary(ctx, ...SEPTEMBER)
    expect([p.spentMinor, p.incomeMinor, p.income, p.labels.unlabelledSpentMinor]).toEqual([3_000, 0, [], 3_000])
    expect(p.expenses.flatMap((g) => g.categories.map((c) => [c.name, c.amountMinor]))).toEqual([['Transfer', 3_000]])
    expect(listed(ctx, { labelId: 'none' }).sort((a, b) => a - b)).toEqual([bill, back])
  })
})

describe('R15: a share of a payment split between ledgers', () => {
  it('never counts, can’t be set to Include, and its category can’t have the switch turned off', () => {
    const w = world()
    const payment = w.bank(w.personal, w.visa, 9_000)
    fileLegacy(w.personal, payment)
    setSplit(w.personal, w.ctxOf, payment, { shares: [{ ledger: 'family', amountMinor: 3_000 }] }, { actor: TESTER, usable: null })
    const share = w.family.q.pluck<number>('SELECT id FROM transactions WHERE ledger_id = @ledger AND split_of = ?', payment)!
    const given = w.personal.q.pluck<number>('SELECT id FROM transactions WHERE ledger_id = @ledger AND split_of = ?', payment)!
    const cards = getTransaction(w.family, share).categoryId!
    expect(getCategory(w.family, cards)).toMatchObject({ name: 'Credit card payment', kind: 'transfer', excludeFromTotals: true })

    expect(status(() => updateTransaction(w.family, share, { counting: 'include' }))).toEqual([409, 'A share of a split payment never counts, so it can’t be set to count.'])
    expect(status(() => updateCategory(w.family, cards, { excludeFromTotals: false }))[0]).toBe(409)
    expect(status(() => updateCategory(w.personal, getTransaction(w.personal, given).categoryId!, { excludeFromTotals: false }))[0]).toBe(409)
    expect(getCategory(w.family, cards).excludeFromTotals).toBe(true)
    // Many at once: a share is skipped.
    expect(bulkUpdate(w.family, { ids: [share], counting: 'include' })).toEqual({ updated: 1 })
    expect(state(w.family, share)).toEqual(['category', false, false])

    // Whatever its category's switch says (set here past the guard), a share doesn't count.
    w.family.q.run('UPDATE categories SET off_totals = 0 WHERE ledger_id = @ledger AND id = ?', cards)
    w.personal.q.run('UPDATE categories SET off_totals = 0 WHERE ledger_id = @ledger AND exclude_from_totals = 1')
    expect(getCategory(w.family, cards).excludeFromTotals).toBe(false)
    expect([money(w.family), money(w.personal)]).toEqual([
      [0, 0],
      [0, 9_000],
    ])
    expect([getTransaction(w.family, share).counted, getTransaction(w.personal, given).counted]).toEqual([false, false])
    expect(leftOut(w.family)).toEqual([['transfer', 'Credit card payment', 3_000, 1]])
  })
})

describe('section 4: the older `notCounted`', () => {
  it('excludes with true, takes only an Exclude off with false, and is left aside on every transfer', () => {
    const w = world()
    const a = addTx(w.personal, w.chequing, '2026-09-02', -4_000, 'Loblaws')
    expect(updateTransaction(w.personal, a, { notCounted: true })).toMatchObject({ notCounted: true, counting: 'exclude', counted: false })
    expect(updateTransaction(w.personal, a, { notCounted: false })).toMatchObject({ notCounted: false, counting: 'category', counted: true })
    // false never takes an Include off, and true replaces one.
    updateTransaction(w.personal, a, { counting: 'include' })
    expect(updateTransaction(w.personal, a, { notCounted: false })).toMatchObject({ notCounted: false, counting: 'include' })
    expect(bulkUpdate(w.personal, { ids: [a], notCounted: false })).toEqual({ updated: 1 })
    expect(getTransaction(w.personal, a).counting).toBe('include')
    expect(updateTransaction(w.personal, a, { notCounted: true })).toMatchObject({ notCounted: true, counting: 'exclude' })
    updateTransaction(w.personal, a, { notCounted: false })

    // A transfer with another ledger's record: the older field changes nothing, one at a time or many at once.
    const { out } = w.linked()
    updateTransaction(w.personal, out, { counting: 'include' })
    expect(updateTransaction(w.personal, out, { notCounted: true })).toMatchObject({ notCounted: false, counting: 'include' })
    expect(bulkUpdate(w.personal, { ids: [a, out], notCounted: true })).toEqual({ updated: 2 })
    expect([a, out].map((id) => getTransaction(w.personal, id).counting)).toEqual(['exclude', 'include'])
    updateTransaction(w.personal, out, { counting: 'exclude' })
    expect(updateTransaction(w.personal, out, { notCounted: false })).toMatchObject({ notCounted: true, counting: 'exclude' })
    // The new field, many at once, does reach it.
    expect(bulkUpdate(w.personal, { ids: [a, out], counting: 'category' })).toEqual({ updated: 2 })
    expect([a, out].map((id) => getTransaction(w.personal, id).counting)).toEqual(['category', 'category'])
  })
})

describe('R3, R4: a category’s switch and its kind', () => {
  it('a switch never set differently follows a new kind, one that was set stays, and it is stored only when it isn’t the kind’s default', () => {
    const { ctx, storage } = ledger()
    const plain = createCategory(ctx, { name: 'Plain' })
    const moving = createCategory(ctx, { name: 'Moving money', kind: 'transfer' })
    const work = createCategory(ctx, { name: 'Work', excludeFromTotals: true })
    expect([plain, moving, work].map((c) => [c.kind, c.excludeFromTotals, stored(storage, c.id)])).toEqual([
      ['expense', false, null],
      ['transfer', true, null],
      ['expense', true, 1],
    ])
    // Never set: it follows its kind, both ways.
    expect(updateCategory(ctx, plain.id, { kind: 'transfer' })).toMatchObject({ kind: 'transfer', excludeFromTotals: true })
    expect(updateCategory(ctx, plain.id, { kind: 'income' })).toMatchObject({ kind: 'income', isIncome: true, excludeFromTotals: false })
    expect(stored(storage, plain.id)).toBeNull()
    // Set: it stays through a change of kind.
    expect(updateCategory(ctx, work.id, { kind: 'income' })).toMatchObject({ kind: 'income', excludeFromTotals: true })
    expect(stored(storage, work.id)).toBe(1)
    expect(updateCategory(ctx, moving.id, { excludeFromTotals: false })).toMatchObject({ kind: 'transfer', excludeFromTotals: false })
    expect(stored(storage, moving.id)).toBe(0)
    expect(updateCategory(ctx, moving.id, { name: 'Moved' })).toMatchObject({ name: 'Moved', kind: 'transfer', excludeFromTotals: false })
    expect(updateCategory(ctx, moving.id, { kind: 'expense' })).toMatchObject({ kind: 'expense', excludeFromTotals: false })
    // It is now the kind's default, so it is no longer stored.
    expect(stored(storage, moving.id)).toBeNull()
    // Both sent: each is taken.
    expect(updateCategory(ctx, moving.id, { kind: 'transfer', excludeFromTotals: false })).toMatchObject({ kind: 'transfer', excludeFromTotals: false })
    expect(updateCategory(ctx, moving.id, { excludeFromTotals: true })).toMatchObject({ kind: 'transfer', excludeFromTotals: true })
    expect(stored(storage, moving.id)).toBeNull()
    // The switch no longer says the kind.
    expect(createCategory(ctx, { name: 'Old way', excludeFromTotals: true }).kind).toBe('expense')
  })

  it('is the shared category’s in the shared list, for every ledger on it', () => {
    const w = sharedWorld({ now: '2026-09-25T12:00:00Z' })
    const made = createCatalogCategory(w.storage, { name: 'Work', excludeFromTotals: true })
    expect(made).toMatchObject({ kind: 'expense', excludeFromTotals: true })
    expect([w.personal, w.family].map((ctx) => getCategory(ctx, made.id).excludeFromTotals)).toEqual([true, true])
    expect(updateCatalogCategory(w.storage, made.id, { kind: 'transfer' })).toMatchObject({ kind: 'transfer', excludeFromTotals: true })
    expect(stored(w.storage, made.id)).toBeNull()
    const transfer = categoryId(w.personal, 'Transfer')
    expect(updateCatalogCategory(w.storage, transfer, { excludeFromTotals: false })).toMatchObject({ kind: 'transfer', excludeFromTotals: false })
    expect(listCatalog(w.storage).categories.find((c) => c.id === transfer)).toMatchObject({ kind: 'transfer', excludeFromTotals: false })
    expect([w.personal, w.family].map((ctx) => listCategories(ctx).categories.find((c) => c.id === transfer)!.excludeFromTotals)).toEqual([false, false])
    expect(updateCatalogCategory(w.storage, transfer, { kind: 'expense' })).toMatchObject({ kind: 'expense', excludeFromTotals: false })
    expect(stored(w.storage, transfer)).toBeNull()
  })
})

describe('R21: the list by label', () => {
  it('is the records whose lines the label’s total counts, for every label and for none, in every state', () => {
    const w = world()
    const { personal: ctx } = w
    const add = (amountMinor: number, payee: string, category?: string | null, counting?: Counting) => {
      const id = addTx(ctx, w.chequing, '2026-09-10', amountMinor, payee, { categoryId: category ? categoryId(ctx, category) : null })
      if (counting) updateTransaction(ctx, id, { counting })
      return id
    }
    // Groceries and Fuel are Needs, Dine out and General shopping are Wants. Fuel and Dine out are excluded.
    // Plain and Work have no label, and Work is excluded. Transfer has no label and counts. Savings is a Need and counts.
    createCategory(ctx, { name: 'Plain' })
    createCategory(ctx, { name: 'Work', excludeFromTotals: true })
    w.exclude(ctx, 'Fuel', true)
    w.exclude(ctx, 'Dine out', true)
    w.exclude(ctx, 'Transfer', false)
    const needs = ctx.q.pluck<number>("SELECT id FROM ledger_labels WHERE ledger_id = @ledger AND name = 'Needs'")!
    updateCategory(ctx, categoryId(ctx, 'Savings & investments'), { excludeFromTotals: false, labelIds: [needs] })

    for (const category of ['Groceries', 'Fuel', 'Dine out', 'General shopping', 'Plain', 'Work', 'Salary', null]) {
      for (const counting of [undefined, 'exclude', 'include'] as const) {
        add(-1_000, `${category} out ${counting}`, category, counting)
        add(700, `${category} in ${counting}`, category, counting)
      }
    }
    // What looks like a transfer.
    ctx.q.run('UPDATE transactions SET transfer_hint = 1 WHERE ledger_id = @ledger AND id = ?', add(-300, 'Hinted', 'Groceries'))
    // Split into categories, in each state.
    for (const counting of [undefined, 'exclude', 'include'] as const) {
      const split = add(-9_000, `Split ${counting}`)
      setParts(ctx, split, [
        { categoryId: categoryId(ctx, 'Groceries'), amountMinor: -4_000 },
        { categoryId: categoryId(ctx, 'Dine out'), amountMinor: -3_000 },
        { categoryId: categoryId(ctx, 'Work'), amountMinor: -1_500 },
        { categoryId: null, amountMinor: -500 },
      ])
      if (counting) updateTransaction(ctx, split, { counting })
    }
    // A refund linked in full to a bill, where the bill counts, follows an excluded category, and is set to Include in one.
    for (const [category, counting] of [['Groceries', undefined], ['Fuel', undefined], ['Fuel', 'include'], ['Work', 'include'], ['Plain', 'exclude'], [null, undefined]] as const) {
      const bill = add(-5_000, `Bill ${category} ${counting}`, category, counting)
      setLinks(ctx, add(2_000, `Refund ${category} ${counting}`), [{ transactionId: bill, kind: 'refund', amountMinor: 2_000 }])
    }
    // A transfer inside the ledger, in a transfer category that counts.
    const savings = makeAccount(ctx, 'Savings', 'savings')
    addTx(ctx, w.chequing, '2026-09-11', -2_000, 'To savings', { transferAccountId: savings })
    // A record with no other side in a transfer category that counts, without a label.
    const old = add(-150, 'Old transfer')
    fileLegacy(ctx, old, 'Transfer')
    // A refund of it is less spending there.
    setLinks(ctx, add(100, 'Refund old transfer'), [{ transactionId: old, kind: 'refund', amountMinor: 100 }])
    // One that names its other account and waits for its other side, in that category: never counted.
    const waiting = add(-3_000, 'Waiting')
    fileLegacy(ctx, waiting, 'Transfer')
    ctx.q.run('UPDATE transactions SET transfer_account_id = ? WHERE ledger_id = @ledger AND id = ?', savings, waiting)
    // Transfers with another ledger's records: in a transfer category that counts, without a label and with one, both ways,
    // set by hand, in the transfer category that is excluded, and with no category.
    const side = (amountMinor: number, category: string | null, counting?: Counting) => {
      const mine = w.bank(ctx, w.chequing, amountMinor)
      const theirs = w.bank(w.family, w.joint, -amountMinor, '2026-09-21')
      updateTransaction(ctx, mine, { transferPairId: theirs, ...(counting ? { counting } : {}) }, w.across)
      ctx.q.run("UPDATE transactions SET category_id = ?, category_source = 'user' WHERE ledger_id = @ledger AND id = ?", category && categoryId(ctx, category), mine)
      return mine
    }
    for (const amount of [-10_000, 8_000]) {
      for (const category of ['Transfer', 'Savings & investments', 'Credit card payment', 'Groceries', null]) {
        for (const counting of [undefined, 'exclude', 'include'] as const) side(amount, category, counting)
      }
    }

    // What the label's total adds up: the lines that count, in categories with the label.
    const counted = (labelId: number) =>
      ctx.q.column<number>(
        `SELECT DISTINCT x.id FROM transaction_lines x JOIN ledger_categories c ON c.id = x.category_id AND c.ledger_id = x.ledger_id
           JOIN category_labels cl ON cl.category_id = c.id
         WHERE x.ledger_id = @ledger AND ${countable('x', 'c')} AND cl.label_id = ? AND x.id IN (SELECT id FROM transactions WHERE ledger_id = @ledger) ORDER BY x.id`,
        labelId,
      )
    // And spending that counts in categories with no label, or in none.
    const unlabelled = ctx.q.column<number>(
      `SELECT DISTINCT t.id FROM transaction_lines t LEFT JOIN ledger_categories c ON c.id = t.category_id AND c.ledger_id = t.ledger_id
       WHERE t.ledger_id = @ledger AND ${countable()} AND ${IS_SPENDING} AND NOT EXISTS (SELECT 1 FROM category_labels cl WHERE cl.category_id = c.id)
         AND t.id IN (SELECT id FROM transactions WHERE ledger_id = @ledger) ORDER BY t.id`,
    )
    const all = (query: Record<string, string>) => listed(ctx, { ...query, limit: '200' }).sort((a, b) => a - b)
    const labels = ctx.q.all<{ id: number; name: string }>('SELECT id, name FROM ledger_labels WHERE ledger_id = @ledger ORDER BY id')
    expect(labels.map((l) => l.name)).toEqual(['Needs', 'Wants'])
    for (const l of labels) {
      expect(counted(l.id).length, l.name).toBeGreaterThan(5)
      expect(all({ labelId: String(l.id) }), l.name).toEqual(counted(l.id))
    }
    expect(unlabelled.length).toBeGreaterThan(15)
    expect(all({ labelId: 'none' })).toEqual(unlabelled)
    // The fixture has each state in what counts and in what doesn't.
    const names = (ids: number[]) => ids.map((id) => getTransaction(ctx, id).payee)
    expect(names(counted(needs))).toEqual(expect.arrayContaining(['Groceries out undefined', 'Fuel out include', 'Split undefined', 'Refund Fuel include', 'Refund Groceries undefined']))
    expect(names(counted(needs))).not.toEqual(expect.arrayContaining(['Fuel out undefined']))
    expect(names(unlabelled)).toEqual(expect.arrayContaining(['Plain out undefined', 'Work out include', 'null out undefined', 'Old transfer', 'Refund old transfer', 'Refund Work include', 'Refund null undefined']))
    expect(names(all({ labelId: 'none' }))).not.toContain('Waiting')
    // The totals are those lines' money.
    const sums = periodSummary(ctx, ...SEPTEMBER).labels
    expect(sums.items.find((i) => i.labelId === needs)!.spentMinor).toBeGreaterThan(0)
    expect(sums.unlabelledSpentMinor).toBeGreaterThan(0)
  })
})

describe('R17: moving records and copying a category list', () => {
  it('a record moved to another ledger keeps its Exclude or Include', () => {
    const w = world()
    const add = (payee: string, counting?: Counting) => {
      const id = addTx(w.personal, w.visa, '2026-09-10', -1_000, payee, { categoryId: categoryId(w.personal, 'Groceries') })
      if (counting) updateTransaction(w.personal, id, { counting })
      return id
    }
    const ids = [add('Follows'), add('Excluded', 'exclude'), add('Included', 'include')]
    w.exclude(w.family, 'Groceries', true)
    moveTransactions(w.personal, w.ctxOf, { ids, to: w.family.ledger.id }, TESTER)
    // In the other ledger each follows that ledger's category of the same name, unless it was set by hand.
    expect(ids.map((id) => state(w.family, id))).toEqual([
      ['category', false, false],
      ['exclude', false, true],
      ['include', true, false],
    ])
    expect(money(w.family)).toEqual([1_000, 0])
  })

  it('a move that brings a transfer’s two sides into one ledger clears their Exclude and Include (R6)', () => {
    const w = world()
    const out = w.bank(w.personal, w.visa, -10_000)
    const into = w.bank(w.family, w.joint, 10_000, '2026-09-21')
    updateTransaction(w.personal, out, { transferPairId: into }, w.across)
    updateTransaction(w.personal, out, { counting: 'exclude' })
    updateTransaction(w.family, into, { counting: 'include' })
    expect([state(w.personal, out), state(w.family, into)]).toEqual([
      ['exclude', false, true],
      ['include', true, false],
    ])
    moveTransactions(w.personal, w.ctxOf, { ids: [out], to: w.family.ledger.id }, TESTER)
    expect(getTransaction(w.family, out).transferPairId).toBe(into)
    expect([out, into].map((id) => state(w.family, id))).toEqual([
      ['category', false, false],
      ['category', false, false],
    ])
    expect(listed(w.family, { notCounted: 'true' })).toEqual([])
  })

  it('leaving the shared list and joining it keep each category’s switch', () => {
    const w = sharedWorld({ now: '2026-09-25T12:00:00Z' })
    const { storage, personal: ctx } = w
    updateCatalogCategory(storage, categoryId(ctx, 'Fuel'), { excludeFromTotals: true })
    updateCatalogCategory(storage, categoryId(ctx, 'Transfer'), { excludeFromTotals: false })
    const switches = (at: AppContext) => Object.fromEntries(listCategories(at).categories.map((c) => [c.name, [c.kind, c.excludeFromTotals]]))
    const shared = switches(ctx)
    expect([shared.Fuel, shared.Transfer, shared.Groceries, shared['Credit card payment']]).toEqual([
      ['expense', true],
      ['transfer', false],
      ['expense', false],
      ['transfer', true],
    ])
    leaveSharedList(ctx)
    expect(switches(ctx)).toEqual(shared)
    // Copied as stored: a category at its kind's default still follows its kind.
    expect(['Fuel', 'Transfer', 'Groceries', 'Credit card payment'].map((name) => stored(storage, categoryId(ctx, name)))).toEqual([1, 0, null, null])

    // Its own categories that the shared list doesn't have are added there with their switches.
    createCategory(ctx, { name: 'Work', excludeFromTotals: true })
    createCategory(ctx, { name: 'Between ledgers', kind: 'transfer', excludeFromTotals: false })
    createCategory(ctx, { name: 'Hobby' })
    joinSharedList(storage, ctx)
    const joined = switches(ctx)
    expect([joined.Work, joined['Between ledgers'], joined.Hobby, joined.Fuel, joined.Transfer]).toEqual([
      ['expense', true],
      ['transfer', false],
      ['expense', false],
      ['expense', true],
      ['transfer', false],
    ])
    expect(switches(w.family).Work).toEqual(['expense', true])
    expect(stored(storage, categoryId(ctx, 'Hobby'))).toBeNull()
  })
})

describe('R16: recurring detection', () => {
  it('suggests nothing from records their category excludes, and does once they count', () => {
    const { ctx, add, exclude } = ledger()
    exclude('Software & media')
    const ids = ['2026-05-20', '2026-06-20', '2026-07-20', '2026-08-20', '2026-09-20'].map((date) => add(date, -2_099, 'NETFLIX.COM', 'Software & media'))
    expect(detectRecurring(ctx).created).toBe(0)
    bulkUpdate(ctx, { ids, counting: 'include' })
    expect(detectRecurring(ctx).created).toBe(1)
  })
})
