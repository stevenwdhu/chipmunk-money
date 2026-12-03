import { HTTPException } from 'hono/http-exception'
import { describe, expect, it, vi } from 'vitest'
import { addDays, recurringCreateSchema, transactionCreateSchema } from '@chipmunk/shared'
import type { LlmCategorizer } from '../ai/types'
import { runDailyJobs } from '../jobs'
import { categoryId, makeAccount } from '../test/helpers'
import { expectNoCrossLedgerReferences, expectPartsSumToAccount, sharedWorld, TESTER } from '../test/shared-accounts'
import { ledgerRows } from '../test/world'
import { balancesAt } from './accounts'
import { leaveSharedList } from './catalog'
import { createTag, setCategoryEnabled, updateTag, upsertTags } from './categories'
import { historySuggestion, learn } from './categorize'
import type { AppContext } from './context'
import { aiJobStatus, categorizeUncategorized } from './import'
import { setLinks } from './links'
import { matchTransactions } from './matching'
import { MOVE_LIMIT, moveTransactions, type MoveInput } from './moves'
import { addPayment, confirmRecurring, createRecurring, detectRecurring, getRecurring, listRecurring, updateRecurring } from './recurring'
import { payeeKeyOf } from './payee-namer'
import { periodSummary } from './reports'
import { createTransaction, deleteTransaction, getTransaction, insertTransaction, updateTransaction } from './transactions'

// The real categorizing, its calls recorded: what a move hands it.
vi.mock('./import', async (importOriginal) => {
  const real = await importOriginal<typeof import('./import')>()
  return { ...real, categorizeUncategorized: vi.fn(real.categorizeUncategorized) }
})

/**
 * Moving transactions between the ledgers that have a shared account (moves.ts), in three ledgers:
 * Personal is Visa's home, Family has it, and Trip has it only when the test shares it.
 */

type Origin = 'manual' | 'import' | 'sync'

function world(opts: Parameters<typeof sharedWorld>[0] = {}) {
  const w = sharedWorld(opts)
  /** A row a ledger holds, Visa's unless `account` says, entered as by hand unless `origin` says. */
  const row = (
    ctx: AppContext,
    date: string,
    amount: number,
    more: { payee?: string; account?: number; category?: string; source?: string; origin?: Origin; batch?: number; externalId?: string } = {},
  ) => {
    const category = more.category ? categoryId(ctx, more.category) : null
    return Number(
      ctx.q.run(
        `INSERT INTO transactions (ledger_id, account_id, date, amount_minor, payee, payee_key, category_id, category_source, origin, import_batch_id, external_id)
         VALUES (@ledger, @account, @date, @amount, @payee, lower(@payee), @category, @source, @origin, @batch, @externalId)`,
        {
          account: more.account ?? w.visa,
          date,
          amount,
          payee: more.payee ?? 'Shop',
          category,
          source: category ? (more.source ?? 'user') : null,
          origin: more.origin ?? 'manual',
          batch: more.batch ?? null,
          externalId: more.externalId ?? null,
        },
      ).lastInsertRowid,
    )
  }
  const move = (from: AppContext, ids: number[], to: AppContext, more: Partial<MoveInput> = {}) => moveTransactions(from, w.ctxOf, { ids, to: to.ledger.id, ...more }, TESTER)
  /** What every move leaves: the parts sum to the account, and nothing refers across ledgers. */
  const check = () => {
    const parts = expectPartsSumToAccount(w.storage, w.visa)
    expectNoCrossLedgerReferences(w.storage)
    return parts
  }
  /** Every row of these ledgers, activity included. */
  const everything = (...ctxs: AppContext[]) => ctxs.map((c) => ledgerRows(w.storage.sqlite, c.ledger.id))
  return { ...w, row, move, check, everything }
}

/** A 400 with this message. */
function refused(fn: () => unknown, message: string | RegExp) {
  let error: unknown
  try {
    fn()
  } catch (err) {
    error = err
  }
  expect(error).toBeInstanceOf(HTTPException)
  expect((error as HTTPException).status).toBe(400)
  if (typeof message === 'string') expect((error as HTTPException).message).toBe(message)
  else expect((error as HTTPException).message).toMatch(message)
}

const ai = (asked: string[], category = 'Dine out'): LlmCategorizer => async (req) => {
  asked.push(req.payee)
  return { category, confidence: 0.9, slot: 'primary', model: 'm' }
}
const settle = () => new Promise((r) => setTimeout(r, 20))

