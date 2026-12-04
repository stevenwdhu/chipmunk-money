import { describe, expect, it } from 'vitest'
import { accountTransactionPageSchema, type AccountTransaction } from '@chipmunk/shared'
import { categoryId, makeAccount } from '../test/helpers'
import { addTx } from '../test/transaction-twins'
import { expectNoCrossLedgerReferences, expectPartsSumToAccount, sharedWorld, TESTER } from '../test/shared-accounts'
import { getAccount, setBalance } from './accounts'
import type { AppContext } from './context'
import { moveTransactions } from './moves'
import { listCategories } from './categories'
import { deleteTransaction, getTransaction, listAccountTransactions, updateTransaction } from './transactions'

/**
 * The all-ledgers list of a shared account: its rows in every ledger that has it, with the account's
 * running balance. Personal is Visa's home. The rows Family and Trip hold got there by a real move.
 */

const status = (fn: () => unknown) => {
  try {
    fn()
  } catch (e) {
    const err = e as { status?: number; message: string }
    return { status: err.status, message: err.message }
  }
  throw new Error('Expected it to be refused')
}

/** What an item has, and no more: nothing of another ledger's but names. */
const KEYS = ['amountMinor', 'balanceAfterMinor', 'category', 'categoryColor', 'currency', 'date', 'datetime', 'here', 'id', 'ledger', 'name', 'notes', 'origin', 'payee', 'payeeName', 'split', 'splitByCategory', 'status', 'tags', 'transaction', 'transfer', 'transferDiscountMinor', 'transferFeeMinor']

