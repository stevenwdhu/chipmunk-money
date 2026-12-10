import type { HTTPException } from 'hono/http-exception'
import { describe, expect, it } from 'vitest'
import { bulkUpdateSchema, importCommitSchema, recurringCreateSchema, transactionCreateSchema, transactionQuerySchema } from '@chipmunk/shared'
import { categoryId, makeAccount, testStorage } from '../test/helpers'
import { sharedWorld, TESTER } from '../test/shared-accounts'
import { addTx } from '../test/transaction-twins'
import { leaveSharedList } from './catalog'
import { updateCategory } from './categories'
import { arrivalSuggestion } from './categorize'
import type { AppContext } from './context'
import { commitImport } from './import'
import { createLabel } from './labels'
import { matchTransactions } from './matching'
import { createRecurring } from './recurring'
import { periodSummary } from './reports'
import { bulkUpdate, createTransaction, getTransaction, insertTransaction, listTransactions, updateTransaction, type Across } from './transactions'

/**
 * Outside transfers (.claude/plans/outside-transfers.md): a transfer with an account not in
 * Chipmunk is a record in a transfer category with no other side, made only when asked for
 * (`transferOutside`). Each test is named for the bullet of the plan's Contract it proves.
 */

const ONLY = 'A transfer category is for a transfer. Make this a transfer with its other account, or with an account not in Chipmunk, or pick an expense or income category.'
const BOTH = 'A transfer is with an account in Chipmunk or with one that isn’t, not both.'
const TRANSFERS = 'A transfer’s category is a transfer category, like Transfer.'
const NO_FEE = 'Only a transfer has a fee or a discount.'
const ADD_FIRST = 'Add a transfer category first, like Transfer.'
const OUTSIDE = { transferOutside: true, transferPairId: null, transferAccountId: null, transferHint: false, needsReview: false, categorySource: 'user' }

const status = async (fn: () => unknown) => {
  try {
    await fn()
  } catch (err) {
    return [(err as HTTPException).status, (err as Error).message]
  }
  return [200, '']
}
const money = (ctx: AppContext) => {
  const p = periodSummary(ctx, '2026-09-01', '2026-09-30')
  return [p.spentMinor, p.incomeMinor]
}

/** One ledger on its own category list, with a chequing, a savings and a credit card account, none synced. */
function ledger() {
  const storage = testStorage({ now: '2026-09-25T12:00:00Z' })
  const ctx = storage.registry.defaultContext()
  leaveSharedList(ctx)
  const chequing = makeAccount(ctx)
  const savings = makeAccount(ctx, 'Savings', 'savings')
  const visa = makeAccount(ctx, 'Visa', 'credit')
  const [transfer, payment, groceries] = [categoryId(ctx, 'Transfer'), categoryId(ctx, 'Credit card payment'), categoryId(ctx, 'Groceries')]
  const create = (input: Record<string, unknown>) => createTransaction(ctx, transactionCreateSchema.parse({ accountId: chequing, date: '2026-09-10', payee: 'To Wealthsimple', ...input }), { useAi: false })
  /** A plain record, as a sync or an import adds one. */
  const plain = (amountMinor: number, more: Parameters<typeof addTx>[5] = {}, accountId = chequing) => addTx(ctx, accountId, '2026-09-10', amountMinor, 'TFR WS', more)
  const outside = (amountMinor: number) => updateTransaction(ctx, plain(amountMinor), { transferOutside: true }).id
  const noTransferCategory = () => ctx.q.run("UPDATE categories SET archived_at = '2026-09-01' WHERE ledger_id = @ledger AND exclude_from_totals = 1")
  return { storage, ctx, chequing, savings, visa, transfer, payment, groceries, create, plain, outside, noTransferCategory }
}

