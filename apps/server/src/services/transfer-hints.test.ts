import { HTTPException } from 'hono/http-exception'
import { describe, expect, it } from 'vitest'
import { importCommitSchema, payeeChoiceUpdateSchema, transactionCreateSchema } from '@chipmunk/shared'
import { createApp } from '../app'
import type { LlmCategoryRequest } from '../ai/types'
import { fakeBridge, fakeTx, TOKEN, type FakeCard } from '../test/fake-bridge'
import { categoryId, fileLegacy, makeAccount, testContext, testStorage } from '../test/helpers'
import { arrivalSuggestion, historySuggestion, learn, OWN_TRANSFER, suggestCategory } from './categorize'
import type { AppContext } from './context'
import { categorizeUncategorized, commitImport } from './import'
import { matchTransactions, transferCandidates } from './matching'
import { setPayeeChoice } from './payees'
import { monthSummary } from './reports'
import { addReviewRule, deleteReviewRule, listReviewRules } from './review-rules'
import { assertSplittable } from './splits'
import { acceptAllSuggestions, acceptSuggestion, bulkUpdate, createTransaction, getTransaction, insertTransaction, updateTransaction } from './transactions'

/**
 * How a record with no other side gets its category (the plan's section 6): never a transfer
 * category. A bank or file row that would have got one is marked as looking like a transfer
 * instead, and a ledger's review rules keep a row for the person.
 */

type Json = any // eslint-disable-line @typescript-eslint/no-explicit-any

/** A new row as a sync brings it, with what the app makes of it on arrival. */
function arrive(ctx: AppContext, accountId: number, date: string, amountMinor: number, payee: string, bank?: { name: string; confident: boolean }) {
  return insertTransaction(ctx, transactionCreateSchema.parse({ accountId, date, amountMinor, payee }), {
    origin: 'sync',
    skipRecurring: true,
    suggestion: arrivalSuggestion(ctx, payee, amountMinor, bank),
  })
}
const byHand = async (ctx: AppContext, input: Record<string, unknown>) => (await createTransaction(ctx, transactionCreateSchema.parse(input), { useAi: false })).id
const MARKED = { transferHint: true, categoryId: null, categorySource: null, needsReview: true, transferPairId: null }
const PLAIN = { transferHint: false, categoryId: null, needsReview: false, transferPairId: null }
const rejections = (ctx: AppContext) => ctx.q.pluck<number>('SELECT count(*) FROM transfer_rejections x JOIN transactions t ON t.id = x.in_id WHERE t.ledger_id = @ledger')