function world(shareWith: Array<'family' | 'trip'>) {
  const w = sharedWorld({ shareWith, opening: -1_000 })
  const { personal, family, trip } = w
  const move = (ids: number[], to: AppContext) => moveTransactions(personal, w.ctxOf, { ids, to: to.ledger.id }, TESTER)
  // Two on one day, so the order within it counts. A balance recorded between them and the later rows.
  const rows = {
    cafe: w.addTx(personal, '2026-07-03', -450, { payee: 'Corner Cafe' }),
    market: w.addTx(personal, '2026-07-20', -3_200, { payee: 'Market' }),
    shoes: w.addTx(personal, '2026-08-02', -9_000, { payee: 'Shoes' }),
    gas: w.addTx(personal, '2026-08-02', -6_100, { payee: 'Gas Bar' }),
    refund: w.addTx(personal, '2026-08-10', 2_000, { payee: 'Shoes' }),
    books: w.addTx(personal, '2026-09-14', -1_500, { payee: 'Book Shop' }),
    gone: w.addTx(personal, '2026-09-20', -700, { payee: 'Pizza' }),
  }
  setBalance(personal, w.visa, { date: '2026-07-31', balanceMinor: -5_000 })
  move([rows.market, rows.gas, rows.gone], family)
  updateTransaction(family, rows.market, { categoryId: categoryId(family, 'Groceries'), notes: 'Week’s food' })
  deleteTransaction(family, rows.gone)
  if (shareWith.includes('trip')) move([rows.shoes, rows.refund], trip)
  const parts = expectPartsSumToAccount(w.storage, w.visa)
  expectNoCrossLedgerReferences(w.storage)
  /** Every page, `limit` at a time. */
  const pages = (ctx: AppContext, q: { from?: string; to?: string; limit?: number } = {}, allowed: readonly string[] | null = null) => {
    const items: AccountTransaction[] = []
    let count = 0
    for (let cursor: string | undefined; ; count++) {
      const page = listAccountTransactions(ctx, w.ctxOf, w.visa, { ...q, cursor }, allowed)
      expect(accountTransactionPageSchema.parse(page)).toEqual(page)
      items.push(...page.items)
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    return { items, pages: count + 1 }
  }
  return { ...w, rows, parts, pages }
}

describe('the all-ledgers list of a shared account', () => {
  for (const shareWith of [['family'], ['family', 'trip']] as Array<Array<'family' | 'trip'>>) {
    it(`lists every ledger’s rows, newest first, ending at the account’s total, a page at a time (${shareWith.length + 1} ledgers)`, () => {
      const w = world(shareWith)
      const { personal, family, rows, parts } = w
      const holder = (id: number) => (id === rows.market || id === rows.gas ? 'family' : shareWith.includes('trip') && (id === rows.shoes || id === rows.refund) ? 'trip' : 'personal')

      const { items, pages } = w.pages(personal, { limit: 2 })
      expect(pages).toBe(3)
      // As a credit card's register lists them: by date, then the order they were added. Not the deleted one.
      expect(items.map((t) => t.id)).toEqual([rows.books, rows.refund, rows.gas, rows.shoes, rows.market, rows.cafe])
      expect(items.map((t) => t.ledger.slug)).toEqual(items.map((t) => holder(t.id)))
      expect(items.map((t) => t.here)).toEqual(items.map((t) => holder(t.id) === 'personal'))
      for (const t of items) expect(Object.keys(t).sort()).toEqual(KEYS)
      // The running balance is the account's total, like the bank's statement.
      expect(parts.totalMinor).toBe(getAccount(personal, w.visa).sharing!.totalBalanceMinor)
      expect(items[0]!.balanceAfterMinor).toBe(parts.totalMinor)
      items.slice(1).forEach((t, i) => expect(t.balanceAfterMinor, `after ${t.payee}`).toBe(items[i]!.balanceAfterMinor - items[i]!.amountMinor))
      // Family's row: its category by name and its notes. No item has an id of Family's but its own (KEYS).
      expect(items.find((t) => t.id === rows.market)).toMatchObject({
        ledger: { slug: 'family', name: 'Family' },
        category: 'Groceries',
        notes: 'Week’s food',
        payee: 'Market',
        payeeName: 'Market',
        amountMinor: -3_200,
        status: 'cleared',
        origin: 'manual',
      })

      // Every row's record in full, as its own ledger gives it.
      for (const t of items) expect(t.transaction).toEqual(getTransaction({ personal, family, trip: w.trip }[t.ledger.slug as 'personal'], t.id))
      // The same list in Family, `here` the other way.
      const fromFamily = w.pages(family, { limit: 4 })
      expect(fromFamily.pages).toBe(2)
      expect(fromFamily.items).toEqual(items.map((t) => ({ ...t, here: t.ledger.slug === 'family' })))

      // Between dates, still the account's running balance: the rows after them taken off.
      const august = w.pages(personal, { from: '2026-08-01', to: '2026-08-31' }).items
      expect(august).toEqual(items.filter((t) => t.date >= '2026-08-01' && t.date <= '2026-08-31'))

      expect(status(() => listAccountTransactions(personal, w.ctxOf, w.visa, { cursor: 'nope' }, null))).toEqual({ status: 400, message: 'Invalid cursor' })
      expectNoCrossLedgerReferences(w.storage)
    })
  }

  it('is for a shared account, and for a caller allowed in two or more of the ledgers that have it', () => {
    const w = world(['family', 'trip'])
    const { personal, family, trip } = w
    const chequing = makeAccount(personal, 'Chequing')
    expect(status(() => listAccountTransactions(personal, w.ctxOf, chequing, {}, null))).toEqual({
      status: 409,
      message: 'Chequing isn’t shared, so all its transactions are in this ledger.',
    })
    const refused = { status: 403, message: 'This key can’t see every ledger that has Visa' }
    expect(status(() => listAccountTransactions(personal, w.ctxOf, w.visa, {}, [personal.ledger.id]))).toEqual(refused)
    expect(status(() => listAccountTransactions(personal, w.ctxOf, w.visa, {}, [personal.ledger.id, 'elsewhere']))).toEqual(refused)

    // Two of the three: their rows only, a page at a time, each once, ending at the two ledgers' parts.
    const some = [personal.ledger.id, family.ledger.id]
    const { items, pages } = w.pages(family, { limit: 3 }, some)
    expect(pages).toBe(2)
    expect(items.map((t) => t.id)).toEqual([w.rows.books, w.rows.gas, w.rows.market, w.rows.cafe])
    expect(items.map((t) => t.ledger.slug)).toEqual(['personal', 'family', 'family', 'personal'])
    expect(JSON.stringify(items)).not.toMatch(/Shoes|[Tt]rip/)
    expect(items[0]!.balanceAfterMinor).toBe(w.parts.parts.personal! + w.parts.parts.family!)
    items.slice(1).forEach((t, i) => expect(t.balanceAfterMinor, `after ${t.payee}`).toBe(items[i]!.balanceAfterMinor - items[i]!.amountMinor))
    for (const t of items) expect(t.transaction).toEqual(getTransaction(t.here ? family : personal, t.id))
    // Between dates: Trip's rows after them aren't taken off either.
    expect(w.pages(family, { to: '2026-08-05' }, some).items).toEqual(items.slice(1))
    // The account's total goes by the same ledgers.
    expect(getAccount({ ...family, usable: some }, w.visa).sharing!.totalBalanceMinor).toBe(items[0]!.balanceAfterMinor)
    expect(getAccount(family, w.visa).sharing!.totalBalanceMinor).toBe(w.parts.totalMinor)
    expect(listAccountTransactions(trip, w.ctxOf, w.visa, {}, [personal.ledger.id, family.ledger.id, trip.ledger.id]).items).toHaveLength(6)

    // A ledger that doesn't have the account doesn't find it.
    const two = world(['family'])
    expect(status(() => listAccountTransactions(two.trip, two.ctxOf, two.visa, {}, null))).toEqual({ status: 404, message: 'Account not found' })
  })

  it('has this ledger’s rows in full, and every row’s category colour, tags and transfer', () => {
    const w = world(['family'])
    const { personal, family, trip, rows } = w
    const joint = makeAccount(family, 'Joint')
    const cash = makeAccount(trip, 'Trip Cash')
    const across = { ctxOf: w.ctxOf, actor: TESTER }
    updateTransaction(family, rows.market, { tags: ['Weekly', 'Food'] })
    // A transfer inside Family, one across to Trip (which doesn't have Visa), and one waiting on Joint.
    updateTransaction(family, rows.gas, { transferPairId: addTx(family, joint, '2026-08-02', 6_100, 'TRANSFER') })
    const into = addTx(trip, cash, '2026-09-14', 1_500, 'TRANSFER')
    updateTransaction(personal, rows.books, { transferPairId: into }, across)
    const waits = w.addTx(family, '2026-08-05', -2_500, { payee: 'Savings' })
    family.q.run('UPDATE transactions SET transfer_account_id = ? WHERE ledger_id = @ledger AND id = ?', joint, waits)

    const items = w.pages(personal).items
    const of = (id: number) => items.find((t) => t.id === id)!
    for (const t of items) expect(t.transaction).toEqual(getTransaction(t.here ? personal : family, t.id))
    const { groups, categories } = listCategories(family)
    const groceries = categories.find((c) => c.name === 'Groceries')!
    expect(of(rows.market)).toMatchObject({ category: 'Groceries', categoryColor: groups.find((g) => g.id === groceries.groupId)!.color, tags: ['food', 'weekly'], transfer: null })
    expect(of(rows.market).tags).toEqual(getTransaction(family, rows.market).tags.map((g) => g.name))
    expect(of(rows.cafe)).toMatchObject({ category: null, categoryColor: null, tags: [], transfer: null })
    expect(of(rows.gas).transfer).toEqual({ account: { id: joint, name: 'Joint' }, ledger: { slug: 'family', name: 'Family' } })
    expect(of(rows.books).transfer).toEqual({ account: { id: cash, name: 'Trip Cash' }, ledger: { slug: 'trip', name: 'Trip' } })
    expect(of(waits).transfer).toEqual({ account: { id: joint, name: 'Joint' }, ledger: { slug: 'family', name: 'Family' } })
    // The running balance is still the account's total.
    expect(items[0]!.balanceAfterMinor).toBe(getAccount(personal, w.visa).sharing!.totalBalanceMinor)
    items.slice(1).forEach((t, i) => expect(t.balanceAfterMinor).toBe(items[i]!.balanceAfterMinor - items[i]!.amountMinor))

    // A key that can't use Trip: still a transfer, but nothing of its other side.
    const limited = w.pages(family, {}, [personal.ledger.id, family.ledger.id]).items
    expect(limited.find((t) => t.id === rows.books)!.transfer).toEqual({ account: null, ledger: null })
    expect(limited.find((t) => t.id === rows.gas)!.transaction).toEqual(getTransaction(family, rows.gas))
    expectNoCrossLedgerReferences(w.storage)
  })
})