describe('create with `transferOutside: true`', () => {
  it('takes the ledger’s transfer category, or the transfer category sent', async () => {
    const { ctx, visa, transfer, payment, create } = ledger()
    expect(await create({ amountMinor: -50_000, transferOutside: true })).toMatchObject({ ...OUTSIDE, categoryId: transfer, counted: false, counting: 'category' })
    // Money onto a credit card: the card payment category, as a transfer made with an account takes it.
    expect(await create({ accountId: visa, amountMinor: 20_000, transferOutside: true })).toMatchObject({ ...OUTSIDE, categoryId: payment })
    expect(await create({ amountMinor: 5_000, transferOutside: true, categoryId: payment })).toMatchObject({ ...OUTSIDE, categoryId: payment })
    expect(ctx.q.pluck('SELECT count(*) FROM transactions WHERE ledger_id = @ledger')).toBe(3)
  })

  it('is refused with an expense category, another account, a fee, parts, or no transfer category in the ledger', async () => {
    const { ctx, savings, groceries, create, plain, noTransferCategory } = ledger()
    const other = plain(5_000, {}, savings)
    expect(await status(() => create({ amountMinor: -5_000, transferOutside: true, categoryId: groceries }))).toEqual([400, TRANSFERS])
    expect(await status(() => create({ amountMinor: -5_000, transferOutside: true, transferAccountId: savings }))).toEqual([400, BOTH])
    expect(await status(() => create({ amountMinor: -5_000, transferOutside: true, transferPairId: other }))).toEqual([400, BOTH])
    expect(await status(() => create({ amountMinor: -5_000, transferOutside: true, transferFeeMinor: 100 }))).toEqual([400, NO_FEE])
    expect((await status(() => create({ amountMinor: -5_000, transferOutside: true, parts: [{ categoryId: groceries, amountMinor: -2_000 }, { categoryId: null, amountMinor: -3_000 }] })))[0]).toBe(400)
    noTransferCategory()
    expect(await status(() => create({ amountMinor: -5_000, transferOutside: true }))).toEqual([400, ADD_FIRST])
    expect(ctx.q.pluck('SELECT count(*) FROM transactions WHERE ledger_id = @ledger')).toBe(1)
  })

  it('without the flag, a transfer category on a record with no other side is still refused, with the new words', async () => {
    const { transfer, create } = ledger()
    expect(await status(() => create({ amountMinor: -5_000, categoryId: transfer }))).toEqual([400, ONLY])
    expect(await status(() => create({ amountMinor: -5_000, categoryId: transfer, transferOutside: false }))).toEqual([400, ONLY])
  })
})