describe('a row with no other side never gets a transfer category', () => {
  it('marks a card credit with no withdrawal, keeps it out of totals, and bonds it when the withdrawal arrives', () => {
    const ctx = testContext()
    const card = makeAccount(ctx, 'Visa', 'credit')
    const chq = makeAccount(ctx, 'Chequing')
    const payment = categoryId(ctx, 'Credit card payment')
    const credit = arrive(ctx, card, '2026-09-10', 40_000, 'PAYMENT - THANK YOU')
    expect(matchTransactions(ctx)).toMatchObject({ payments: 1, transfers: 0 })
    expect(getTransaction(ctx, credit)).toMatchObject(MARKED)
    // Money in with no category would be income: marked, it isn't counted.
    expect(monthSummary(ctx, '2026-09')).toMatchObject({ spentMinor: 0, incomeMinor: 0, uncategorizedCount: 0 })

    const withdrawal = arrive(ctx, chq, '2026-09-11', -40_000, 'TD VISA PYMT')
    expect(matchTransactions(ctx)).toMatchObject({ payments: 0, transfers: 1 })
    expect(getTransaction(ctx, credit)).toMatchObject({ transferHint: false, transferPairId: withdrawal, categoryId: payment, needsReview: false, transferMatched: true })
    expect(getTransaction(ctx, withdrawal)).toMatchObject({ transferHint: false, transferPairId: credit, categoryId: payment })
  })

  it('marks it when your history, a payee you always set, or a payee much like one, says a transfer category', async () => {
    const ctx = testContext()
    const chq = makeAccount(ctx, 'Chequing')
    const [transfer, groceries] = [categoryId(ctx, 'Transfer'), categoryId(ctx, 'Groceries')]
    // Learned before transfer categories were only for transfers.
    learn(ctx, 'tfr to savings', -5_000, transfer)
    learn(ctx, 'tfr to savings', -5_000, transfer)
    learn(ctx, 'tfr to savings', -5_000, groceries)
    expect(historySuggestion(ctx, 'TFR TO SAVINGS', -5_000)).toMatchObject({ categoryId: null, transferHint: true, autoApply: false })
    expect(getTransaction(ctx, arrive(ctx, chq, '2026-09-01', -5_000, 'TFR TO SAVINGS'))).toMatchObject(MARKED)
    // Much like it.
    expect(getTransaction(ctx, arrive(ctx, chq, '2026-09-02', -6_000, 'TFR TO SAVINGS 2'))).toMatchObject(MARKED)
    // Told it isn't one, transfer categories are passed over.
    expect(historySuggestion(ctx, 'TFR TO SAVINGS', -5_000, { noTransfer: true })).toMatchObject({ categoryId: groceries, autoApply: false })

    // A payee always set to a transfer category: nothing there is filed under it, and its new rows are marked.
    const waiting = arrive(ctx, chq, '2026-09-03', -7_000, 'WS INVEST')
    expect(setPayeeChoice(ctx, payeeChoiceUpdateSchema.parse({ payee: 'WS INVEST', mode: 'always', categoryId: transfer }))).toMatchObject({ updated: 0, pending: 0 })
    expect(getTransaction(ctx, waiting)).toMatchObject(PLAIN)
    expect(getTransaction(ctx, arrive(ctx, chq, '2026-09-04', -7_000, 'WS INVEST'))).toMatchObject(MARKED)
    expect(historySuggestion(ctx, 'WS INVEST', -7_000, { noTransfer: true })).toBeNull()

    // Entered by hand, it's the person's: no category is suggested, and no mark.
    expect(await suggestCategory(ctx, { payee: 'TFR TO SAVINGS', amountMinor: -5_000, useAi: false })).toMatchObject({ categoryId: null, source: 'none' })
    expect(getTransaction(ctx, await byHand(ctx, { accountId: chq, date: '2026-09-05', amountMinor: -5_000, payee: 'TFR TO SAVINGS' }))).toMatchObject(PLAIN)
  })

  it('offers AI no transfer category, and marks the row when AI says the money moves between your own accounts', async () => {
    const asked: LlmCategoryRequest[] = []
    let answer = OWN_TRANSFER
    const ctx = testContext({
      llm: async (req) => {
        asked.push(req)
        return { category: answer, confidence: 0.9, slot: 'primary', model: 'm' }
      },
    })
    const chq = makeAccount(ctx, 'Chequing')
    // What was filed under a transfer category before is shown to AI as an example of that answer, not of a category it can't pick.
    learn(ctx, 'td visa pymt', -5_000, categoryId(ctx, 'Credit card payment'))
    const row = arrive(ctx, chq, '2026-09-01', -30_000, 'WS TFSA CONTRIBUTION')
    const manual = await byHand(ctx, { accountId: chq, date: '2026-09-01', amountMinor: -30_000, payee: 'WS TFSA CONTRIBUTION' })
    await categorizeUncategorized(ctx, { ids: [row, manual] })
    expect(asked).toHaveLength(1)
    expect(asked[0]!.ownTransfer).toBe(OWN_TRANSFER)
    expect(asked[0]!.examples).toEqual([{ payee: 'td visa pymt', category: OWN_TRANSFER }])
    expect(asked[0]!.categories.map((c) => c.name)).toEqual(expect.not.arrayContaining(['Transfer', 'Credit card payment', 'Savings & investments']))
    expect(asked[0]!.categories.map((c) => c.name)).toContain('Groceries')
    expect(getTransaction(ctx, row)).toMatchObject(MARKED)
    // The mark is for a bank's or a file's row.
    expect(getTransaction(ctx, manual)).toMatchObject(PLAIN)
    // Marked, it waits for the person: AI isn't asked again.
    await categorizeUncategorized(ctx, { ids: [row] })
    expect(asked).toHaveLength(1)

    // An ordinary answer is a suggestion as before.
    answer = 'Groceries'
    const other = arrive(ctx, chq, '2026-09-02', -2_000, 'CORNER STORE')
    await categorizeUncategorized(ctx, { ids: [other] })
    expect(getTransaction(ctx, other)).toMatchObject({ categoryId: categoryId(ctx, 'Groceries'), categorySource: 'ai', transferHint: false, needsReview: true })

    // Not offered the transfer answer (you said it isn't one), it isn't shown examples of it either.
    const third = arrive(ctx, chq, '2026-09-03', -2_500, 'BAKERY')
    await categorizeUncategorized(ctx, { ids: [third], noTransfer: true })
    expect(asked[2]).toMatchObject({ ownTransfer: undefined, examples: [] })
    // An answer that names a transfer category is no category for a record with no other side.
    answer = 'Savings & investments'
    const odd = arrive(ctx, chq, '2026-09-04', -1_000, 'ODD ONE')
    await categorizeUncategorized(ctx, { ids: [odd] })
    expect(asked).toHaveLength(4)
    expect(getTransaction(ctx, odd)).toMatchObject(PLAIN)
  })

  it('marks it when a bank that is sure calls it a transfer or a card payment, unless you always set the payee', () => {
    const ctx = testContext()
    const chq = makeAccount(ctx, 'Chequing')
    const sure = (name: string) => ({ name, confident: true })
    expect(getTransaction(ctx, arrive(ctx, chq, '2026-09-01', -10_000, 'ONLINE BANKING A', sure('Transfer out › Account transfer')))).toMatchObject(MARKED)
    expect(getTransaction(ctx, arrive(ctx, chq, '2026-09-01', -10_000, 'ONLINE BANKING B', sure('Loan payments › Credit card payment')))).toMatchObject(MARKED)
    expect(getTransaction(ctx, arrive(ctx, chq, '2026-09-01', -10_000, 'ONLINE BANKING C', sure('Food and drink › Groceries')))).toMatchObject(PLAIN)
    expect(getTransaction(ctx, arrive(ctx, chq, '2026-09-01', -10_000, 'ONLINE BANKING D', { name: 'Transfer out › Account transfer', confident: false }))).toMatchObject(PLAIN)
    // Your own choice for the payee comes first.
    const rent = categoryId(ctx, 'Rent')
    setPayeeChoice(ctx, payeeChoiceUpdateSchema.parse({ payee: 'LANDLORD', mode: 'always', categoryId: rent }))
    expect(getTransaction(ctx, arrive(ctx, chq, '2026-09-01', -90_000, 'LANDLORD', sure('Transfer out › Account transfer')))).toMatchObject({ categoryId: rent, transferHint: false, needsReview: false })
  })

  it('marks a file’s row sent in a transfer category, or with a category text that says transfer', () => {
    const ctx = testContext()
    const chq = makeAccount(ctx, 'Chequing')
    const { batchId, needsReview } = commitImport(
      ctx,
      importCommitSchema.parse({
        accountId: chq,
        rows: [
          { line: 2, date: '2026-09-01', payee: 'To savings', amountMinor: -10_000, categoryId: categoryId(ctx, 'Transfer') },
          { line: 3, date: '2026-09-02', payee: 'Moved', amountMinor: -20_000, category: 'Transfer' },
          { line: 4, date: '2026-09-03', payee: 'Loblaws', amountMinor: -3_000, categoryId: categoryId(ctx, 'Groceries') },
        ],
      }),
      { background: false },
    )
    const rows = ctx.q.column<number>('SELECT id FROM transactions WHERE ledger_id = @ledger AND import_batch_id = ? ORDER BY date', batchId)
    expect(rows.map((id) => getTransaction(ctx, id))).toMatchObject([MARKED, MARKED, { transferHint: false, categoryId: categoryId(ctx, 'Groceries'), categorySource: 'user' }])
    expect(needsReview).toBe(2)
  })
})