describe('moving transactions: categories', () => {
  it('keeps a category the other ledger uses too, takes the one of the same name, or leaves none', () => {
    const w = world()
    const { personal, family } = w
    const groceries = w.row(personal, '2026-09-01', -4000, { category: 'Groceries' })
    // Off in Family: none there, for Family to categorize.
    setCategoryEnabled(family, categoryId(family, 'Dine out'), { enabled: false })
    const dineOut = w.row(personal, '2026-09-02', -2500, { category: 'Dine out', source: 'history' })
    const none = w.row(personal, '2026-09-03', -1000)
    expect(w.move(personal, [groceries, dineOut, none], family)).toMatchObject({ moved: 3, recategorized: 1 })
    expect(getTransaction(family, groceries)).toMatchObject({ categoryId: categoryId(personal, 'Groceries'), categorySource: 'user' })
    expect(getTransaction(family, dineOut)).toMatchObject({ categoryId: null, categorySource: null, needsReview: false })
    expect(getTransaction(family, none).categoryId).toBeNull()
    w.check()

    // On its own list, Family has a Groceries of its own: the same name, as it was said.
    leaveSharedList(family)
    expect(categoryId(family, 'Groceries')).not.toBe(categoryId(personal, 'Groceries'))
    const more = w.row(personal, '2026-09-04', -3000, { category: 'Groceries', source: 'history' })
    expect(w.move(personal, [more], family)).toMatchObject({ moved: 1, recategorized: 0 })
    expect(getTransaction(family, more)).toMatchObject({ categoryId: categoryId(family, 'Groceries'), categorySource: 'history' })
    w.check()
  })

  it('gives a card payment or transfer the other ledger’s card payment category, never none', () => {
    const w = world({ shareWith: ['family', 'trip'] })
    const { personal, family, trip } = w
    const payment = w.row(personal, '2026-09-05', 5000, { payee: 'Payment thank you', category: 'Credit card payment', source: 'rule' })
    const transfer = w.row(personal, '2026-09-06', 2000, { payee: 'From savings', category: 'Transfer', source: 'history' })
    setCategoryEnabled(family, categoryId(family, 'Transfer'), { enabled: false })
    const summary = () => periodSummary(family, '2026-09-01', '2026-09-30')
    const totals = summary()
    expect(w.move(personal, [payment, transfer], family)).toMatchObject({ moved: 2, recategorized: 1 })
    const card = categoryId(family, 'Credit card payment')
    expect(getTransaction(family, payment)).toMatchObject({ categoryId: card, categorySource: 'user' })
    // Transfer is off in Family: its card payment category instead, as yours.
    expect(getTransaction(family, transfer)).toMatchObject({ categoryId: card, categorySource: 'user' })
    // Never income in Family, nor spending.
    expect(summary()).toMatchObject({ incomeMinor: totals.incomeMinor, spentMinor: totals.spentMinor })
    w.check()

    // A ledger with no category left out of totals can't take it.
    for (const id of trip.q.column<number>('SELECT id FROM ledger_categories WHERE ledger_id = @ledger AND exclude_from_totals = 1')) {
      setCategoryEnabled(trip, id, { enabled: false })
    }
    const before = w.everything(family, trip)
    refused(() => w.move(family, [payment], trip), `Trip has no category for card payments, so Payment thank you ($50.00 on 2026-09-05) can’t move there.`)
    expect(w.everything(family, trip)).toEqual(before)
  })

  it('has AI categorize what’s left without a category, after the commit, or leaves it to the caller', async () => {
    const asked: string[] = []
    const w = world({ llm: ai(asked) })
    const { personal, family } = w
    const cafe = w.row(personal, '2026-09-03', -1000, { payee: 'Corner Cafe' })
    const other = w.row(personal, '2026-09-04', -1500, { payee: 'Bean Bar' })

    // Deferred: the ids come back, and nothing is asked.
    const deferred = w.move(personal, [other], family, { defer: true })
    expect(deferred.deferred).toEqual([other])
    await settle()
    expect(asked).toEqual([])
    expect(aiJobStatus(family).running).toBe(false)
    expect(getTransaction(family, other).categoryId).toBeNull()

    // A dry run asks nothing either.
    expect(w.move(personal, [cafe], family, { dryRun: true }).deferred).toBeNull()
    await settle()
    expect(asked).toEqual([])

    expect(w.move(personal, [cafe], family).deferred).toBeNull()
    await settle()
    expect(asked).toEqual(['Corner Cafe'])
    expect(getTransaction(family, cafe)).toMatchObject({ categoryId: categoryId(family, 'Dine out'), categorySource: 'ai' })
    w.check()
  })

  it('gives a row left without a category the other ledger’s history suggestion, as a synced row gets, with AI off', () => {
    const w = world()
    const { personal, family } = w
    const dineOut = categoryId(family, 'Dine out')
    for (let i = 0; i < 3; i++) learn(family, payeeKeyOf(family, 'Corner Cafe'), -1000, dineOut)
    // Off in Family: Personal's Groceries isn't there, and Family's history says Dine out.
    setCategoryEnabled(family, categoryId(family, 'Groceries'), { enabled: false })
    const none = w.row(personal, '2026-09-03', -1000, { payee: 'Corner Cafe' })
    const off = w.row(personal, '2026-09-04', -1200, { payee: 'Corner Cafe', category: 'Groceries' })
    const unknown = w.row(personal, '2026-09-05', -1500, { payee: 'Bean Bar' })
    const stats = () => family.q.all('SELECT payee_key, category_id, direction, count FROM payee_category_stats WHERE ledger_id = @ledger ORDER BY rowid')
    const learned = stats()

    // What a new synced row of Corner Cafe gets in Family.
    const synced = insertTransaction(
      family,
      transactionCreateSchema.parse({ accountId: w.visa, date: '2026-09-06', amountMinor: -1000, payee: 'Corner Cafe', externalId: 's1' }),
      { origin: 'sync', skipRecurring: true, suggestion: historySuggestion(family, 'Corner Cafe', -1000) },
    )
    const fields = (id: number) => {
      const t = getTransaction(family, id)
      return { categoryId: t.categoryId, categorySource: t.categorySource, categoryConfidence: t.categoryConfidence, needsReview: t.needsReview }
    }
    expect(fields(synced)).toEqual({ categoryId: dineOut, categorySource: 'history', categoryConfidence: 1, needsReview: true })

    const result = w.move(personal, [none, off, unknown], family, { defer: true })
    // Two of them are in another category than they were: none, and Groceries, both Dine out now.
    expect(result).toMatchObject({ moved: 3, recategorized: 2 })
    expect(fields(none)).toEqual(fields(synced))
    expect(fields(off)).toEqual(fields(synced))
    // No history for it: none, for AI (off here).
    expect(fields(unknown)).toEqual({ categoryId: null, categorySource: null, categoryConfidence: null, needsReview: false })
    expect(result.deferred).toEqual([unknown])
    // Family's history isn't taught anything by it.
    expect(stats()).toEqual(learned)
    w.check()
  })

  it('hands categorizing the rows the other ledger’s matching cleared, which a card credit stays out of', async () => {
    for (const defer of [false, true]) {
      const asked: string[] = []
      const w = world({ llm: ai(asked) })
      const { personal, family } = w
      // A credit from Sport Store on the card, which Family's matching called a card payment.
      const credit = w.row(family, '2026-09-20', 3000, { payee: 'Sport Store', category: 'Credit card payment', source: 'rule', origin: 'sync', externalId: 'c1' })
      // A purchase there moves in: smaller than the credit, so not its refund, but a merchant the card buys from.
      const purchase = w.row(personal, '2026-09-10', -1000, { payee: 'Sport Store', category: 'Groceries' })
      const categorize = vi.mocked(categorizeUncategorized)
      categorize.mockClear()

      const result = w.move(personal, [purchase], family, { defer })
      expect(result.matched).toEqual({ refunds: 0, transfers: 0, payments: 0, cleared: 1 })
      expect(getTransaction(family, credit)).toMatchObject({ categoryId: null, categorySource: null })
      if (defer) {
        expect(result.deferred).toEqual([credit])
        expect(categorize).not.toHaveBeenCalled()
      } else {
        expect(result.deferred).toBeNull()
        expect(categorize).toHaveBeenCalledTimes(1)
        expect(categorize.mock.calls[0]![0].ledger.id).toBe(family.ledger.id)
        expect(categorize.mock.calls[0]![1]).toEqual({ ids: [credit] })
      }
      await settle()
      // As after a sync: categorizing leaves money onto a card alone unless it's a reward, so it stays uncategorized.
      expect(asked).toEqual([])
      expect(getTransaction(family, credit)).toMatchObject({ categoryId: null, categorySource: null, needsReview: false })
      expect(getTransaction(family, purchase).categoryId).toBe(categoryId(family, 'Groceries'))
      w.check()
    }
  })
})