describe('update with `transferOutside: true`', () => {
  it('makes an expense one, in the ledger’s transfer category or the one sent, and takes the “Looks like a transfer” mark off', () => {
    const { ctx, chequing, transfer, payment, groceries, plain } = ledger()
    expect(updateTransaction(ctx, plain(-5_000, { categoryId: groceries }), { transferOutside: true })).toMatchObject({ ...OUTSIDE, categoryId: transfer })
    expect(updateTransaction(ctx, plain(-5_000), { transferOutside: true, categoryId: payment })).toMatchObject({ ...OUTSIDE, categoryId: payment })
    // No category sent as null is the default one too, for one being made.
    expect(updateTransaction(ctx, plain(-5_000), { transferOutside: true, categoryId: null })).toMatchObject({ ...OUTSIDE, categoryId: transfer })
    const marked = insertTransaction(ctx, transactionCreateSchema.parse({ accountId: chequing, date: '2026-09-11', amountMinor: -7_000, payee: 'TFR OUT' }), {
      origin: 'sync',
      skipRecurring: true,
      suggestion: { categoryId: null, source: 'none', confidence: 0, reason: 'test', autoApply: false, transferHint: true },
    })
    expect(getTransaction(ctx, marked)).toMatchObject({ transferHint: true, needsReview: true, transferOutside: false, counted: false })
    expect(updateTransaction(ctx, marked, { transferOutside: true })).toMatchObject({ ...OUTSIDE, categoryId: transfer })
  })

  it('is refused with an expense category, another account, a fee, or no transfer category, and nothing changes', async () => {
    const { ctx, savings, groceries, plain, outside, noTransferCategory } = ledger()
    const id = plain(-5_000, { categoryId: groceries })
    const other = plain(5_000, {}, savings)
    const was = getTransaction(ctx, id)
    expect(await status(() => updateTransaction(ctx, id, { transferOutside: true, categoryId: groceries }))).toEqual([400, TRANSFERS])
    expect(await status(() => updateTransaction(ctx, id, { transferOutside: true, transferAccountId: savings }))).toEqual([400, BOTH])
    expect(await status(() => updateTransaction(ctx, id, { transferOutside: true, transferPairId: other }))).toEqual([400, BOTH])
    expect(await status(() => updateTransaction(ctx, id, { transferOutside: true, transferAccountId: savings, transferNew: true }))).toEqual([400, BOTH])
    expect(await status(() => updateTransaction(ctx, id, { transferOutside: true, transferFeeMinor: 100 }))).toEqual([400, NO_FEE])
    // One that stays an outside transfer keeps a transfer category.
    const stays = outside(-1_000)
    expect(await status(() => updateTransaction(ctx, stays, { transferOutside: true, categoryId: null }))).toEqual([400, TRANSFERS])
    expect(await status(() => updateTransaction(ctx, stays, { transferOutside: true, categoryId: groceries }))).toEqual([400, TRANSFERS])
    noTransferCategory()
    expect(await status(() => updateTransaction(ctx, id, { transferOutside: true }))).toEqual([400, ADD_FIRST])
    expect(getTransaction(ctx, id)).toEqual(was)
  })

  it('clears a fee and a discount the record had, and sent again on one that is outside already changes nothing', () => {
    const { ctx, transfer, plain } = ledger()
    const id = plain(-5_000)
    ctx.q.run('UPDATE transactions SET transfer_fee_minor = 150, transfer_discount_minor = 50, category_id = ? WHERE ledger_id = @ledger AND id = ?', transfer, id)
    expect(getTransaction(ctx, id)).toMatchObject({ transferOutside: true, transferFeeMinor: 150 })
    const made = updateTransaction(ctx, id, { transferOutside: true })
    expect(made).toMatchObject({ transferOutside: true, categoryId: transfer, transferFeeMinor: 0, transferDiscountMinor: 0, amountMinor: -5_000 })
    expect(updateTransaction(ctx, id, { transferOutside: true, notes: 'RRSP' })).toMatchObject({ transferOutside: true, categoryId: transfer, notes: 'RRSP' })
  })
})