describe('the "looks like a transfer" mark', () => {
  const marked = (ctx: AppContext, accountId: number, date: string, amountMinor: number, payee = 'ONLINE TRANSFER') =>
    arrive(ctx, accountId, date, amountMinor, payee, { name: 'Transfer', confident: true })

  it('goes when you give the row a category, by one edit, many, a payee’s choice or a split into categories', () => {
    const ctx = testContext()
    const chq = makeAccount(ctx, 'Chequing')
    const groceries = categoryId(ctx, 'Groceries')
    const one = marked(ctx, chq, '2026-09-01', -1_000)
    expect(updateTransaction(ctx, one, { categoryId: groceries })).toMatchObject({ transferHint: false, categoryId: groceries, needsReview: false })
    expect(monthSummary(ctx, '2026-09').spentMinor).toBe(1_000)
    const many = marked(ctx, chq, '2026-09-02', -2_000)
    bulkUpdate(ctx, { ids: [many], categoryId: groceries })
    expect(getTransaction(ctx, many)).toMatchObject({ transferHint: false, categoryId: groceries })
    const chosen = marked(ctx, chq, '2026-09-03', -3_000, 'ONLINE TRANSFER 77')
    expect(setPayeeChoice(ctx, payeeChoiceUpdateSchema.parse({ payee: 'ONLINE TRANSFER 77', mode: 'always', categoryId: groceries })).updated).toBe(1)
    expect(getTransaction(ctx, chosen)).toMatchObject({ transferHint: false, categoryId: groceries })
    const split = marked(ctx, chq, '2026-09-04', -4_000)
    updateTransaction(ctx, split, { parts: [{ categoryId: groceries, amountMinor: -3_000, note: null }, { categoryId: categoryId(ctx, 'Dine out'), amountMinor: -1_000, note: null }] })
    expect(getTransaction(ctx, split).transferHint).toBe(false)
    expect(monthSummary(ctx, '2026-09').spentMinor).toBe(10_000)
  })

  it('goes when the row is linked by hand, and is no suggestion to accept', () => {
    const ctx = testContext()
    const chq = makeAccount(ctx, 'Chequing')
    const cash = makeAccount(ctx, 'Wallet', 'cash')
    const row = marked(ctx, chq, '2026-09-01', -5_000)
    // Accepting suggestions leaves it waiting: there's nothing to accept.
    expect(acceptSuggestion(ctx, row)).toMatchObject(MARKED)
    expect(acceptAllSuggestions(ctx)).toBe(0)
    bulkUpdate(ctx, { ids: [row], acceptSuggestions: true })
    expect(getTransaction(ctx, row)).toMatchObject(MARKED)
    // Saving it with no category, as a form does, isn't a decision either.
    expect(updateTransaction(ctx, row, { categoryId: null, notes: 'hm' })).toMatchObject(MARKED)
    // Refused like any record with no other side.
    expect(() => updateTransaction(ctx, row, { categoryId: categoryId(ctx, 'Transfer') })).toThrow('A transfer category is for a transfer. Make this a transfer with its other account')

    const linked = updateTransaction(ctx, row, { transferAccountId: cash })
    expect(linked).toMatchObject({ transferHint: false, transferAccountId: cash, categoryId: categoryId(ctx, 'Transfer'), needsReview: false })
    expect(linked.transferPairId).not.toBeNull()
  })

  it('“It’s not a transfer” takes it off for good, and suggests what your history says, transfer categories passed over', async () => {
    const asked: LlmCategoryRequest[] = []
    const ctx = testContext({
      llm: async (req) => {
        asked.push(req)
        return { category: req.ownTransfer ?? 'Groceries', confidence: 0.9, slot: 'primary', model: 'm' }
      },
    })
    const card = makeAccount(ctx, 'Visa', 'credit')
    const chq = makeAccount(ctx, 'Chequing')
    const [transfer, groceries] = [categoryId(ctx, 'Transfer'), categoryId(ctx, 'Groceries')]

    // A card credit the payment rule marked: said not to be one, it's a plain record, and no later pass marks or pairs it.
    const credit = arrive(ctx, card, '2026-09-10', 12_000, 'BRANCH DEPOSIT')
    matchTransactions(ctx)
    expect(getTransaction(ctx, credit)).toMatchObject(MARKED)
    expect(updateTransaction(ctx, credit, { transferHint: false })).toMatchObject(PLAIN)
    expect(monthSummary(ctx, '2026-09').incomeMinor).toBe(12_000)
    arrive(ctx, chq, '2026-09-10', -12_000, 'WITHDRAWAL')
    expect(matchTransactions(ctx)).toMatchObject({ payments: 0, transfers: 0 })
    expect(getTransaction(ctx, credit)).toMatchObject(PLAIN)

    // History that says transfer, and groceries once: the next best is suggested, to review.
    learn(ctx, 'costco tfr', -5_000, transfer)
    learn(ctx, 'costco tfr', -5_000, transfer)
    learn(ctx, 'costco tfr', -5_000, groceries)
    const row = arrive(ctx, chq, '2026-09-12', -5_000, 'COSTCO TFR')
    expect(getTransaction(ctx, row)).toMatchObject(MARKED)
    expect(updateTransaction(ctx, row, { transferHint: false })).toMatchObject({ transferHint: false, categoryId: groceries, categorySource: 'history', needsReview: true })

    // Nothing in history: AI is asked without that answer, and one that still says transfer for the payee doesn't mark this row again.
    const quiet = arrive(ctx, chq, '2026-09-13', -8_000, 'ONLINE BANKING', { name: 'Transfer', confident: true })
    expect(updateTransaction(ctx, quiet, { transferHint: false })).toMatchObject(PLAIN)
    await categorizeUncategorized(ctx, { ids: [quiet] })
    expect(asked.at(-1)!.ownTransfer).toBe(OWN_TRANSFER)
    expect(getTransaction(ctx, quiet)).toMatchObject(PLAIN)
    await categorizeUncategorized(ctx, { ids: [quiet], noTransfer: true })
    expect(asked.at(-1)!.ownTransfer).toBeUndefined()
    expect(getTransaction(ctx, quiet)).toMatchObject({ transferHint: false, categorySource: 'ai', needsReview: true })

    // On a record without the mark it does nothing.
    const before = rejections(ctx)
    const plain = arrive(ctx, chq, '2026-09-14', -900, 'KIOSK')
    expect(updateTransaction(ctx, plain, { transferHint: false })).toMatchObject(PLAIN)
    expect(rejections(ctx)).toBe(before)
  })

  it('lets a marked card payment be split between ledgers no more than before: only on a shared account', () => {
    const ctx = testContext()
    const card = makeAccount(ctx, 'Visa', 'credit')
    const credit = arrive(ctx, card, '2026-09-10', 12_000, 'PAYMENT')
    matchTransactions(ctx)
    expect(() => assertSplittable(ctx, credit)).toThrow('Only a card payment can be split.')
  })
})