describe('moving transactions: links, pairs, recurring items, tags', () => {
  it('carries a refund over with its purchase, and keeps the link across the two ledgers when one moves alone', () => {
    const w = world()
    const { personal, family } = w
    const groceries = categoryId(personal, 'Groceries')
    const purchase = w.row(personal, '2026-09-10', -8000, { payee: 'Sport Store', category: 'Groceries' })
    const refund = w.row(personal, '2026-09-15', 2000, { payee: 'Sport Store' })
    setLinks(personal, refund, [{ transactionId: purchase, kind: 'refund', amountMinor: 2000 }])
    expect(getTransaction(personal, refund)).toMatchObject({ categoryId: groceries, categorySource: 'linked' })

    // The refund alone: the dry run says its link is kept, with its purchase in Personal, and changes nothing.
    const before = w.everything(personal, family)
    expect(w.move(personal, [refund], family, { dryRun: true })).toMatchObject({
      moved: 1,
      carried: 0,
      links: [{ moneyIn: refund, moneyOut: purchase, kind: 'refund', amountMinor: 2000, ledger: 'personal' }],
      dropped: { waiting: [], recurring: [] },
    })
    expect(w.everything(personal, family)).toEqual(before)

    // Together, the link comes along and the refund still follows its purchase.
    expect(w.move(personal, [purchase, refund], family)).toMatchObject({ moved: 2, carried: 1, links: [{ moneyIn: refund, moneyOut: purchase, ledger: 'family' }] })
    expect(getTransaction(family, refund)).toMatchObject({
      links: [{ kind: 'refund', transactionId: purchase, amountMinor: 2000 }],
      categoryId: groceries,
      categorySource: 'linked',
    })
    w.check()

    // Back home alone: still linked, across the two ledgers, and it keeps its category as yours (cross-ledger-links.test.ts).
    expect(w.move(family, [refund], personal)).toMatchObject({ moved: 1, carried: 0, links: [{ moneyIn: refund, moneyOut: purchase, ledger: 'family' }] })
    expect(getTransaction(personal, refund)).toMatchObject({
      links: [{ kind: 'refund', transactionId: purchase, amountMinor: 2000, ledger: { slug: 'family', name: 'Family' } }],
      categoryId: groceries,
      categorySource: 'user',
    })
    expect(getTransaction(family, purchase).links).toMatchObject([{ kind: 'refund', transactionId: refund, amountMinor: 2000, ledger: { slug: 'personal' } }])
    w.check()
  })

  it('keeps every link of a payback when one of its bills moves, and lets go of none', () => {
    const w = world()
    const { personal, family } = w
    const dinner = w.row(personal, '2026-09-20', -6000, { payee: 'Bistro', category: 'Dine out' })
    const lunch = w.row(personal, '2026-09-21', -3000, { payee: 'Cafe', category: 'Dine out' })
    const payback = w.row(personal, '2026-09-22', 4000, { payee: 'Jane e-Transfer' })
    setLinks(personal, payback, [
      { transactionId: dinner, kind: 'payback', amountMinor: 3000 },
      { transactionId: lunch, kind: 'payback', amountMinor: 1000 },
    ])
    const dry = w.move(personal, [dinner], family, { dryRun: true })
    expect(dry.dropped).toEqual({ waiting: [], recurring: [] })
    expect(dry.links).toEqual([{ moneyIn: payback, moneyOut: dinner, kind: 'payback', amountMinor: 3000, ledger: 'personal' }])
    expect(w.move(personal, [dinner], family)).toMatchObject({ links: dry.links })
    // Linked in full to two bills still, one of them Family's now: no category of its own, as before.
    expect(getTransaction(personal, payback)).toMatchObject({
      links: [
        { transactionId: dinner, amountMinor: 3000, ledger: { slug: 'family' } },
        { transactionId: lunch, amountMinor: 1000, ledger: null },
      ],
      categoryId: null,
      categorySource: 'linked',
    })
    w.check()
  })

  it('keeps a card payment paired with its withdrawal, across the two ledgers, and the other ledger’s matching leaves it alone', () => {
    const w = world()
    const { personal, family } = w
    const chequing = makeAccount(personal, 'TD Chequing')
    const joint = makeAccount(family, 'Joint Chequing')
    const payment = w.row(personal, '2026-09-20', 50_000, { payee: 'PAYMENT - THANK YOU', origin: 'sync', externalId: 'p1' })
    const withdrawal = w.row(personal, '2026-09-20', -50_000, { payee: 'TD VISA PREAUTH PYMT', account: chequing, origin: 'sync' })
    expect(matchTransactions(personal)).toMatchObject({ transfers: 1 })
    const theirs = w.row(family, '2026-09-21', -50_000, { payee: 'VISA PAYMENT', account: joint, origin: 'sync' })

    expect(w.move(personal, [payment], family)).toMatchObject({
      moved: 1,
      transfers: [{ id: payment, pairId: withdrawal, ledger: 'personal' }],
      dropped: { waiting: [] },
      matched: { transfers: 0, refunds: 0, payments: 0, cleared: 0 },
    })
    // Still the withdrawal's other side, a matched transfer across the two ledgers, each in its own ledger's category.
    expect(getTransaction(family, payment)).toMatchObject({
      transferPairId: withdrawal,
      transferLedger: { slug: 'personal', name: 'Personal' },
      transferAccountId: chequing,
      transferMatched: true,
      categoryId: categoryId(family, 'Credit card payment'),
      categorySource: 'user',
    })
    expect(getTransaction(personal, withdrawal)).toMatchObject({
      transferPairId: payment,
      transferLedger: { slug: 'family', name: 'Family' },
      transferAccountId: w.visa,
      transferMatched: true,
      categoryId: categoryId(personal, 'Credit card payment'),
    })
    // Family's own withdrawal is nobody's other side: the payment has one.
    expect(getTransaction(family, theirs).transferPairId).toBeNull()
    expect(
      personal.q.pluck('SELECT count(*) FROM transfer_rejections WHERE out_id IN (SELECT id FROM transactions WHERE ledger_id = @ledger AND id = ?)', withdrawal),
    ).toBe(0)
    w.check()

    // Back to Personal, where its other side is: an ordinary transfer inside the ledger again.
    expect(w.move(family, [payment], personal).transfers).toEqual([{ id: payment, pairId: withdrawal, ledger: 'personal' }])
    expect(getTransaction(personal, payment)).toMatchObject({ transferPairId: withdrawal, transferLedger: null, transferAccountId: chequing, transferMatched: true })
    expect(getTransaction(personal, withdrawal)).toMatchObject({ transferPairId: payment, transferLedger: null, transferAccountId: w.visa })
    w.check()
  })

  it('takes a payment off its recurring item when only the rows go (plain), and the other ledger’s item takes it', async () => {
    const w = world()
    const { personal, family } = w
    const add = (date: string) =>
      createTransaction(personal, transactionCreateSchema.parse({ accountId: w.visa, date, amountMinor: -1199, payee: 'SPOTIFY' }), { useAi: false })
    const subs = categoryId(personal, 'Software & media')
    const mine = createRecurring(
      personal,
      recurringCreateSchema.parse({ payee: 'SPOTIFY', expectedAmountMinor: -1199, cadence: 'monthly', anchorDate: '2026-07-05', categoryId: subs, accountId: w.visa }),
    )
    const pays = [await add('2026-07-05'), await add('2026-08-05'), await add('2026-09-05')]
    expect(getRecurring(personal, mine.id)).toMatchObject({ occurrences: 3, nextDueDate: '2026-10-05' })
    expect(getTransaction(personal, pays[2]!.id)).toMatchObject({ recurringItemId: mine.id, categoryId: subs })
    const theirs = createRecurring(family, recurringCreateSchema.parse({ payee: 'SPOTIFY', expectedAmountMinor: -1199, cadence: 'monthly', anchorDate: '2026-09-05' }))

    const moved = pays[2]!.id
    expect(w.move(personal, [moved], family, { plain: true })).toMatchObject({ moved: 1, recurringDetached: 1, recurringItems: [], dropped: { recurring: [{ id: moved, itemId: mine.id }] } })
    expect(getRecurring(personal, mine.id)).toMatchObject({ occurrences: 2, nextDueDate: '2026-09-05' })
    expect(getTransaction(family, moved)).toMatchObject({ recurringItemId: theirs.id })
    expect(getRecurring(family, theirs.id)).toMatchObject({ occurrences: 1, nextDueDate: '2026-10-05' })
    w.check()
  })

  it('gives back a plan’s payment from before your history, and reopens a paid-off plan, when only the rows go (plain)', async () => {
    const w = world()
    const { personal, family } = w
    const add = (date: string, amountMinor: number, payee: string) =>
      createTransaction(personal, transactionCreateSchema.parse({ accountId: w.visa, date, amountMinor, payee }), { useAi: false, skipRecurring: true })

    // Five payments of $100, three found, and you said four were paid: the down payment was one of them.
    const down = await add('2026-07-10', -30_000, 'AFFIRM')
    for (const date of ['2026-07-15', '2026-08-15', '2026-09-15']) await add(date, -10_000, 'AFFIRM')
    const sofa = createRecurring(
      personal,
      recurringCreateSchema.parse({ payee: 'AFFIRM', name: 'Sofa', expectedAmountMinor: -10_000, cadence: 'monthly', anchorDate: '2026-07-15', totalPayments: 5, accountId: w.visa }),
    )
    updateRecurring(personal, sofa.id, { paidPayments: 4 })
    expect(addPayment(personal, sofa.id, down.id)).toMatchObject({ paidPayments: 4, remainingPayments: 1 })
    expect(w.move(personal, [down.id], family, { plain: true })).toMatchObject({ recurringDetached: 1 })
    // Still four paid: the one from before your history counts as paid before again.
    expect(getRecurring(personal, sofa.id)).toMatchObject({ paidPayments: 4, remainingPayments: 1, occurrences: 3 })

    // Four payments, all made: the plan ended. Without its last one it's back on.
    const pays = []
    for (const date of ['2026-06-02', '2026-06-16', '2026-06-30', '2026-07-14']) pays.push(await add(date, -2500, 'KLARNA*SHOP'))
    detectRecurring(personal)
    const klarna = confirmRecurring(personal, listRecurring(personal, 'suggested').find((r) => r.expectedAmountMinor === -2500)!.id)
    expect(klarna).toMatchObject({ status: 'ended', paidPayments: 4 })
    w.move(personal, [pays[3]!.id], family, { plain: true })
    expect(getRecurring(personal, klarna.id)).toMatchObject({ status: 'active', paidPayments: 3, nextDueDate: '2026-07-14' })
    w.check()
  })

  it('moves tags by name, clears the import batch and the bank payloads, and is then not found where it was', () => {
    const w = world()
    const { personal, family } = w
    const batch = Number(personal.q.run("INSERT INTO import_batches (ledger_id, account_id, file_name, row_count) VALUES (@ledger, ?, 'visa.csv', 1)", w.visa).lastInsertRowid)
    const tx = w.row(personal, '2026-09-10', -700, { origin: 'import', batch })
    updateTransaction(personal, tx, { tags: ['trip', 'work'] })
    const [trip] = upsertTags(personal, ['trip'])
    updateTag(personal, trip!, { color: '#e11d48' })
    createTag(family, 'work')
    personal.q.run("INSERT INTO bank_payloads (account_id, provider, remote_id, transaction_id, event, payload) VALUES (?, 'plaid', 'r1', ?, 'added', '{}')", w.visa, tx)

    expect(w.move(personal, [tx], family)).toMatchObject({ moved: 1, tagsCreated: 1 })
    expect(getTransaction(family, tx).tags.map((t) => [t.name, t.color])).toEqual([
      ['trip', '#e11d48'],
      ['work', null],
    ])
    expect(family.q.pluck('SELECT import_batch_id FROM transactions WHERE ledger_id = @ledger AND id = ?', tx)).toBeNull()
    // The batch stays where the import was made, and so does the payload, now pointing at no row.
    expect(personal.q.pluck('SELECT count(*) FROM import_batches WHERE ledger_id = @ledger AND id = ?', batch)).toBe(1)
    expect(personal.q.all('SELECT remote_id, transaction_id FROM bank_payloads WHERE account_id IN (SELECT id FROM ledger_accounts WHERE ledger_id = @ledger)')).toEqual([
      { remote_id: 'r1', transaction_id: null },
    ])
    expect(() => getTransaction(personal, tx)).toThrow('Transaction not found')
    // Its tags stay in Personal, with no row.
    expect(personal.q.column('SELECT name FROM tags WHERE ledger_id = @ledger ORDER BY name')).toEqual(['trip', 'work'])
    w.check()
  })
})