describe('a transfer with an account, made an outside one', () => {
  it('deletes an other side the app added, and this record keeps its transfer category', async () => {
    const { ctx, savings, transfer, create } = ledger()
    const out = await create({ amountMinor: -20_000, transferAccountId: savings, transferFeeMinor: 100 })
    const into = out.transferPairId!
    expect(out).toMatchObject({ transferEntered: true, transferOutside: false, categoryId: transfer })
    expect(updateTransaction(ctx, out.id, { transferOutside: true })).toMatchObject({ ...OUTSIDE, categoryId: transfer, transferFeeMinor: 0, amountMinor: -20_000 })
    expect(ctx.q.pluck('SELECT deleted_at IS NOT NULL FROM transactions WHERE ledger_id = @ledger AND id = ?', into)).toBe(1)
  })

  it('leaves a matched other side as an expense or income with no category, never bonded with it again', () => {
    const { ctx, savings, transfer, payment, plain } = ledger()
    const out = plain(-20_000, { origin: 'sync' })
    const into = plain(20_000, { origin: 'sync' }, savings)
    expect(updateTransaction(ctx, out, { transferAccountId: savings })).toMatchObject({ transferPairId: into, transferMatched: true, categoryId: transfer })
    expect(getTransaction(ctx, into)).toMatchObject({ categoryId: transfer, counted: false })

    expect(updateTransaction(ctx, out, { transferOutside: true, categoryId: payment })).toMatchObject({ ...OUTSIDE, categoryId: payment })
    expect(getTransaction(ctx, into)).toMatchObject({ transferPairId: null, transferOutside: false, categoryId: null, counted: true })
    matchTransactions(ctx)
    expect(getTransaction(ctx, out)).toMatchObject({ ...OUTSIDE, categoryId: payment })
    expect(getTransaction(ctx, into)).toMatchObject({ transferPairId: null, transferHint: false, categoryId: null })
  })

  it('one that waits for its other side stops waiting', () => {
    const { ctx, savings, transfer, plain } = ledger()
    const id = plain(-3_000)
    // As when the account is synced and the record hasn't arrived: it names the account, with no other side.
    ctx.q.run("UPDATE transactions SET transfer_account_id = ?, category_id = ?, category_source = 'user' WHERE ledger_id = @ledger AND id = ?", savings, transfer, id)
    expect(getTransaction(ctx, id)).toMatchObject({ transferWaiting: true, transferOutside: false })
    expect(updateTransaction(ctx, id, { transferOutside: true })).toMatchObject({ ...OUTSIDE, transferWaiting: false, categoryId: transfer })
  })

  it('across ledgers needs both ledgers, and the other ledger’s record stays there with no category', async () => {
    const w = sharedWorld({ now: '2026-09-25T12:00:00Z' })
    const { personal, family, storage } = w
    leaveSharedList(personal)
    leaveSharedList(family)
    const chequing = makeAccount(personal, 'Chequing', 'chequing', 500_000)
    const joint = makeAccount(family, 'Joint', 'chequing')
    const across: Across = { ctxOf: storage.ctxOf, actor: TESTER }
    const out = addTx(personal, chequing, '2026-09-20', -10_000, 'TRANSFER', { origin: 'sync' })
    const into = addTx(family, joint, '2026-09-21', 10_000, 'TRANSFER', { origin: 'sync' })
    expect(updateTransaction(personal, out, { transferPairId: into }, across)).toMatchObject({ transferPairId: into, transferOutside: false })

    const limited: AppContext = { ...personal, usable: [personal.ledger.id] }
    expect((await status(() => updateTransaction(limited, out, { transferOutside: true }, across)))[0]).toBe(403)
    expect(getTransaction(personal, out)).toMatchObject({ transferPairId: into })

    expect(updateTransaction(personal, out, { transferOutside: true }, across)).toMatchObject({ ...OUTSIDE, categoryId: categoryId(personal, 'Transfer') })
    expect(getTransaction(family, into)).toMatchObject({ transferPairId: null, categoryId: null, transferOutside: false, counted: true })
  })
})

describe('`transferOutside: false`', () => {
  it('makes an outside transfer an expense or income, with no category or the one sent, and changes nothing on any other record', async () => {
    const { ctx, savings, transfer, groceries, create, plain, outside } = ledger()
    expect(updateTransaction(ctx, outside(-5_000), { transferOutside: false })).toMatchObject({ transferOutside: false, categoryId: null, categorySource: null, counted: true })
    expect(updateTransaction(ctx, outside(-5_000), { transferOutside: false, categoryId: groceries })).toMatchObject({ transferOutside: false, categoryId: groceries })
    // A transfer category with it says two things at once.
    const kept = outside(-5_000)
    expect(await status(() => updateTransaction(ctx, kept, { transferOutside: false, categoryId: transfer }))).toEqual([400, ONLY])
    expect(getTransaction(ctx, kept)).toMatchObject({ transferOutside: true })

    const expense = plain(-5_000, { categoryId: groceries })
    expect(updateTransaction(ctx, expense, { transferOutside: false })).toMatchObject({ transferOutside: false, categoryId: groceries })
    const made = await create({ amountMinor: -20_000, transferAccountId: savings })
    expect(updateTransaction(ctx, made.id, { transferOutside: false })).toMatchObject({ transferPairId: made.transferPairId, categoryId: transfer, transferOutside: false })
    // With an account named, it is a transfer with that account: the flag adds nothing.
    expect(updateTransaction(ctx, outside(-5_000), { transferOutside: false, transferAccountId: savings })).toMatchObject({ transferOutside: false, transferAccountId: savings, categoryId: transfer })
  })
})