describe('two rows that each look like a transfer', () => {
  const sure = { name: 'Transfer', confident: true }

  it('bond by themselves, lose the mark and take one transfer category', () => {
    const ctx = testContext()
    const chq = makeAccount(ctx, 'Chequing')
    const savings = makeAccount(ctx, 'Savings', 'savings')
    const out = arrive(ctx, chq, '2026-09-10', -25_000, 'TFR TO 1234', sure)
    const into = arrive(ctx, savings, '2026-09-12', 25_000, 'TFR FROM 9876', sure)
    // The same amount six days away isn't it, and neither is one with no mark.
    const far = arrive(ctx, savings, '2026-09-16', 25_000, 'TFR FROM 9876', sure)
    const unmarked = arrive(ctx, savings, '2026-09-10', 25_000, 'DEPOSIT')
    expect(matchTransactions(ctx).transfers).toBe(1)
    const transfer = categoryId(ctx, 'Transfer')
    expect(getTransaction(ctx, out)).toMatchObject({ transferPairId: into, transferHint: false, categoryId: transfer, categorySource: 'rule', needsReview: false, transferMatched: true })
    expect(getTransaction(ctx, into)).toMatchObject({ transferPairId: out, transferHint: false, categoryId: transfer })
    expect(ctx.q.column('SELECT transfer_linked FROM transactions WHERE ledger_id = @ledger AND id IN (?, ?)', out, into)).toEqual([1, 1])
    expect(getTransaction(ctx, far)).toMatchObject(MARKED)
    expect(getTransaction(ctx, unmarked)).toMatchObject(PLAIN)

    // Said not to be a transfer, the two are never bonded again, and neither is marked again.
    updateTransaction(ctx, out, { transferPairId: null })
    expect(matchTransactions(ctx).transfers).toBe(0)
    expect(getTransaction(ctx, out)).toMatchObject(PLAIN)
    expect(getTransaction(ctx, into)).toMatchObject(PLAIN)
  })

  it('bond a marked row with a legacy row in a transfer category, which gives the pair its category', () => {
    const ctx = testContext()
    const chq = makeAccount(ctx, 'Chequing')
    const savings = makeAccount(ctx, 'Savings', 'savings')
    const legacy = arrive(ctx, chq, '2026-09-10', -25_000, 'TFR TO 1234')
    fileLegacy(ctx, legacy, 'Savings & investments')
    const into = arrive(ctx, savings, '2026-09-10', 25_000, 'TFR FROM 9876', sure)
    // Another money out that fits: the lowest id is its other side.
    arrive(ctx, makeAccount(ctx, 'Chequing 2'), '2026-09-10', -25_000, 'TFR TO 1234', sure)
    expect(matchTransactions(ctx).transfers).toBe(1)
    const saving = categoryId(ctx, 'Savings & investments')
    expect(getTransaction(ctx, legacy)).toMatchObject({ transferPairId: into, categoryId: saving, categorySource: 'user' })
    expect(getTransaction(ctx, into)).toMatchObject({ transferPairId: legacy, categoryId: saving, transferHint: false })
  })
})