describe('moving transactions: what is refused', () => {
  it('refuses a deleted row, another ledger’s row, a missing one, an unshared account, an archived or non-member ledger, all with nothing changed', () => {
    const w = world()
    const { personal, family, trip, storage } = w
    const mine = w.row(personal, '2026-09-10', -700)
    const theirs = w.row(family, '2026-09-11', -800)
    const gone = w.row(personal, '2026-09-12', -900)
    deleteTransaction(personal, gone)
    const cash = makeAccount(personal, 'Cash', 'cash')
    const onCash = w.row(personal, '2026-09-13', -1000, { account: cash, payee: 'Kiosk' })
    const before = w.everything(personal, family, trip)

    // Another ledger's and one that doesn't exist: the same answer.
    refused(() => w.move(personal, [mine, theirs], family), `There’s no transaction ${theirs} in Personal to move.`)
    refused(() => w.move(personal, [mine, 999_999], family), 'There’s no transaction 999999 in Personal to move.')
    refused(() => w.move(personal, [gone], family), 'Shop (-$9.00 on 2026-09-12) is deleted. Restore it to move it.')
    refused(() => w.move(personal, [onCash], family), 'Cash isn’t shared with Family, so Kiosk (-$10.00 on 2026-09-13) can’t move there.')
    refused(() => w.move(personal, [mine], trip), 'Visa isn’t shared with Trip, so Shop (-$7.00 on 2026-09-10) can’t move there.')
    refused(() => w.move(personal, [mine], personal), 'They’re in Personal already.')
    refused(() => w.move(personal, [], family), 'Pick the transactions to move.')
    storage.registry.update(family.ledger.id, { archived: true })
    refused(() => w.move(personal, [mine], family), 'Family is archived. Restore it to move transactions to it.')
    expect(w.everything(personal, family, trip)).toEqual(before)
  })

  // A thousand rows take seconds on a slow machine.
  it('moves 1000 at a time, and refuses 1001', { timeout: 30_000 }, () => {
    const w = world()
    const { personal, family } = w
    const ids = personal.q.transaction(() => Array.from({ length: MOVE_LIMIT + 1 }, (_, i) => w.row(personal, addDays('2026-01-01', i % 270), -100 - i)))
    const before = w.everything(personal, family)
    refused(() => w.move(personal, ids, family), 'Move at most 1000 transactions at a time.')
    expect(w.everything(personal, family)).toEqual(before)
    expect(w.move(personal, ids.slice(0, MOVE_LIMIT), family)).toMatchObject({ moved: MOVE_LIMIT })
    expect(family.q.pluck('SELECT count(*) FROM transactions WHERE ledger_id = @ledger')).toBe(MOVE_LIMIT)
    w.check()
  })
})