describe('without the flag', () => {
  it('a transfer category is refused on a record with no other side, and an outside transfer may take another one', async () => {
    const { ctx, transfer, payment, groceries, plain, outside } = ledger()
    const expense = plain(-5_000, { categoryId: groceries })
    expect(await status(() => updateTransaction(ctx, expense, { categoryId: transfer }))).toEqual([400, ONLY])
    expect(await status(() => updateTransaction(ctx, plain(-5_000), { categoryId: transfer }))).toEqual([400, ONLY])
    expect(updateTransaction(ctx, outside(-5_000), { categoryId: payment })).toMatchObject({ ...OUTSIDE, categoryId: payment })
  })

  it('an expense or income category, or none, makes an outside transfer an expense or income', () => {
    const { ctx, groceries, outside } = ledger()
    expect(updateTransaction(ctx, outside(-5_000), { categoryId: groceries })).toMatchObject({ transferOutside: false, categoryId: groceries, counted: true })
    expect(updateTransaction(ctx, outside(-5_000), { categoryId: null })).toMatchObject({ transferOutside: false, categoryId: null, counted: true })
  })

  it('an account or a record makes an outside transfer a transfer with that account', () => {
    const { ctx, savings, transfer, plain, outside } = ledger()
    const made = updateTransaction(ctx, outside(-5_000), { transferAccountId: savings })
    expect(made).toMatchObject({ transferOutside: false, transferAccountId: savings, categoryId: transfer })
    expect(made.transferPairId).not.toBeNull()
    const into = plain(7_000, { origin: 'sync' }, savings)
    expect(updateTransaction(ctx, outside(-7_000), { transferPairId: into })).toMatchObject({ transferOutside: false, transferPairId: into, categoryId: transfer })
  })
})

describe('bulk update', () => {
  it('has no `transferOutside`, refuses a transfer category for a record with no other side, and gives an outside transfer another one', async () => {
    const { ctx, payment, groceries, plain, outside } = ledger()
    expect('transferOutside' in bulkUpdateSchema.shape).toBe(false)
    const expense = plain(-5_000, { categoryId: groceries })
    const [a, b] = [outside(-5_000), outside(6_000)]
    expect(await status(() => bulkUpdate(ctx, { ids: [a, expense], categoryId: payment }))).toEqual([400, ONLY])
    expect(getTransaction(ctx, a)).toMatchObject({ categoryId: categoryId(ctx, 'Transfer') })
    expect(bulkUpdate(ctx, { ids: [a, b], categoryId: payment })).toEqual({ updated: 2 })
    expect([a, b].map((id) => getTransaction(ctx, id))).toMatchObject([{ ...OUTSIDE, categoryId: payment }, { ...OUTSIDE, categoryId: payment }])
    // An expense category by bulk makes them expenses or income, as one at a time.
    bulkUpdate(ctx, { ids: [a], categoryId: groceries })
    expect(getTransaction(ctx, a)).toMatchObject({ transferOutside: false, categoryId: groceries })
  })
})

describe('counting', () => {
  it('follows its transfer category’s Exclude from totals switch, and `counting` sets it by hand', () => {
    const { ctx, transfer, outside } = ledger()
    const out = outside(-5_000)
    const into = outside(2_000)
    expect(money(ctx)).toEqual([0, 0])
    expect([out, into].map((id) => getTransaction(ctx, id).counted)).toEqual([false, false])

    // By hand, with the switch on.
    expect(updateTransaction(ctx, out, { counting: 'include' })).toMatchObject({ transferOutside: true, counting: 'include', counted: true })
    expect(money(ctx)).toEqual([5_000, 0])
    updateTransaction(ctx, out, { counting: 'category' })

    // The switch off: money out is spending and money in is income, on the transfer category's line.
    updateCategory(ctx, transfer, { excludeFromTotals: false })
    expect(money(ctx)).toEqual([5_000, 2_000])
    expect([out, into].map((id) => getTransaction(ctx, id))).toMatchObject([{ transferOutside: true, counted: true }, { transferOutside: true, counted: true }])
    // By hand, with the switch off.
    expect(updateTransaction(ctx, into, { counting: 'exclude' })).toMatchObject({ transferOutside: true, counting: 'exclude', counted: false })
    expect(money(ctx)).toEqual([5_000, 0])
  })
})