describe('review rules', () => {
  it('are a ledger’s texts: added once whatever the case, listed by text, and deleted', () => {
    const ctx = testContext()
    const interac = addReviewRule(ctx, { pattern: '  Interac ' })
    expect(interac).toMatchObject({ pattern: 'Interac' })
    const emt = addReviewRule(ctx, { pattern: 'e-transfer' })
    expect(() => addReviewRule(ctx, { pattern: 'INTERAC' })).toThrow('This ledger already has a review rule for “INTERAC”.')
    expect(listReviewRules(ctx).map((r) => r.pattern)).toEqual(['e-transfer', 'Interac'])
    expect(deleteReviewRule(ctx, emt.id)).toMatchObject({ pattern: 'e-transfer' })
    expect(() => deleteReviewRule(ctx, emt.id)).toThrow(HTTPException)
    expect(listReviewRules(ctx).map((r) => r.id)).toEqual([interac.id])
  })

  it('leave a bank’s row alone: no category, no suggestion, no mark, AI not asked', async () => {
    const asked: string[] = []
    const ctx = testContext({
      llm: async (req) => {
        asked.push(req.payee)
        return { category: 'Groceries', confidence: 0.9, slot: 'primary', model: 'm' }
      },
    })
    const chq = makeAccount(ctx, 'Chequing')
    const rent = categoryId(ctx, 'Rent')
    setPayeeChoice(ctx, payeeChoiceUpdateSchema.parse({ payee: 'Sam - INTERAC e-Transfer®', mode: 'always', categoryId: rent }))
    learn(ctx, 'e-transfer to jo', -2_000, categoryId(ctx, 'Transfer'))
    addReviewRule(ctx, { pattern: 'E-TRANSFER' })

    // What would have set a category without review, marked it, or suggested one.
    const always = arrive(ctx, chq, '2026-09-01', -90_000, 'Sam - INTERAC e-Transfer®')
    const banked = arrive(ctx, chq, '2026-09-02', -5_000, 'Jo - INTERAC e-Transfer®', { name: 'Transfer out › Account transfer', confident: true })
    const learned = arrive(ctx, chq, '2026-09-03', -2_000, 'e-transfer to Jo')
    for (const id of [always, banked, learned]) expect(getTransaction(ctx, id)).toMatchObject({ ...PLAIN, categorySource: null })
    await categorizeUncategorized(ctx, { ids: [always, banked, learned] })
    expect(asked).toEqual([])
    for (const id of [always, banked, learned]) expect(getTransaction(ctx, id)).toMatchObject(PLAIN)
    // Uncategorized, they count as spending until filed.
    expect(monthSummary(ctx, '2026-09')).toMatchObject({ spentMinor: 97_000, uncategorizedCount: 3 })
    // A row the rule doesn't hold is as before, and one entered by hand isn't the rule's.
    expect(getTransaction(ctx, arrive(ctx, chq, '2026-09-04', -90_000, 'Sam INTERAC'))).toMatchObject({ categoryId: null })
    expect(arrivalSuggestion(ctx, 'Loblaws', -1_000)).toBeNull()
    const manual = await byHand(ctx, { accountId: chq, date: '2026-09-05', amountMinor: -1_000, payee: 'e-transfer to Jo' })
    await categorizeUncategorized(ctx, { ids: [manual] })
    expect(asked).toEqual(['e-transfer to Jo'])

    // The person files it like any record.
    expect(updateTransaction(ctx, always, { categoryId: rent })).toMatchObject({ categoryId: rent, categorySource: 'user' })
  })

  it('leave a file’s row alone too, whatever category the file gives it', () => {
    const ctx = testContext()
    const chq = makeAccount(ctx, 'Chequing')
    learn(ctx, 'wise', -2_000, categoryId(ctx, 'Groceries'))
    learn(ctx, 'wise', -2_000, categoryId(ctx, 'Groceries'))
    addReviewRule(ctx, { pattern: 'wise' })
    const { batchId, categorized } = commitImport(
      ctx,
      importCommitSchema.parse({
        accountId: chq,
        rows: [
          { line: 2, date: '2026-09-01', payee: 'WISE', amountMinor: -2_000 },
          { line: 3, date: '2026-09-02', payee: 'Wise Payments', amountMinor: -3_000, category: 'Transfer' },
          { line: 4, date: '2026-09-03', payee: 'Wise CA', amountMinor: -4_000, categoryId: categoryId(ctx, 'Transfer') },
        ],
      }),
      { background: false },
    )
    const rows = ctx.q.column<number>('SELECT id FROM transactions WHERE ledger_id = @ledger AND import_batch_id = ? ORDER BY date', batchId)
    expect(rows.map((id) => getTransaction(ctx, id))).toMatchObject([PLAIN, PLAIN, PLAIN])
    expect(categorized).toBe(0)
  })

  it('keep a row from being linked by itself: as a card payment, a refund, a named transfer’s other side, or one of two marked rows', async () => {
    const ctx = testContext()
    const card = makeAccount(ctx, 'Visa', 'credit')
    const chq = makeAccount(ctx, 'Chequing')
    const cash = makeAccount(ctx, 'Wallet', 'cash')
    const rule = addReviewRule(ctx, { pattern: 'hold' })

    // A card credit and the withdrawal that would pay it: neither is marked or paired when one is held.
    const credit = arrive(ctx, card, '2026-09-10', 40_000, 'PAYMENT HOLD')
    const withdrawal = arrive(ctx, chq, '2026-09-10', -40_000, 'VISA PYMT')
    const credit2 = arrive(ctx, card, '2026-09-11', 30_000, 'PAYMENT')
    const withdrawal2 = arrive(ctx, chq, '2026-09-11', -30_000, 'VISA PYMT HOLD')
    // Money back from a merchant: no refund link.
    arrive(ctx, card, '2026-09-01', -6_000, 'SHOE SHOP HOLD')
    const back = arrive(ctx, card, '2026-09-05', 6_000, 'SHOE SHOP HOLD')
    // A marked row, held since: not bonded with the marked row that fits it.
    const out = arrive(ctx, chq, '2026-09-12', -7_000, 'TFR', { name: 'Transfer', confident: true })
    const into = arrive(ctx, cash, '2026-09-12', 7_000, 'TFR', { name: 'Transfer', confident: true })
    ctx.q.run("UPDATE transactions SET payee = 'TFR HOLD' WHERE ledger_id = @ledger AND id = ?", into)

    expect(matchTransactions(ctx)).toMatchObject({ refunds: 0, transfers: 0, payments: 1 })
    expect(getTransaction(ctx, credit)).toMatchObject(PLAIN)
    expect(getTransaction(ctx, withdrawal)).toMatchObject(PLAIN)
    // The credit that isn't held looks like a transfer, with no withdrawal to pair: the one that fits is held.
    expect(getTransaction(ctx, credit2)).toMatchObject(MARKED)
    expect(getTransaction(ctx, withdrawal2)).toMatchObject(PLAIN)
    expect(getTransaction(ctx, back)).toMatchObject({ ...PLAIN, links: [] })
    expect(getTransaction(ctx, out)).toMatchObject(MARKED)
    expect(getTransaction(ctx, into).transferPairId).toBeNull()

    // A transfer entered with the account doesn't take the held row by itself: it's offered, and chosen by hand it links.
    const held = arrive(ctx, cash, '2026-09-15', 9_000, 'DEPOSIT HOLD')
    const sent = await createTransaction(ctx, transactionCreateSchema.parse({ accountId: chq, date: '2026-09-15', amountMinor: -9_000, payee: 'To wallet', transferAccountId: cash }))
    expect(sent.transferPairId).not.toBe(held)
    expect(transferCandidates(ctx, { accountId: cash, ownAccountId: chq, amountMinor: 9_000, side: 'in', date: '2026-09-15', exceptId: sent.id })).toContainEqual({ id: held, auto: false, current: false, exact: true })
    expect(updateTransaction(ctx, sent.id, { transferPairId: held })).toMatchObject({ transferPairId: held })
    expect(getTransaction(ctx, held)).toMatchObject({ transferPairId: sent.id, categoryId: categoryId(ctx, 'Transfer') })

    // The rule gone, the app links what it held.
    deleteReviewRule(ctx, rule.id)
    expect(matchTransactions(ctx)).toMatchObject({ refunds: 1, transfers: 3 })
    expect(getTransaction(ctx, credit).transferPairId).toBe(withdrawal)
    expect(getTransaction(ctx, credit2).transferPairId).toBe(withdrawal2)
    expect(getTransaction(ctx, into).transferPairId).toBe(out)
  })
})