describe('moving transactions: a recurring item goes with its payments', () => {
  /** Personal's monthly item on Visa with a payment each month from July to September, on the day given. */
  async function subscription(w: ReturnType<typeof world>, payee: string, amountMinor: number, day: string, more: Record<string, unknown> = {}) {
    const item = createRecurring(
      w.personal,
      recurringCreateSchema.parse({ payee, expectedAmountMinor: amountMinor, cadence: 'monthly', anchorDate: `2026-07-${day}`, accountId: w.visa, ...more }),
    )
    const pays: number[] = []
    for (const month of ['07', '08', '09']) {
      pays.push((await createTransaction(w.personal, transactionCreateSchema.parse({ accountId: w.visa, date: `2026-${month}-${day}`, amountMinor, payee }), { useAi: false })).id)
    }
    expect(getRecurring(w.personal, item.id)).toMatchObject({ occurrences: 3, nextDueDate: `2026-10-${day}` })
    return { item, pays }
  }
  const dues = (ctx: AppContext, itemId: number) =>
    ctx.q.all(
      'SELECT transaction_id AS id, due_date AS due, one_off AS oneOff FROM recurring_payment_dues WHERE item_id IN (SELECT id FROM recurring_items WHERE ledger_id = @ledger AND id = ?)',
      itemId,
    )

  it('keeps both for a payment that is a transfer’s side: its item comes with it, and its other side stays linked', async () => {
    const w = world()
    const { personal, family } = w
    const chequing = makeAccount(personal, 'TD Chequing')
    const { item, pays } = await subscription(w, 'PAYMENT - THANK YOU', 50_000, '20')
    const outs: number[] = []
    for (const [i, month] of ['07', '08', '09'].entries()) {
      const out = await createTransaction(personal, transactionCreateSchema.parse({ accountId: chequing, date: `2026-${month}-20`, amountMinor: -50_000, payee: 'TD VISA PYMT' }), { useAi: false })
      expect(updateTransaction(personal, pays[i]!, { transferPairId: out.id })).toMatchObject({ transferPairId: out.id, recurringItemId: item.id })
      outs.push(out.id)
    }
    expect(getRecurring(personal, item.id)).toMatchObject({ occurrences: 3, transfer: true })

    expect(w.move(personal, [pays[2]!], family)).toMatchObject({ moved: 3, transfers: pays.map((id, i) => ({ id, pairId: outs[i], ledger: 'personal' })) })
    const [theirs] = listRecurring(family)
    expect(theirs).toMatchObject({ payee: 'PAYMENT - THANK YOU', status: 'active', occurrences: 3, transfer: true, nextDueDate: '2026-10-20' })
    for (const [i, id] of pays.entries()) {
      expect(getTransaction(family, id)).toMatchObject({ recurringItemId: theirs!.id, transferPairId: outs[i], transferLedger: { slug: 'personal' }, categoryId: categoryId(family, 'Credit card payment') })
      expect(getTransaction(personal, outs[i]!)).toMatchObject({ recurringItemId: null, transferPairId: id, categoryId: categoryId(personal, 'Credit card payment') })
    }
    expect(listRecurring(personal)).toEqual([])
    w.check()
  })

  it('moves every payment and the item when one payment is moved, says so in a dry run first, and moves it all back', async () => {
    const w = world()
    const { personal, family } = w
    const subs = categoryId(personal, 'Software & media')
    const { item, pays } = await subscription(w, 'NETFLIX', -1599, '03', { name: 'Netflix', categoryId: subs, amountTolerancePct: 15 })
    // An extra charge you added to it by hand, for August's due date.
    const extra = (await createTransaction(personal, transactionCreateSchema.parse({ accountId: w.visa, date: '2026-08-20', amountMinor: -500, payee: 'NETFLIX' }), { useAi: false })).id
    expect(addPayment(personal, item.id, extra)).toMatchObject({ occurrences: 4, nextDueDate: '2026-10-03' })
    expect(dues(personal, item.id)).toEqual([{ id: extra, due: '2026-08-03', oneOff: 1 }])
    const plain = w.row(personal, '2026-09-10', -2000)
    const before = w.check()
    // Three payments of $15.99 and one of $5.00, and $20.00 besides.
    expect(before.parts).toEqual({ personal: -3 * 1599 - 500 - 2000, family: 0 })

    const whole = { itemId: item.id, item: 'Netflix', payments: 4, left: 0, joined: false }
    const everything = w.everything(personal, family)
    expect(w.move(personal, [pays[1]!], family, { dryRun: true })).toMatchObject({ moved: 4, recurringDetached: 0, recurringItems: [whole], dropped: { recurring: [] } })
    expect(w.everything(personal, family)).toEqual(everything)

    expect(w.move(personal, [pays[1]!], family)).toMatchObject({ moved: 4, recurringDetached: 0, recurringItems: [whole] })
    // Gone where it was, with the other row left. Whole where it went: its settings, schedule, payments, due date and category of the same name.
    expect(listRecurring(personal)).toEqual([])
    expect(getTransaction(personal, plain).id).toBe(plain)
    const theirs = listRecurring(family)
    expect(theirs).toHaveLength(1)
    expect(theirs[0]).toMatchObject({
      name: 'Netflix',
      payee: 'NETFLIX',
      status: 'active',
      origin: 'manual',
      cadence: 'monthly',
      anchorDate: '2026-07-03',
      nextDueDate: '2026-10-03',
      expectedAmountMinor: -1599,
      amountTolerancePct: 15,
      accountId: w.visa,
      categoryId: categoryId(family, 'Software & media'),
      occurrences: 4,
    })
    expect(dues(family, theirs[0]!.id)).toEqual([{ id: extra, due: '2026-08-03', oneOff: 1 }])
    for (const id of [...pays, extra]) {
      expect(getTransaction(family, id)).toMatchObject({ recurringItemId: theirs[0]!.id, categoryId: categoryId(family, 'Software & media'), categorySource: 'recurring' })
    }
    const after = w.check()
    expect(after.parts).toEqual({ personal: -2000, family: -3 * 1599 - 500 })
    expect(after.totalMinor).toBe(before.totalMinor)
    expect(personal.q.column('SELECT summary FROM activity WHERE ledger_id = @ledger ORDER BY id DESC LIMIT 1')).toEqual(['Moved 4 transactions to Family, with the recurring item Netflix'])
    expect(family.q.column('SELECT summary FROM activity WHERE ledger_id = @ledger ORDER BY id DESC LIMIT 1')).toEqual([
      'Personal moved 4 transactions to this ledger, with the recurring item Netflix',
    ])

    // Back again, by its extra payment: the item is Personal's again, as it was, and Family has none.
    expect(w.move(family, [extra], personal)).toMatchObject({ moved: 4, recurringItems: [{ item: 'Netflix', payments: 4, left: 0, joined: false }] })
    expect(listRecurring(family)).toEqual([])
    const mine = listRecurring(personal)
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ name: 'Netflix', nextDueDate: '2026-10-03', anchorDate: '2026-07-03', occurrences: 4, categoryId: subs, accountId: w.visa, amountTolerancePct: 15 })
    expect(dues(personal, mine[0]!.id)).toEqual([{ id: extra, due: '2026-08-03', oneOff: 1 }])
    expect(w.check().parts).toEqual(before.parts)
  })

  it('makes them payments of the other ledger’s own active item for the payee, when it has one', async () => {
    const w = world()
    const { personal, family } = w
    const { item, pays } = await subscription(w, 'SPOTIFY', -1199, '05')
    const theirs = createRecurring(family, recurringCreateSchema.parse({ payee: 'SPOTIFY', name: 'Music', expectedAmountMinor: -1199, cadence: 'monthly', anchorDate: '2026-07-05' }))

    expect(w.move(personal, [pays[2]!], family)).toMatchObject({ moved: 3, recurringItems: [{ itemId: item.id, item: 'SPOTIFY', payments: 3, left: 0, joined: true }] })
    expect(listRecurring(personal)).toEqual([])
    expect(listRecurring(family).map((r) => r.id)).toEqual([theirs.id])
    expect(getRecurring(family, theirs.id)).toMatchObject({ name: 'Music', occurrences: 3, nextDueDate: '2026-10-05' })
    for (const id of pays) expect(getTransaction(family, id).recurringItemId).toBe(theirs.id)
    w.check()
  })

  /** The move is refused, as a dry run and for real, and every row of both ledgers is as it was. */
  function refusedWhole(w: ReturnType<typeof world>, ids: number[], message: string) {
    const before = w.everything(w.personal, w.family)
    refused(() => w.move(w.personal, ids, w.family, { dryRun: true }), message)
    refused(() => w.move(w.personal, ids, w.family), message)
    expect(w.everything(w.personal, w.family)).toEqual(before)
    w.check()
  }
  const noFit = (payee: string) => `Family already has a recurring item for ${payee} that these payments don’t fit. End or change one of the two items, then move them.`

  it('moves nothing when the other ledger’s own item has a payment for the same due dates', async () => {
    const w = world()
    const { personal, family } = w
    // Personal's payments are the older rows: between two at the same amount for a due date, an item takes the older.
    const { pays } = await subscription(w, 'NETFLIX', -1599, '01')
    const theirs = createRecurring(family, recurringCreateSchema.parse({ payee: 'NETFLIX', name: 'Family Netflix', expectedAmountMinor: -1599, cadence: 'monthly', anchorDate: '2026-07-03' }))
    for (const month of ['07', '08', '09']) {
      await createTransaction(family, transactionCreateSchema.parse({ accountId: w.visa, date: `2026-${month}-03`, amountMinor: -1599, payee: 'NETFLIX' }), { useAi: false })
    }
    expect(getRecurring(family, theirs.id)).toMatchObject({ occurrences: 3 })
    // Every picked row stays, the one of no item too.
    const plain = w.row(personal, '2026-09-10', -2000)
    refusedWhole(w, [pays[0]!, plain], noFit('NETFLIX'))

    // With Family's item ended, they go, and the item is made there.
    updateRecurring(family, theirs.id, { status: 'ended' })
    expect(w.move(personal, [pays[0]!, plain], family)).toMatchObject({ moved: 4, recurringItems: [{ payments: 3, left: 0, joined: false }] })
    w.check()
  })

  it('moves nothing when the other ledger’s own item would take only some of the payments', async () => {
    const w = world()
    const { personal, family } = w
    // $12.99 in July, then $15.99: all three are payments of Personal's item, which allows 30%.
    const item = createRecurring(
      personal,
      recurringCreateSchema.parse({ payee: 'NETFLIX', expectedAmountMinor: -1599, cadence: 'monthly', anchorDate: '2026-07-03', amountTolerancePct: 30 }),
    )
    const pays: number[] = []
    for (const [month, amountMinor] of [['07', -1299], ['08', -1599], ['09', -1599]] as const) {
      pays.push((await createTransaction(personal, transactionCreateSchema.parse({ accountId: w.visa, date: `2026-${month}-03`, amountMinor, payee: 'NETFLIX' }), { useAi: false })).id)
    }
    expect(getRecurring(personal, item.id)).toMatchObject({ occurrences: 3 })
    // Family's allows 10%: July's isn't its payment.
    const theirs = createRecurring(family, recurringCreateSchema.parse({ payee: 'NETFLIX', expectedAmountMinor: -1599, cadence: 'monthly', anchorDate: '2026-07-03', amountTolerancePct: 10 }))
    refusedWhole(w, [pays[2]!], noFit('NETFLIX'))

    // Changed to take them all, it does.
    updateRecurring(family, theirs.id, { amountTolerancePct: 30 })
    expect(w.move(personal, [pays[2]!], family)).toMatchObject({ moved: 3, recurringItems: [{ payments: 3, left: 0, joined: true }] })
    expect(listRecurring(family).map((r) => [r.id, r.occurrences])).toEqual([[theirs.id, 3]])
    w.check()
  })

  it('leaves a payment on an account the other ledger doesn’t have, and the item with it', async () => {
    const w = world()
    const { personal, family } = w
    const chequing = makeAccount(personal, 'Chequing', 'chequing', 0, 'TD')
    const item = createRecurring(personal, recurringCreateSchema.parse({ payee: 'GYM', expectedAmountMinor: -4000, cadence: 'monthly', anchorDate: '2026-07-05' }))
    const pay = async (date: string, accountId: number) =>
      (await createTransaction(personal, transactionCreateSchema.parse({ accountId, date, amountMinor: -4000, payee: 'GYM' }), { useAi: false })).id
    const old = await pay('2026-07-05', chequing)
    const pays = [await pay('2026-08-05', w.visa), await pay('2026-09-05', w.visa)]
    expect(getRecurring(personal, item.id)).toMatchObject({ occurrences: 3, nextDueDate: '2026-10-05' })

    expect(w.move(personal, [pays[1]!], family)).toMatchObject({ moved: 2, recurringItems: [{ itemId: item.id, item: 'GYM', payments: 2, left: 1, joined: false }] })
    // Personal keeps the item with July's payment, ended: the next payments are Family's item's. Family has it with the two that moved.
    expect(getRecurring(personal, item.id)).toMatchObject({ status: 'ended', occurrences: 1, nextDueDate: '2026-08-05' })
    expect(getTransaction(personal, old).recurringItemId).toBe(item.id)
    const theirs = listRecurring(family)
    expect(theirs).toHaveLength(1)
    expect(theirs[0]).toMatchObject({ payee: 'GYM', occurrences: 2, nextDueDate: '2026-10-05', accountId: null })
    w.check()

    // Back again: the item Personal kept, ended, takes them and is active again. No second one, and Family has none.
    expect(w.move(family, [pays[0]!], personal)).toMatchObject({ moved: 2, recurringItems: [{ item: 'GYM', payments: 2, left: 0, joined: true }] })
    expect(listRecurring(family)).toEqual([])
    expect(listRecurring(personal).map((r) => r.id)).toEqual([item.id])
    expect(getRecurring(personal, item.id)).toMatchObject({ status: 'active', occurrences: 3, nextDueDate: '2026-10-05' })
    w.check()
  })

  it('leaves an ended item ended when it wouldn’t take every payment that comes, and makes the item beside it', async () => {
    const w = world()
    const { personal, family } = w
    const { pays } = await subscription(w, 'GYM', -4000, '05')
    const ended = createRecurring(family, recurringCreateSchema.parse({ payee: 'GYM', expectedAmountMinor: -9000, cadence: 'monthly', anchorDate: '2026-07-05' }))
    updateRecurring(family, ended.id, { status: 'ended' })

    expect(w.move(personal, [pays[0]!], family)).toMatchObject({ moved: 3, recurringItems: [{ payments: 3, left: 0, joined: false }] })
    expect(getRecurring(family, ended.id)).toMatchObject({ status: 'ended', occurrences: 0 })
    const came = listRecurring(family).find((r) => r.id !== ended.id)!
    expect(came).toMatchObject({ status: 'active', occurrences: 3 })
    w.check()
  })

  it('leaves a moved item behaving as one that never moved when its schedule or amount is changed', async () => {
    // The same item and payments twice: made in Personal and moved to Family, and made in Family.
    const made = async (moved: boolean) => {
      const w = world()
      const ctx = moved ? w.personal : w.family
      const item = createRecurring(ctx, recurringCreateSchema.parse({ payee: 'HYDRO', expectedAmountMinor: -1599, cadence: 'monthly', anchorDate: '2026-07-03', amountTolerancePct: 10 }))
      const pays: number[] = []
      for (const [month, amountMinor] of [['07', -1599], ['08', -1650], ['09', -1700]] as const) {
        pays.push((await createTransaction(ctx, transactionCreateSchema.parse({ accountId: w.visa, date: `2026-${month}-03`, amountMinor, payee: 'HYDRO' }), { useAi: false })).id)
      }
      if (moved) expect(w.move(w.personal, [pays[0]!], w.family)).toMatchObject({ moved: 3, recurringItems: [{ payments: 3, left: 0, joined: false }] })
      const id = moved ? listRecurring(w.family)[0]!.id : item.id
      const now = () => {
        const { id: _, ...settings } = getRecurring(w.family, id)
        return { settings, dues: dues(w.family, id), payments: pays.map((p) => getTransaction(w.family, p)).map((t) => [t.date, t.recurringItemId === id, t.categoryId]) }
      }
      return { w, id, now }
    }
    const [came, native] = [await made(true), await made(false)]
    expect(came.now()).toEqual(native.now())
    expect(came.now()).toMatchObject({ settings: { occurrences: 3, nextDueDate: '2026-10-03' }, dues: [] })
    const changes: Array<Parameters<typeof updateRecurring>[2]> = [
      { nextDueDate: '2026-10-18' },
      { nextDueDate: '2026-10-03' },
      { cadence: 'weekly' },
      { cadence: 'monthly' },
      { expectedAmountMinor: -3000 },
      { expectedAmountMinor: -1650, amountTolerancePct: 2 },
    ]
    for (const change of changes) {
      for (const { w, id } of [came, native]) updateRecurring(w.family, id, change)
      expect(came.now(), JSON.stringify(change)).toEqual(native.now())
    }
    // The amount is still checked: only August's $16.50 is within 2% of $16.50.
    expect(came.now().payments.map((p) => p[1])).toEqual([false, true, false])
    came.w.check()
  })

  it('moves nothing when an instalment plan would come to an active item for the payee, or a plain item to an active plan', async () => {
    const w = world()
    const { personal, family } = w
    // A 6 × $50.00 plan comes to a ledger with a plain monthly item for the payee.
    const plan = await subscription(w, 'KLARNA', -5000, '05', { totalPayments: 6 })
    const plain = createRecurring(family, recurringCreateSchema.parse({ payee: 'KLARNA', expectedAmountMinor: -5000, cadence: 'monthly', anchorDate: '2026-07-05' }))
    refusedWhole(w, [plan.pays[0]!], noFit('KLARNA'))
    // With that one ended, the plan is made there, beside it.
    updateRecurring(family, plain.id, { status: 'ended' })
    expect(w.move(personal, [plan.pays[0]!], family)).toMatchObject({ moved: 3, recurringItems: [{ itemId: plan.item.id, payments: 3, left: 0, joined: false }] })
    expect(getRecurring(family, plain.id)).toMatchObject({ status: 'ended', occurrences: 0, totalPayments: null })
    expect(listRecurring(family).find((r) => r.id !== plain.id)).toMatchObject({ totalPayments: 6, paidPayments: 3, remainingPayments: 3, occurrences: 3 })
    w.check()

    // A plain item's payments come to a ledger with a plan with room for them.
    const sub = await subscription(w, 'AFFIRM', -2500, '07')
    const theirs = createRecurring(
      family,
      recurringCreateSchema.parse({ payee: 'AFFIRM', expectedAmountMinor: -2500, cadence: 'monthly', anchorDate: '2026-07-07', totalPayments: 6 }),
    )
    refusedWhole(w, [sub.pays[0]!], noFit('AFFIRM'))
    expect(getRecurring(family, theirs.id)).toMatchObject({ paidPayments: 0, remainingPayments: 6 })
  })

  it('counts a plan’s payments that stayed behind as paid on the plan that came', async () => {
    const w = world()
    const { personal, family } = w
    const chequing = makeAccount(personal, 'Chequing', 'chequing', 0, 'TD')
    const item = createRecurring(personal, recurringCreateSchema.parse({ payee: 'KLARNA', expectedAmountMinor: -5000, cadence: 'monthly', anchorDate: '2026-07-05', totalPayments: 4 }))
    const pay = async (date: string, accountId: number) =>
      (await createTransaction(personal, transactionCreateSchema.parse({ accountId, date, amountMinor: -5000, payee: 'KLARNA' }), { useAi: false })).id
    await pay('2026-07-05', chequing)
    const pays = [await pay('2026-08-05', w.visa), await pay('2026-09-05', w.visa)]
    expect(getRecurring(personal, item.id)).toMatchObject({ paidPayments: 3, remainingPayments: 1 })

    expect(w.move(personal, [pays[0]!], family)).toMatchObject({ moved: 2, recurringItems: [{ payments: 2, left: 1, joined: false }] })
    expect(listRecurring(family)).toHaveLength(1)
    expect(listRecurring(family)[0]).toMatchObject({ totalPayments: 4, occurrences: 2, paidPayments: 3, remainingPayments: 1, nextDueDate: '2026-10-05' })
    w.check()
  })

  it('takes what a plan’s payment that stayed behind was over its amount off the full price of the plan that came', async () => {
    const w = world()
    const { personal, family } = w
    const chequing = makeAccount(personal, 'Chequing', 'chequing', 0, 'TD')
    // 4 payments for $202.00 in all: $52.00 in July, on an account that stays, then $50.00.
    const item = createRecurring(
      personal,
      recurringCreateSchema.parse({ payee: 'KLARNA', expectedAmountMinor: -5000, cadence: 'monthly', anchorDate: '2026-07-05', totalPayments: 4, fullPriceMinor: -20200 }),
    )
    const pay = async (date: string, accountId: number, amountMinor: number) =>
      (await createTransaction(personal, transactionCreateSchema.parse({ accountId, date, amountMinor, payee: 'KLARNA' }), { useAi: false })).id
    await pay('2026-07-05', chequing, -5200)
    const pays = [await pay('2026-08-05', w.visa, -5000), await pay('2026-09-05', w.visa, -5000)]
    expect(getRecurring(personal, item.id)).toMatchObject({ paidPayments: 3, remainingPayments: 1, remainingAmountMinor: -5000 })

    expect(w.move(personal, [pays[0]!], family)).toMatchObject({ moved: 2, recurringItems: [{ payments: 2, left: 1, joined: false }] })
    expect(listRecurring(family)[0]).toMatchObject({ totalPayments: 4, paidPayments: 3, remainingPayments: 1, remainingAmountMinor: -5000, fullPriceMinor: -20000 })
    w.check()
  })

  it('keeps the amount remaining right when the payment that stayed behind is the latest, which the plan’s amount follows', async () => {
    const w = world()
    const { personal, family } = w
    const chequing = makeAccount(personal, 'Chequing', 'chequing', 0, 'TD')
    // 4 payments for $202.00 in all: $50.00 twice on the card, then $52.00 on an account that stays.
    const item = createRecurring(
      personal,
      recurringCreateSchema.parse({ payee: 'KLARNA', expectedAmountMinor: -5000, cadence: 'monthly', anchorDate: '2026-07-05', totalPayments: 4, fullPriceMinor: -20200 }),
    )
    const pay = async (date: string, accountId: number, amountMinor: number) =>
      (await createTransaction(personal, transactionCreateSchema.parse({ accountId, date, amountMinor, payee: 'KLARNA' }), { useAi: false })).id
    const pays = [await pay('2026-07-05', w.visa, -5000), await pay('2026-08-05', w.visa, -5000)]
    await pay('2026-09-05', chequing, -5200)
    expect(getRecurring(personal, item.id)).toMatchObject({ paidPayments: 3, remainingPayments: 1, remainingAmountMinor: -5000 })

    expect(w.move(personal, [pays[0]!], family)).toMatchObject({ moved: 2, recurringItems: [{ payments: 2, left: 1, joined: false }] })
    // $202.00 less $50.00, $50.00 and the $52.00 that stayed.
    expect(listRecurring(family)[0]).toMatchObject({ totalPayments: 4, paidPayments: 3, remainingPayments: 1, remainingAmountMinor: -5000 })
    w.check()
  })

  it('moves nothing when a payment would come off the item without one that stays behind', async () => {
    const w = world()
    const { personal } = w
    const chequing = makeAccount(personal, 'Chequing', 'chequing', 0, 'TD')
    // The price went up in two steps of 5%, and the step between is on an account that stays.
    const item = createRecurring(
      personal,
      recurringCreateSchema.parse({ payee: 'HYDRO', expectedAmountMinor: -1000, cadence: 'monthly', anchorDate: '2026-07-03', amountTolerancePct: 5 }),
    )
    const pay = async (date: string, accountId: number, amountMinor: number) =>
      (await createTransaction(personal, transactionCreateSchema.parse({ accountId, date, amountMinor, payee: 'HYDRO' }), { useAi: false })).id
    const july = await pay('2026-07-03', w.visa, -1000)
    await pay('2026-08-03', chequing, -1050)
    const sept = await pay('2026-09-03', w.visa, -1100)
    expect(getRecurring(personal, item.id)).toMatchObject({ occurrences: 3 })

    refusedWhole(w, [sept], 'Not every payment of HYDRO stays its payment without the ones that can’t move. Widen its price variation, then move them.')
    expect(getTransaction(personal, july).recurringItemId).toBe(item.id)
  })

  it('counts the other ledger’s item for one of the item’s other payees too', async () => {
    const w = world()
    const { personal, family } = w
    // Family's own NETFLIX, with payments on the same days as the ones that would come.
    createRecurring(family, recurringCreateSchema.parse({ payee: 'NETFLIX', expectedAmountMinor: -1599, cadence: 'monthly', anchorDate: '2026-07-03' }))
    for (const month of ['07', '08']) {
      await createTransaction(family, transactionCreateSchema.parse({ accountId: w.visa, date: `2026-${month}-03`, amountMinor: -1599, payee: 'NETFLIX' }), { useAi: false })
    }
    // Personal's is NETFLIX.COM, which NETFLIX also pays.
    const theirs = await subscription(w, 'NETFLIX.COM', -1599, '03')
    updateRecurring(personal, theirs.item.id, { otherPayees: ['NETFLIX'] })

    refusedWhole(w, [theirs.pays[0]!], noFit('NETFLIX.COM'))
    expect(listRecurring(family)).toHaveLength(1)
  })

  it('takes two items of one payee together to a ledger that has none', async () => {
    const w = world()
    const { personal, family } = w
    const icloud = await subscription(w, 'APPLE', -399, '03', { name: 'iCloud' })
    const music = await subscription(w, 'APPLE', -1099, '10', { name: 'Music' })

    expect(w.move(personal, [icloud.pays[0]!, music.pays[0]!], family)).toMatchObject({
      moved: 6,
      recurringItems: [
        { item: 'iCloud', payments: 3, left: 0, joined: false },
        { item: 'Music', payments: 3, left: 0, joined: false },
      ],
    })
    expect(listRecurring(personal)).toEqual([])
    expect(listRecurring(family).map((r) => [r.name, r.occurrences, r.nextDueDate])).toEqual([
      ['iCloud', 3, '2026-10-03'],
      ['Music', 3, '2026-10-10'],
    ])
    w.check()
  })

  it('takes two items and plain rows in one move, and counts an item’s other payments against the limit', async () => {
    const w = world()
    const { personal, family } = w
    const netflix = await subscription(w, 'NETFLIX', -1599, '03')
    const spotify = await subscription(w, 'SPOTIFY', -1199, '05')
    const plain = [w.row(personal, '2026-09-10', -2000), w.row(personal, '2026-09-11', -3000)]

    const result = w.move(personal, [netflix.pays[0]!, spotify.pays[2]!, plain[0]!], family)
    expect(result).toMatchObject({
      moved: 7,
      recurringItems: [
        { itemId: netflix.item.id, item: 'NETFLIX', payments: 3, left: 0, joined: false },
        { itemId: spotify.item.id, item: 'SPOTIFY', payments: 3, left: 0, joined: false },
      ],
    })
    expect(listRecurring(personal)).toEqual([])
    expect(listRecurring(family).map((r) => [r.payee, r.occurrences, r.nextDueDate])).toEqual([
      ['NETFLIX', 3, '2026-10-03'],
      ['SPOTIFY', 3, '2026-10-05'],
    ])
    expect(getTransaction(personal, plain[1]!).id).toBe(plain[1])
    // 3 × $15.99 + 3 × $11.99 + $20.00 went, and $30.00 stayed.
    expect(w.check().parts).toEqual({ personal: -3000, family: -3 * 1599 - 3 * 1199 - 2000 })

    // An item with 1,000 payments and one more row: 1,001 with them, though two were picked.
    const big = createRecurring(family, recurringCreateSchema.parse({ payee: 'TOLL', expectedAmountMinor: -100, cadence: 'weekly', anchorDate: '2026-10-01' }))
    const tolls = family.q.transaction(() => Array.from({ length: MOVE_LIMIT }, (_, i) => w.row(family, addDays('2024-01-01', i), -100, { payee: 'TOLL' })))
    family.q.run('UPDATE transactions SET recurring_item_id = ? WHERE ledger_id = @ledger AND id IN (SELECT value FROM json_each(?))', big.id, JSON.stringify(tolls))
    const before = w.everything(personal, family)
    refused(() => w.move(family, [tolls[0]!, plain[0]!], personal), 'With the other payments of TOLL that’s 1001 transactions. Move at most 1000 at a time.')
    expect(w.everything(personal, family)).toEqual(before)
  })
})