describe('the app never makes one by itself', () => {
  it('a synced row of a payee filed as an outside transfer gets the “Looks like a transfer” mark, and so does a file’s row in a transfer category', async () => {
    const { ctx, chequing, transfer, create } = ledger()
    await create({ amountMinor: -50_000, transferOutside: true })
    await create({ amountMinor: -50_000, transferOutside: true })
    const synced = insertTransaction(ctx, transactionCreateSchema.parse({ accountId: chequing, date: '2026-09-12', amountMinor: -50_000, payee: 'To Wealthsimple' }), {
      origin: 'sync',
      skipRecurring: true,
      suggestion: arrivalSuggestion(ctx, 'To Wealthsimple', -50_000),
    })
    expect(getTransaction(ctx, synced)).toMatchObject({ transferOutside: false, transferHint: true, categoryId: null })
    const { batchId } = commitImport(
      ctx,
      importCommitSchema.parse({ accountId: chequing, rows: [{ line: 2, date: '2026-09-13', payee: 'To RRSP', amountMinor: -10_000, categoryId: transfer, transferOutside: true }] }),
      { background: false },
    )
    const imported = ctx.q.pluck<number>('SELECT id FROM transactions WHERE ledger_id = @ledger AND import_batch_id = ?', batchId)!
    expect(getTransaction(ctx, imported)).toMatchObject({ transferOutside: false, transferHint: true, categoryId: null })
    matchTransactions(ctx)
    expect([synced, imported].map((id) => getTransaction(ctx, id).transferOutside)).toEqual([false, false])
  })
})

describe('review fixes', () => {
  it('a recurring item’s category isn’t put over an outside transfer’s, on create or on a later amount edit', async () => {
    const world = () => {
      const l = ledger()
      const item = createRecurring(l.ctx, recurringCreateSchema.parse({ payee: 'To Wealthsimple', expectedAmountMinor: -50_000, cadence: 'monthly', anchorDate: '2026-08-10', categoryId: l.groceries }))
      return { ...l, item }
    }
    const made = world()
    expect(await made.create({ amountMinor: -50_000, transferOutside: true })).toMatchObject({ recurringItemId: made.item.id, transferOutside: true, categoryId: made.transfer, counted: false })

    const { ctx, item, transfer, groceries, create } = world()
    const paid = await create({ amountMinor: -50_000 })
    expect(paid).toMatchObject({ recurringItemId: item.id, categoryId: groceries })
    expect(updateTransaction(ctx, paid.id, { transferOutside: true })).toMatchObject({ transferOutside: true, categoryId: transfer })
    expect(updateTransaction(ctx, paid.id, { amountMinor: -50_100 })).toMatchObject({ recurringItemId: item.id, transferOutside: true, categoryId: transfer, counted: false })
  })

  it('the list by label has an outside transfer only when it counts, as the label’s total does', () => {
    const { ctx, transfer, outside } = ledger()
    const label = createLabel(ctx, { name: 'Saving' })
    updateCategory(ctx, transfer, { labelIds: [label.id] })
    const out = outside(-5_000)
    const listed = () => listTransactions(ctx, transactionQuerySchema.parse({ labelId: String(label.id) })).items.map((t) => t.id)
    expect(listed()).toEqual([])
    updateTransaction(ctx, out, { counting: 'include' })
    expect(listed()).toEqual([out])
    updateTransaction(ctx, out, { counting: 'category' })
    updateCategory(ctx, transfer, { excludeFromTotals: false })
    expect(listed()).toEqual([out])
  })

  it('one with the app’s Transfer payee is called by “an account not in Chipmunk”, as a transfer is by its other account', async () => {
    const { create } = ledger()
    expect((await create({ payee: 'Transfer', amountMinor: -5_000, transferOutside: true })).payeeName).toBe('Transfer to an account not in Chipmunk')
    expect((await create({ payee: 'Transfer', amountMinor: 5_000, transferOutside: true })).payeeName).toBe('Transfer from an account not in Chipmunk')
    expect((await create({ amountMinor: -5_000, transferOutside: true })).payeeName).toBe('To Wealthsimple')
  })
})