describe('over HTTP, with a bank sync', () => {
  it('keeps a held row uncategorized in a sync, marks a card payment, takes “It’s not a transfer”, and serves the rules', async () => {
    const card: FakeCard = {
      balance: '-100.00',
      transactions: [fakeTx('b1', '2026-09-28', '250.00', 'Payment thank you'), fakeTx('b2', '2026-09-28', '-40.00', 'Jo - Interac e-Transfer')],
    }
    const storage = testStorage({ fetch: fakeBridge(card) })
    const personal = storage.registry.defaultContext()
    const app = createApp(storage, { trustedHeader: null })
    const call = async (method: string, url: string, body?: unknown) => {
      const res = await app.request(`/api/v1${url}`, {
        method,
        headers: { 'sec-fetch-site': 'same-origin', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await res.text()
      const json = (text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text) as Json
      return { status: res.status, body: json, message: json?.error?.message as string | undefined }
    }
    // Your history would put the e-Transfer in Dine out.
    learn(personal, 'jo - interac e-transfer', -4_000, categoryId(personal, 'Dine out'))

    const made = await call('POST', '/ledgers/personal/review-rules', { pattern: ' interac ' })
    expect(made).toMatchObject({ status: 201, body: { pattern: 'interac' } })
    expect(await call('POST', '/ledgers/personal/review-rules', { pattern: 'Interac' })).toMatchObject({ status: 409, message: 'This ledger already has a review rule for “Interac”.' })
    expect((await call('POST', '/ledgers/personal/review-rules', { pattern: ' ' })).status).toBe(400)
    expect((await call('GET', '/ledgers/personal/review-rules')).body).toMatchObject([{ id: made.body.id, pattern: 'interac' }])

    const visa = makeAccount(personal, 'Visa', 'credit')
    const conn = await call('POST', '/bank/connections', { setupToken: TOKEN })
    const bankAccountId = (conn.body.accounts as Json[]).find((a) => a.remoteId === 'visa').id as string
    expect((await call('PUT', `/ledgers/personal/accounts/${visa}/bank`, { bankAccountId })).status).toBe(200)
    expect((await call('POST', `/bank/connections/${conn.body.id}/sync`)).body).toMatchObject({ ok: true })
    const id = (externalId: string) => personal.q.pluck<number>('SELECT id FROM transactions WHERE ledger_id = @ledger AND external_id = ?', externalId)!
    expect((await call('GET', `/ledgers/personal/transactions/${id('b2')}`)).body).toMatchObject(PLAIN)
    expect((await call('GET', `/ledgers/personal/transactions/${id('b1')}`)).body).toMatchObject(MARKED)

    // A transfer category on a record with no other side is refused, the mark's own way out isn't.
    const refused = await call('PATCH', `/ledgers/personal/transactions/${id('b1')}`, { categoryId: categoryId(personal, 'Credit card payment') })
    expect(refused).toMatchObject({ status: 400, message: expect.stringContaining('A transfer category is for a transfer. Make this a transfer with its other account') })
    expect((await call('PATCH', `/ledgers/personal/transactions/${id('b1')}`, { transferHint: true })).status).toBe(400)
    expect((await call('PATCH', `/ledgers/personal/transactions/${id('b1')}`, { transferHint: false })).body).toMatchObject(PLAIN)
    // The next sync doesn't mark it again.
    expect((await call('POST', `/bank/connections/${conn.body.id}/sync`)).body).toMatchObject({ ok: true })
    expect((await call('GET', `/ledgers/personal/transactions/${id('b1')}`)).body).toMatchObject(PLAIN)

    expect((await call('DELETE', `/ledgers/personal/review-rules/${made.body.id}`)).status).toBe(204)
    expect((await call('DELETE', `/ledgers/personal/review-rules/${made.body.id}`)).status).toBe(404)
    expect((await call('GET', '/ledgers/personal/review-rules')).body).toEqual([])
    const log = (await call('GET', '/ledgers/personal/activity?entity=review_rule')).body.items as Json[]
    expect(log.map((a) => a.summary)).toEqual(['Deleted the review rule “interac”', 'Added the review rule “interac”'])
  })
})