describe('moving a transfer', () => {
  it('keeps an entered transfer as a matched one across ledgers, with both fees, and a waiting one no longer waits where its account isn’t', async () => {
    const w = world()
    const chequing = makeAccount(w.personal, 'Chequing')
    const out = await createTransaction(
      w.personal,
      transactionCreateSchema.parse({ accountId: chequing, date: '2026-09-20', amountMinor: -10_100, payee: 'Visa payment', transferAccountId: w.visa, transferFeeMinor: 100, pairFeeMinor: 50 }),
      { useAi: false },
    )
    const paid = out.transferPairId!
    expect(getTransaction(w.personal, paid)).toMatchObject({ amountMinor: 9_950, transferAccountId: chequing, transferFeeMinor: 50 })
    // One that names Chequing and still waits, with a fee, in a category that counts in Family.
    const waiting = w.row(w.personal, '2026-09-21', 2_000, { category: 'Groceries' })
    w.personal.q.run('UPDATE transactions SET transfer_account_id = ?, transfer_fee_minor = 10 WHERE id = ? AND ledger_id = @ledger', chequing, waiting)
    expect(getTransaction(w.personal, waiting).transferWaiting).toBe(true)

    expect(out).toMatchObject({ transferEntered: true })
    expect(w.move(w.personal, [paid, waiting], w.family)).toMatchObject({
      transfers: [{ id: paid, pairId: out.id, ledger: 'personal' }],
      dropped: { waiting: [{ id: waiting, accountId: chequing }] },
    })
    // The two records and their link, held by two ledgers: a matched transfer, each side with its fee.
    expect(getTransaction(w.family, paid)).toMatchObject({
      transferPairId: out.id,
      transferLedger: { slug: 'personal', name: 'Personal' },
      transferAccountId: chequing,
      transferMatched: true,
      transferEntered: false,
      transferFeeMinor: 50,
      amountMinor: 9_950,
      categoryId: categoryId(w.family, 'Credit card payment'),
    })
    expect(getTransaction(w.personal, out.id)).toMatchObject({
      transferPairId: paid,
      transferLedger: { slug: 'family', name: 'Family' },
      transferAccountId: w.visa,
      transferMatched: true,
      transferEntered: false,
      transferFeeMinor: 100,
      categoryId: categoryId(w.personal, 'Credit card payment'),
    })
    // Family doesn't have Chequing: the one that waited on it waits for nothing there, without its fee.
    expect(getTransaction(w.family, waiting)).toMatchObject({ transferPairId: null, transferAccountId: null, transferWaiting: false, transferFeeMinor: 0, amountMinor: 2_000 })
    w.check()
  })
})

describe('moving transactions: dry runs and balances', () => {
  it('reports in a dry run what the move does, and changes nothing in either ledger', () => {
    const w = world()
    const { personal, family } = w
    const chequing = makeAccount(personal, 'TD Chequing')
    makeAccount(family, 'Joint Chequing')
    const payment = w.row(personal, '2026-09-20', 50_000, { payee: 'PAYMENT - THANK YOU', origin: 'sync' })
    w.row(personal, '2026-09-20', -50_000, { payee: 'TD VISA PREAUTH PYMT', account: chequing, origin: 'sync' })
    matchTransactions(personal)
    const purchase = w.row(personal, '2026-09-10', -8000, { payee: 'Sport Store', category: 'Groceries' })
    const refund = w.row(personal, '2026-09-15', 2000, { payee: 'Sport Store' })
    setLinks(personal, refund, [{ transactionId: purchase, kind: 'refund', amountMinor: 2000 }])
    updateTransaction(personal, purchase, { tags: ['sport'] })
    const ids = [payment, refund]

    const before = w.everything(personal, family)
    const dry = w.move(personal, ids, family, { dryRun: true })
    expect(w.everything(personal, family)).toEqual(before)
    expect(dry).toMatchObject({ moved: 2, links: [{ moneyIn: refund, moneyOut: purchase, ledger: 'personal' }], transfers: [{ id: payment, ledger: 'personal' }] })
    // What it said is what it does.
    expect(w.move(personal, ids, family)).toEqual(dry)
    expect(family.q.column("SELECT summary FROM activity WHERE ledger_id = @ledger AND action = 'move'")).toEqual(['Personal moved 2 transactions to this ledger'])
    expect(personal.q.column("SELECT summary FROM activity WHERE ledger_id = @ledger AND action = 'move'")).toEqual(['Moved 2 transactions to Family'])
    w.check()
  })

  it('leaves every part as it was when rows go away and come back, with and without a recorded balance', () => {
    for (const recorded of [false, true]) {
      const w = world({ shareWith: ['family', 'trip'], opening: -10_000 })
      const { personal, family, trip, storage } = w
      const rows = ['2026-01-20', '2026-03-05', '2026-05-15', '2026-06-10', '2026-07-02', '2026-08-18', '2026-09-25'].map((date, i) =>
        w.row(personal, date, -1000 * (i + 1)),
      )
      w.row(family, '2026-04-04', -5000)
      w.row(trip, '2026-08-08', -2000)
      if (recorded) personal.q.run("INSERT INTO balance_snapshots (account_id, date, balance_minor) VALUES (?, '2026-06-30', -27000)", w.visa)
      const dates = ['2025-12-31', '2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31', '2026-06-30', '2026-07-31', '2026-08-31', '2026-09-30']
      const ctxs = [personal, family, trip]
      const partsAt = () => ctxs.map((c) => balancesAt(c, dates).get(w.visa))
      const before = { today: w.check(), past: partsAt() }

      // Away from home to a member, on to another member, and home again: before and after the recorded balance.
      const moving = [rows[1]!, rows[3]!, rows[5]!]
      w.move(personal, moving, family)
      w.check()
      w.move(family, moving, trip)
      w.check()
      w.move(trip, moving, personal)
      expect(w.check(), recorded ? 'with a recorded balance' : 'without').toEqual(before.today)
      expect(partsAt()).toEqual(before.past)
      expect(storage.sqlite.pragma('foreign_key_check')).toEqual([])
    }
  })

  it('leaves a ledger holding moved rows whose nightly job, purge, matching and categorizing all run', async () => {
    const asked: string[] = []
    const w = world({ llm: ai(asked, 'Software & media') })
    const { personal, family, storage } = w
    const months = ['2026-04-12', '2026-05-12', '2026-06-12', '2026-07-12', '2026-08-12', '2026-09-12']
    const ids = months.map((date, i) => w.row(personal, date, -1699, { payee: 'NETFLIX.COM', origin: 'sync', externalId: `n${i}` }))
    for (const [i, id] of ids.entries()) {
      personal.q.run("INSERT INTO bank_payloads (account_id, provider, remote_id, transaction_id, event, payload) VALUES (?, 'simplefin', ?, ?, 'added', '{}')", w.visa, `n${i}`, id)
    }
    w.move(personal, ids, family, { defer: true })
    // One moved row deleted there long enough ago to be purged.
    deleteTransaction(family, ids[0]!)
    family.q.run("UPDATE transactions SET deleted_at = '2026-08-01T00:00:00Z' WHERE ledger_id = @ledger AND id = ?", ids[0])

    expect(runDailyJobs(storage)).toEqual([])
    expect(family.q.pluck('SELECT count(*) FROM transactions WHERE ledger_id = @ledger AND id = ?', ids[0])).toBe(0)
    expect(listRecurring(family, 'suggested')).toMatchObject([{ payeeKey: 'netflix.com' }])
    // As after a sync: matching, the recurring scan and AI for what's left.
    matchTransactions(family, { since: '0000-01-01' })
    detectRecurring(family)
    await categorizeUncategorized(family, { ids })
    expect(asked).toEqual(['NETFLIX.COM'])
    expect(getTransaction(family, ids[5]!).categoryId).toBe(categoryId(family, 'Software & media'))
    w.check()
  })
})
