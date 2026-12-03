import type { HTTPException } from 'hono/http-exception'
import { describe, expect, it } from 'vitest'
import { activityQuerySchema, transactionCreateSchema, transactionUpdateSchema, transferCandidatesQuerySchema, type ApiKeyCreated } from '@chipmunk/shared'
import { createApp } from '../app'
import { clearForDemo } from '../db/seed-demo'
import { runDailyJobs } from '../jobs'
import { categoryId, fileLegacy, makeAccount } from '../test/helpers'
import { expectNoCrossLedgerReferences, sharedWorld, TESTER } from '../test/shared-accounts'
import { addTx } from '../test/transaction-twins'
import { deleteAccount } from './accounts'
import { diff, listActivity, recordActivity } from './activity'
import { applyRemoteTransactions } from './bank/apply'
import { applySwitch } from './bank/switching'
import { leaveSharedList } from './catalog'
import type { AppContext } from './context'
import { moveTransactions } from './moves'
import { periodSummary } from './reports'
import { eraseAll } from './setup'
import { removeMember } from './sharing'
import { setSplit } from './splits'
import {
  bulkUpdate,
  createTransaction,
  deleteTransaction,
  getTransaction,
  listTransferCandidates,
  purgeDeleted,
  restoreTransaction,
  updateTransaction,
  type Across,
} from './transactions'

/**
 * A transfer whose two sides two ledgers hold (.claude/plans/cross-ledger-transfers.md): Personal
 * has Chequing and the credit card Visa, which it shares with Family, and Family has Joint. Family
 * is on its own category list, so each ledger's transfer category is another row. Trip has nothing.
 */
function world() {
  const w = sharedWorld({ now: '2026-09-25T12:00:00Z' })
  const { personal, family, trip, storage } = w
  leaveSharedList(family)
  const chequing = makeAccount(personal, 'Chequing', 'chequing', 500_000)
  const joint = makeAccount(family, 'Joint', 'chequing')
  const across: Across = { ctxOf: storage.ctxOf, actor: TESTER }
  /** A record as a bank sends it. */
  const bank = (ctx: AppContext, accountId: number, amountMinor: number, date = '2026-09-20') => addTx(ctx, accountId, date, amountMinor, 'TRANSFER', { origin: 'sync' })
  /** A key limited to one ledger, as the route sets it on the request's context. */
  const only = (ctx: AppContext): AppContext => ({ ...ctx, usable: [ctx.ledger.id] })
  /** Personal sent $100.00 from Chequing, and Family got it in Joint: two records, linked from Personal. */
  const linked = () => {
    const out = bank(personal, chequing, -10_000)
    const into = bank(family, joint, 10_000, '2026-09-21')
    updateTransaction(personal, out, { transferPairId: into }, across)
    return { out, into }
  }
  const row = (ctx: AppContext, id: number) =>
    ctx.q.get<{ pair: number | null; linked: number; account: number | null; category: number | null; fee: number; discount: number; deleted: number }>(
      `SELECT transfer_pair_id AS pair, transfer_linked AS linked, transfer_account_id AS account, category_id AS category, transfer_fee_minor AS fee,
         transfer_discount_minor AS discount, deleted_at IS NOT NULL AS deleted FROM transactions WHERE ledger_id = @ledger AND id = ?`,
      id,
    )
  /** A record that is no transfer: no pair, no fee, no category. */
  const free = { pair: null, linked: 0, account: null, category: null, fee: 0, discount: 0, deleted: 0 }
  /** What the ledger's activity says of its transactions, oldest first. */
  const activity = (ctx: AppContext) => ctx.q.column<string>("SELECT summary FROM activity WHERE ledger_id = @ledger AND entity = 'transaction' ORDER BY id")
  const spent = (ctx: AppContext) => periodSummary(ctx, '2026-09-01', '2026-09-30').spentMinor
  const income = (ctx: AppContext) => periodSummary(ctx, '2026-09-01', '2026-09-30').incomeMinor
  const sound = () => expectNoCrossLedgerReferences(storage)
  return { ...w, personal, family, trip, chequing, joint, across, bank, only, linked, row, free, activity, spent, income, sound }
}

const status = (fn: () => unknown) => {
  try {
    fn()
  } catch (err) {
    return [(err as HTTPException).status, (err as Error).message]
  }
  return [200, '']
}
const BOTH = 'This record is linked as a transfer with a record in another ledger. Changing, unlinking or deleting it needs a key that can use both ledgers, or do it in the app.'
const NOT_THIS_KEYS = 'This key can’t use the ledger that record or account is in, so it can’t link a transfer there. Use a key that can use both ledgers, or do it in the app.'

describe('linking two records that two ledgers hold', () => {
  it('makes each the other’s side, in its own ledger’s transfer category, and neither ledger counts them', () => {
    const w = world()
    const out = w.bank(w.personal, w.chequing, -10_000)
    const into = w.bank(w.family, w.joint, 10_000, '2026-09-21')
    w.family.q.run('UPDATE transactions SET needs_review = 1, not_counted = 1 WHERE ledger_id = @ledger AND id = ?', into)
    expect([w.spent(w.personal), w.income(w.family)]).toEqual([10_000, 0])

    const mine = updateTransaction(w.personal, out, { transferPairId: into }, w.across)
    expect(mine).toMatchObject({
      transferPairId: into,
      transferLedger: { slug: 'family', name: 'Family' },
      transferAccountId: w.joint,
      transferMatched: true,
      transferEntered: false,
      transferPairAdded: false,
      transferWaiting: false,
      categoryId: categoryId(w.personal, 'Transfer'),
      categorySource: 'user',
    })
    const theirs = getTransaction(w.family, into)
    expect(theirs).toMatchObject({
      transferPairId: out,
      transferLedger: { slug: 'personal', name: 'Personal' },
      transferAccountId: w.chequing,
      transferMatched: true,
      transferEntered: false,
      transferPairAdded: false,
      transferWaiting: false,
      categoryId: categoryId(w.family, 'Transfer'),
      needsReview: false,
      notCounted: false,
      // Nothing of the record itself changed.
      amountMinor: 10_000,
      date: '2026-09-21',
      payee: 'TRANSFER',
    })
    expect(mine.categoryId).not.toBe(theirs.categoryId)
    // Neither names an account: a record never names an account its ledger doesn't have.
    expect([w.row(w.personal, out), w.row(w.family, into)]).toMatchObject([{ pair: into, linked: 1, account: null }, { pair: out, linked: 1, account: null }])
    expect([w.spent(w.personal), w.income(w.personal), w.spent(w.family), w.income(w.family)]).toEqual([0, 0, 0, 0])
    expect(w.activity(w.family)).toEqual(['Linked TRANSFER $100.00 on 2026-09-21 as a transfer with a record in Personal'])

    // Each side's category is its own ledger's: changing one leaves the other.
    const card = categoryId(w.personal, 'Credit card payment')
    expect(updateTransaction(w.personal, out, { categoryId: card }, w.across).categoryId).toBe(card)
    expect(getTransaction(w.family, into).categoryId).toBe(theirs.categoryId)
    w.sound()
  })

  it('names the other account and its ledger on a record called Transfer, and links as a record is added', async () => {
    const w = world()
    const into = w.bank(w.family, w.joint, 2_500)
    const out = await createTransaction(
      w.personal,
      transactionCreateSchema.parse({ accountId: w.chequing, date: '2026-09-20', amountMinor: -2_500, payee: 'Transfer', transferAccountId: w.joint, transferPairId: into }),
      { useAi: false, across: w.across },
    )
    expect(out).toMatchObject({ transferPairId: into, transferLedger: { slug: 'family' }, transferAccountId: w.joint, payeeName: 'Transfer to Joint · Family', transferMatched: true })
    expect(getTransaction(w.family, into)).toMatchObject({ transferPairId: out.id, transferLedger: { slug: 'personal' }, amountMinor: 2_500 })
    w.sound()
  })

  it('keeps the balance rule: a record with another amount needs a fee or a discount for the difference', () => {
    const w = world()
    const out = w.bank(w.personal, w.chequing, -10_100)
    const into = w.bank(w.family, w.joint, 10_000)
    expect(() => updateTransaction(w.personal, out, { transferPairId: into }, w.across)).toThrow('can’t be this transfer’s other side')
    expect(w.row(w.family, into)).toEqual(w.free)
    expect(updateTransaction(w.personal, out, { transferPairId: into, transferFeeMinor: 100 }, w.across)).toMatchObject({ transferPairId: into, transferFeeMinor: 100, amountMinor: -10_100 })

    // An edit that would leave them unbalanced is refused, and nothing of the other ledger's record follows.
    expect(() => updateTransaction(w.personal, out, { transferFeeMinor: 0 }, w.across)).toThrow('The two sides are $1.00 apart: $101.00 leaves Chequing and $100.00 reaches Joint in Family')
    // Both sides' fees can be set from one ledger, as for any matched transfer.
    updateTransaction(w.personal, out, { transferFeeMinor: 50, pairFeeMinor: 50 }, w.across)
    expect([w.row(w.personal, out)!.fee, w.row(w.family, into)!.fee]).toEqual([50, 50])
    expect(getTransaction(w.family, into).amountMinor).toBe(10_000)
    // From the other ledger too.
    expect(() => updateTransaction(w.family, into, { transferFeeMinor: 0 }, w.across)).toThrow('$100.50 leaves Chequing in Personal and $100.00 reaches Joint')
    w.sound()
  })

  it('refuses the same account on both sides, a split row, a new record in another ledger, and an account there with no record chosen', () => {
    const w = world()
    // Visa is in both ledgers: a record of each on it isn't a transfer.
    const mine = w.bank(w.personal, w.visa, -4_000)
    const theirs = w.bank(w.family, w.visa, 4_000)
    expect(() => updateTransaction(w.personal, mine, { transferPairId: theirs }, w.across)).toThrow('Pick a different account to transfer to')
    // Personal chequing pays the shared card, and Family holds the payment: that is one.
    const paid = w.bank(w.personal, w.chequing, -4_000)
    expect(updateTransaction(w.personal, paid, { transferPairId: theirs }, w.across)).toMatchObject({ transferPairId: theirs, transferLedger: { slug: 'family' }, transferAccountId: w.visa })
    expect(getTransaction(w.family, theirs)).toMatchObject({ transferPairId: paid, categoryId: categoryId(w.family, 'Credit card payment') })

    // Family's share of a payment Personal holds is a split row: never a transfer's side.
    const payment = w.bank(w.personal, w.visa, 9_000)
    fileLegacy(w.personal, payment)
    setSplit(w.personal, w.ctxOf, payment, { shares: [{ ledger: 'family', amountMinor: 3_000 }] }, { actor: TESTER, usable: null })
    const share = w.family.q.pluck<number>('SELECT id FROM transactions WHERE ledger_id = @ledger AND split_of = ? AND amount_minor > 0', payment)!
    const sent = w.bank(w.personal, w.chequing, -3_000)
    expect(() => updateTransaction(w.personal, sent, { transferPairId: share }, w.across)).toThrow('can’t be this transfer’s other side')

    // The app never adds the other side in another ledger, and never waits for one there.
    const out = w.bank(w.personal, w.chequing, -700)
    expect(status(() => updateTransaction(w.personal, out, { transferAccountId: w.joint, transferNew: true }, w.across))).toEqual([
      400,
      'That account is in another ledger, and the app doesn’t add a record to another ledger. Choose the record there that is its other side.',
    ])
    expect(status(() => updateTransaction(w.personal, out, { transferAccountId: w.joint }, w.across))).toEqual([400, 'That account is in another ledger. Choose the record there that is its other side.'])
    expect(w.row(w.personal, out)).toEqual(w.free)
    // A record in another account than the one named, and one that isn't there.
    const into = w.bank(w.family, w.joint, 700)
    expect(() => updateTransaction(w.personal, out, { transferAccountId: w.visa, transferPairId: into }, w.across)).toThrow('That record is in another account')
    expect(status(() => updateTransaction(w.personal, out, { transferPairId: 999_999 }, w.across))[0]).toBe(400)
    // Without the other ledger's context nothing links across ledgers.
    expect(() => updateTransaction(w.personal, out, { transferPairId: into })).toThrow('can’t be this transfer’s other side')
    expect(w.row(w.family, into)).toEqual(w.free)
    w.sound()
  })
})

describe('ending a link across ledgers', () => {
  it('unlinks both records, each in its ledger, with an entry in the other ledger’s activity', () => {
    const w = world()
    const { out, into } = w.linked()
    expect(updateTransaction(w.personal, out, { transferPairId: null }, w.across)).toMatchObject({ transferPairId: null, transferLedger: null, transferAccountId: null, categoryId: null })
    expect([w.row(w.personal, out), w.row(w.family, into)]).toEqual([w.free, w.free])
    // Both count again, and the pair isn't remembered: a rejection can't hold two ledgers.
    expect([w.spent(w.personal), w.income(w.family)]).toEqual([10_000, 10_000])
    expect(w.storage.sqlite.prepare('SELECT count(*) FROM transfer_rejections WHERE in_id <> out_id').pluck().get()).toBe(0)
    expect(w.activity(w.family)).toEqual([
      'Linked TRANSFER $100.00 on 2026-09-21 as a transfer with a record in Personal',
      'TRANSFER $100.00 on 2026-09-21 is no longer a transfer: its other side in Personal was unlinked',
    ])
    w.sound()

    // From the other ledger, by giving its record an income category.
    updateTransaction(w.personal, out, { transferPairId: into }, w.across)
    expect(updateTransaction(w.family, into, { categoryId: categoryId(w.family, 'Salary') }, w.across)).toMatchObject({ transferPairId: null, categoryId: categoryId(w.family, 'Salary') })
    expect(w.row(w.personal, out)).toEqual(w.free)
    expect(w.activity(w.personal).at(-1)).toBe('TRANSFER -$100.00 on 2026-09-20 is no longer a transfer: its other side in Family was unlinked')
    w.sound()
  })

  it('deleting one side lets the other go, and restoring it doesn’t link them again', () => {
    const w = world()
    const { out, into } = w.linked()
    deleteTransaction(w.personal, out, w.across)
    expect(w.row(w.personal, out)).toEqual({ ...w.free, deleted: 1 })
    expect(w.row(w.family, into)).toEqual(w.free)
    expect(w.income(w.family)).toBe(10_000)
    expect(w.activity(w.family).at(-1)).toBe('TRANSFER $100.00 on 2026-09-21 is no longer a transfer: its other side in Personal was deleted')
    expect(restoreTransaction(w.personal, out)).toMatchObject({ transferPairId: null, transferLedger: null })
    expect(w.row(w.family, into)).toEqual(w.free)
    w.sound()

    // Many at a time, the same way.
    updateTransaction(w.personal, out, { transferPairId: into }, w.across)
    expect(bulkUpdate(w.personal, { ids: [out], delete: true }, w.across)).toEqual({ updated: 1 })
    expect(w.row(w.family, into)).toEqual(w.free)
    w.sound()
  })

  it('the purge lets go of a record that still names a deleted one', () => {
    const w = world()
    const { out, into } = w.linked()
    // Nothing leaves a deleted side linked: this one is made by hand.
    w.personal.q.run("UPDATE transactions SET deleted_at = '2026-08-01T00:00:00Z' WHERE ledger_id = @ledger AND id = ?", out)
    purgeDeleted(w.personal, 30, w.across)
    expect(w.row(w.personal, out)).toBeUndefined()
    expect(w.row(w.family, into)).toEqual(w.free)
    w.sound()

    // The nightly job runs it with every ledger's context.
    const again = w.linked()
    w.family.q.run("UPDATE transactions SET deleted_at = '2026-08-01T00:00:00Z' WHERE ledger_id = @ledger AND id = ?", again.into)
    expect(runDailyJobs(w.storage)).toEqual([])
    expect(w.row(w.personal, again.out)).toEqual(w.free)
    w.sound()
  })

  it('deleting an account lets go of the records other ledgers hold', () => {
    const w = world()
    const { out, into } = w.linked()
    deleteAccount(w.personal, w.ctxOf, w.chequing, null, TESTER)
    expect(w.row(w.personal, out)).toBeUndefined()
    expect(w.row(w.family, into)).toEqual(w.free)
    expect(w.activity(w.family).at(-1)).toBe('TRANSFER $100.00 on 2026-09-21 is no longer a transfer: its other side in Personal went with its account')
    w.sound()
  })

  it('deleting a ledger lets go of the records other ledgers hold', () => {
    const w = world()
    const { out, into } = w.linked()
    // Trip has a transfer with Family too, and is the ledger that goes.
    const cash = makeAccount(w.trip, 'Cash', 'cash')
    const spentThere = w.bank(w.trip, cash, -3_000)
    const got = w.bank(w.family, w.joint, 3_000)
    updateTransaction(w.trip, spentThere, { transferPairId: got }, w.across)
    const { changes } = w.storage.registry.remove(w.trip.ledger.id, { actor: TESTER })
    expect(changes).toContain('1 transfer with a record in another ledger is unlinked. The other ledger’s records stay there and count again.')
    expect(w.row(w.family, got)).toEqual(w.free)
    expect(w.activity(w.family).at(-1)).toBe('TRANSFER $30.00 on 2026-09-20 is no longer a transfer: its other side in Trip went with the ledger')
    // The other transfer is as it was.
    expect([w.row(w.personal, out)!.pair, w.row(w.family, into)!.pair]).toEqual([into, out])
    w.sound()
  })

  it('erasing a ledger, or clearing it for the demo, lets go of the records other ledgers hold', () => {
    const w = world()
    const { into } = w.linked()
    // Visa is shared: Personal answers what's asked first, and Family becomes its home.
    removeMember(w.personal, w.ctxOf, w.visa, w.family.ledger.id, TESTER)
    const { changes } = eraseAll(w.storage, w.personal, { actor: TESTER })
    expect(changes).toContain('1 transfer with a record in another ledger is unlinked. The other ledger’s records stay there and count again.')
    expect(w.row(w.family, into)).toEqual(w.free)
    expect(w.personal.q.pluck('SELECT count(*) FROM transactions WHERE ledger_id = @ledger')).toBe(0)
    w.sound()

    const account = makeAccount(w.personal, 'Chequing', 'chequing')
    const out = w.bank(w.personal, account, -10_000)
    updateTransaction(w.personal, out, { transferPairId: into }, w.across)
    clearForDemo(w.storage, w.personal)
    expect(w.row(w.family, into)).toEqual(w.free)
    w.sound()
  })

  it('moving a linked record to another ledger keeps the link, and into the ledger that holds its other side makes it an ordinary transfer', () => {
    const w = world()
    w.share(w.trip)
    // Personal's record on Visa is linked with Family's on Joint, and goes to Trip: a third ledger holds the other side.
    const onCard = w.bank(w.personal, w.visa, 4_000)
    const paid = w.bank(w.family, w.joint, -4_000)
    updateTransaction(w.personal, onCard, { transferPairId: paid }, w.across)
    expect(moveTransactions(w.personal, w.ctxOf, { ids: [onCard], to: w.trip.ledger.id }, TESTER).transfers).toEqual([{ id: onCard, pairId: paid, ledger: 'family' }])
    expect(w.row(w.trip, onCard)).toMatchObject({ pair: paid, linked: 1, account: null, category: categoryId(w.trip, 'Credit card payment') })
    expect(w.row(w.family, paid)).toMatchObject({ pair: onCard, linked: 1, account: null, category: categoryId(w.family, 'Credit card payment') })
    expect(getTransaction(w.family, paid).transferLedger).toEqual({ slug: 'trip', name: 'Trip' })
    expect(w.activity(w.family).at(-1)).toBe('The other side of the transfer TRANSFER -$40.00 on 2026-09-20 moved from Personal to Trip, and the two stay linked')
    expect([w.spent(w.family), w.income(w.trip)]).toEqual([0, 0])
    w.sound()

    // A key that can't use the ledger of the other side can't move it: that ledger's record is written.
    const keyed: AppContext = { ...w.trip, usable: [w.trip.ledger.id, w.personal.ledger.id] }
    expect(status(() => moveTransactions(keyed, w.ctxOf, { ids: [onCard], to: w.personal.ledger.id }, TESTER))).toEqual([
      403,
      'TRANSFER ($40.00 on 2026-09-20) is a transfer with a record in a ledger this key can’t use. Moving it needs a key that can use that ledger too, or do it in the app.',
    ])
    expect([w.row(w.trip, onCard)!.pair, w.row(w.family, paid)!.pair]).toEqual([paid, onCard])

    // Into the ledger that holds its other side: the two are one ledger's records, an ordinary matched transfer.
    const again = w.bank(w.personal, w.visa, 6_000)
    const paidAgain = w.bank(w.family, w.joint, -6_000)
    updateTransaction(w.family, paidAgain, { transferPairId: again }, w.across)
    expect(moveTransactions(w.personal, w.ctxOf, { ids: [again], to: w.family.ledger.id }, TESTER).transfers).toEqual([{ id: again, pairId: paidAgain, ledger: 'family' }])
    expect([w.row(w.family, again)!.pair, w.row(w.family, paidAgain)!.pair]).toEqual([paidAgain, again])
    expect(getTransaction(w.family, again)).toMatchObject({ transferLedger: null, transferAccountId: w.joint, transferMatched: true })
    expect(getTransaction(w.family, paidAgain)).toMatchObject({ transferLedger: null, transferAccountId: w.visa, transferMatched: true })
    expect(w.activity(w.family).filter((s) => s.includes('no longer a transfer'))).toEqual([])
    w.sound()

    // A ledger that stops sharing the card sends its records home: their links stay too, inside Personal now.
    const theirs = w.bank(w.family, w.visa, 2_000)
    const mine = w.bank(w.personal, w.chequing, -2_000)
    updateTransaction(w.personal, mine, { transferPairId: theirs }, w.across)
    removeMember(w.personal, w.ctxOf, w.visa, w.family.ledger.id, TESTER, { rows: 'home' })
    expect([w.row(w.personal, theirs)!.pair, w.row(w.personal, mine)!.pair]).toEqual([mine, theirs])
    expect([getTransaction(w.personal, theirs).transferLedger, getTransaction(w.personal, mine).transferLedger]).toEqual([null, null])
    expect(w.activity(w.personal).filter((s) => s.includes('no longer a transfer'))).toEqual([])
    w.sound()
  })

  it('the bank removing a record lets its other side go', () => {
    const w = world()
    const sent = { remoteId: 'c1', date: '2026-09-20', amountMinor: -10_000, payee: 'TFR', description: 'TFR', pending: true, raw: {} }
    applyRemoteTransactions(w.personal, w.ctxOf, w.chequing, [sent], { removed: [], floor: null }, 'plaid')
    const out = w.personal.q.pluck<number>("SELECT id FROM transactions WHERE ledger_id = @ledger AND external_id = 'c1'")!
    const into = w.bank(w.family, w.joint, 10_000)
    updateTransaction(w.family, into, { transferPairId: out }, w.across)
    expect(w.row(w.personal, out)).toMatchObject({ pair: into, linked: 1 })
    expect(applyRemoteTransactions(w.personal, w.ctxOf, w.chequing, [], { removed: [{ remoteId: 'c1' }], floor: null }, 'plaid')).toMatchObject({ removed: 1 })
    expect(w.row(w.personal, out)).toEqual({ ...w.free, deleted: 1 })
    expect(w.row(w.family, into)).toEqual(w.free)
    expect(w.activity(w.family).at(-1)).toBe('TRANSFER $100.00 on 2026-09-20 is no longer a transfer: its other side in Personal was removed by the bank')
    w.sound()
  })
})

describe('switching the account to another bank connection', () => {
  it('removing a record in the review lets its other side go, as the bank removing it does', () => {
    const w = world()
    const { out, into } = w.linked()
    const input = { bankAccountId: 'other', from: '2026-09-01', version: 'v', pairs: [], skip: [], remove: [out] }
    expect(applySwitch(w.personal, w.ctxOf, w.chequing, 'plaid', [], input)).toMatchObject({ removed: 1 })
    expect(w.row(w.personal, out)).toEqual({ ...w.free, deleted: 1 })
    expect(w.row(w.family, into)).toEqual(w.free)
    expect(w.activity(w.family).at(-1)).toBe('TRANSFER $100.00 on 2026-09-21 is no longer a transfer: its other side in Personal was deleted')
    w.sound()
  })
})

describe('a key limited to one of the two ledgers', () => {
  it('reads its own record without the other ledger, and can’t link, change, unlink or delete it', async () => {
    const w = world()
    const mine = w.only(w.personal)
    const loose = w.bank(w.personal, w.chequing, -700)
    const there = w.bank(w.family, w.joint, 700)
    // The same answer for a record or an account in a ledger it can't use as for one that isn't there.
    for (const id of [there, 999_999]) expect(status(() => updateTransaction(mine, loose, { transferPairId: id }, w.across))).toEqual([403, NOT_THIS_KEYS])
    for (const id of [w.joint, 999_999]) {
      expect(status(() => updateTransaction(mine, loose, { transferAccountId: id }, w.across))).toEqual([403, NOT_THIS_KEYS])
      expect(status(() => listTransferCandidates(mine, transferCandidatesQuerySchema.parse({ accountId: id, amountMinor: 700, side: 'in', date: '2026-09-20' }), w.across))).toEqual([403, NOT_THIS_KEYS])
    }
    await expect(
      createTransaction(mine, transactionCreateSchema.parse({ accountId: w.chequing, date: '2026-09-20', amountMinor: -700, payee: 'X', transferPairId: there }), { useAi: false, across: w.across }),
    ).rejects.toThrow(NOT_THIS_KEYS)
    expect(w.row(w.family, there)).toEqual(w.free)

    const { out, into } = w.linked()
    const before = [w.row(w.personal, out), w.row(w.family, into)]
    expect(getTransaction(mine, out)).toMatchObject({ transferPairId: into, transferLedger: null, transferAccountId: null, transferMatched: true, transferWaiting: false, payeeName: 'TRANSFER' })
    expect(status(() => updateTransaction(mine, out, { transferPairId: null }, w.across))).toEqual([403, BOTH])
    expect(status(() => updateTransaction(mine, out, { transferAccountId: null }, w.across))).toEqual([403, BOTH])
    expect(status(() => updateTransaction(mine, out, { categoryId: categoryId(w.personal, 'Groceries') }, w.across))).toEqual([403, BOTH])
    expect(status(() => updateTransaction(mine, out, { transferFeeMinor: 100 }, w.across))).toEqual([403, BOTH])
    expect(status(() => updateTransaction(mine, out, { pairFeeMinor: 100 }, w.across))).toEqual([403, BOTH])
    expect(status(() => deleteTransaction(mine, out, w.across))).toEqual([403, BOTH])
    expect(status(() => bulkUpdate(mine, { ids: [out], delete: true }, w.across))).toEqual([403, BOTH])
    expect(status(() => deleteAccount(mine, w.ctxOf, w.chequing, mine.usable, TESTER))).toEqual([403, BOTH])
    expect([w.row(w.personal, out), w.row(w.family, into)]).toEqual(before)
    // What is its own record's alone, it can still change.
    expect(updateTransaction(mine, out, { notes: 'rent', categoryId: categoryId(w.personal, 'Credit card payment') }, w.across)).toMatchObject({ notes: 'rent', transferPairId: into })
    w.sound()
  })

  it('over HTTP: the app links and both ledgers’ activity says so, and the key gets 403 and no other ledger', async () => {
    const w = world()
    const app = createApp(w.storage, { trustedHeader: null })
    const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await app.request(`/api/v1${url}`, {
        method,
        headers: { 'sec-fetch-site': 'same-origin', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await res.text()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return { status: res.status, body: (text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text) as any }
    }
    const made = await call('POST', '/api-keys', { name: 'personal only', scopes: ['write'], ledgers: [w.personal.ledger.id] })
    const key = { authorization: `Bearer ${(made.body as ApiKeyCreated).key}`, 'sec-fetch-site': 'none' }
    const out = w.bank(w.personal, w.chequing, -10_000)
    const into = w.bank(w.family, w.joint, 10_000)

    const offered = await call('GET', `/ledgers/personal/transactions/transfer-candidates?accountId=${w.joint}&ownAccountId=${w.chequing}&amountMinor=10000&side=in&date=2026-09-20&exceptId=${out}`)
    expect(offered.body).toMatchObject([{ transaction: { id: into }, ledger: { slug: 'family', name: 'Family' }, auto: false, current: false, exact: true }])
    expect((await call('PATCH', `/ledgers/personal/transactions/${out}`, { transferPairId: into }, key)).status).toBe(403)
    const linked = await call('PATCH', `/ledgers/personal/transactions/${out}`, { transferAccountId: w.joint, transferPairId: into })
    expect([linked.status, linked.body.transferLedger, linked.body.transferAccountId]).toEqual([200, { slug: 'family', name: 'Family' }, w.joint])
    expect((await call('GET', `/ledgers/family/transactions/${into}`)).body).toMatchObject({ transferPairId: out, transferLedger: { slug: 'personal' }, transferAccountId: w.chequing })
    const summaries = async (slug: string) => ((await call('GET', `/ledgers/${slug}/activity?entity=transaction`)).body.items as Array<{ summary: string }>).map((a) => a.summary)
    expect(await summaries('personal')).toEqual(['Edited TRANSFER -$100.00 on 2026-09-20'])
    expect(await summaries('family')).toEqual(['Linked TRANSFER $100.00 on 2026-09-20 as a transfer with a record in Personal'])

    // The key reads its record, and nothing of the other ledger.
    expect((await call('GET', `/ledgers/personal/transactions/${out}`, undefined, key)).body).toMatchObject({ transferPairId: into, transferLedger: null, transferAccountId: null, transferMatched: true })
    expect((await call('GET', `/ledgers/personal/transactions?accountId=${w.chequing}`, undefined, key)).body.items[0]).toMatchObject({ id: out, transferLedger: null, transferAccountId: null })
    expect((await call('GET', `/ledgers/personal/transactions/transfer-candidates?accountId=${w.joint}&amountMinor=10000&side=in&date=2026-09-20`, undefined, key)).status).toBe(403)
    for (const res of [
      await call('PATCH', `/ledgers/personal/transactions/${out}`, { transferPairId: null }, key),
      await call('DELETE', `/ledgers/personal/transactions/${out}`, undefined, key),
      await call('POST', '/ledgers/personal/transactions/bulk', { ids: [out], delete: true }, key),
    ]) {
      expect([res.status, res.body.error.message]).toEqual([403, BOTH])
    }
    expect(w.row(w.family, into)).toMatchObject({ pair: out, linked: 1 })

    // The app unlinks: both ledgers' activity says so.
    expect((await call('PATCH', `/ledgers/family/transactions/${into}`, { transferPairId: null })).status).toBe(200)
    expect([w.row(w.personal, out), w.row(w.family, into)]).toEqual([w.free, w.free])
    expect((await summaries('family'))[0]).toBe('Edited TRANSFER $100.00 on 2026-09-20')
    expect((await summaries('personal'))[0]).toBe('TRANSFER -$100.00 on 2026-09-20 is no longer a transfer: its other side in Family was unlinked')
    w.sound()
  })
})

describe('the records offered as a transfer’s other side', () => {
  it('are the ones on the account in every ledger the caller may use, each with its ledger', () => {
    const w = world()
    const query = (accountId: number, more: Record<string, unknown> = {}) =>
      transferCandidatesQuerySchema.parse({ accountId, ownAccountId: w.chequing, amountMinor: 5_000, side: 'in', date: '2026-09-20', ...more })
    const offered = (ctx: AppContext, accountId: number, more: Record<string, unknown> = {}, across: Across | null = w.across) =>
      listTransferCandidates(ctx, query(accountId, more), across ?? undefined).map((c) => ({ id: c.transaction.id, ledger: c.ledger?.slug ?? null, auto: c.auto, current: c.current, exact: c.exact }))
    // On Family's own account.
    const inJoint = w.bank(w.family, w.joint, 5_000)
    w.bank(w.family, w.joint, -5_000)
    w.bank(w.family, w.joint, 5_000, '2026-07-01')
    const other = w.bank(w.family, w.joint, 4_900)
    expect(offered(w.personal, w.joint)).toEqual([{ id: inJoint, ledger: 'family', auto: false, current: false, exact: true }])
    expect(offered(w.personal, w.joint, { near: true }).map((c) => [c.id, c.exact])).toEqual([[inJoint, true], [other, false]])
    // On the card both have: this ledger's records first, then the other ledger's.
    const mine = w.bank(w.personal, w.visa, 5_000)
    const theirs = w.bank(w.family, w.visa, 5_000)
    expect(offered(w.personal, w.visa)).toEqual([
      { id: mine, ledger: null, auto: true, current: false, exact: true },
      { id: theirs, ledger: 'family', auto: false, current: false, exact: true },
    ])
    // Not without the other ledgers' contexts, not a ledger the key can't use, and none for an account that isn't there.
    expect(offered(w.personal, w.visa, {}, null).map((c) => c.id)).toEqual([mine])
    expect(offered(w.only(w.personal), w.visa).map((c) => c.id)).toEqual([mine])
    expect(offered(w.personal, 999_999)).toEqual([])

    // The other side it has now is always listed, and no other transfer's side is.
    const out = w.bank(w.personal, w.chequing, -5_000)
    updateTransaction(w.personal, out, { transferPairId: theirs }, w.across)
    expect(offered(w.personal, w.visa, { exceptId: out })).toEqual([
      { id: mine, ledger: null, auto: true, current: false, exact: true },
      { id: theirs, ledger: 'family', auto: false, current: true, exact: true },
    ])
    expect(offered(w.personal, w.visa).map((c) => c.id)).toEqual([mine])
    w.sound()
  })
})

describe('a side set to zero', () => {
  it('is refused, across ledgers and inside one', () => {
    const w = world()
    const NOTHING = 'The fee and discount leave nothing to transfer. A transfer’s amount is more than zero.'
    const out = addTx(w.personal, w.chequing, '2026-09-20', -10_000, 'To Joint')
    const into = w.bank(w.family, w.joint, 10_000, '2026-09-21')
    updateTransaction(w.personal, out, { transferPairId: into }, w.across)
    expect(status(() => updateTransaction(w.personal, out, { amountMinor: 0 }, w.across))).toEqual([400, NOTHING])
    expect(getTransaction(w.personal, out)).toMatchObject({ amountMinor: -10_000, transferPairId: into })

    const savings = makeAccount(w.personal, 'Savings', 'savings')
    const leaves = addTx(w.personal, w.chequing, '2026-09-20', -5_000, 'To Savings')
    const arrives = w.bank(w.personal, savings, 5_000)
    updateTransaction(w.personal, leaves, { transferPairId: arrives })
    expect(status(() => updateTransaction(w.personal, leaves, { amountMinor: 0 }))).toEqual([400, NOTHING])
    expect(getTransaction(w.personal, leaves)).toMatchObject({ amountMinor: -5_000, transferPairId: arrives })
  })
})

describe('giving a transfer across ledgers an other side in this ledger', () => {
  const FORM = { date: '2026-09-20', datetime: null, notes: null, tags: [] }

  it('to another account of this ledger ends the link with the other ledger’s record, which stays and counts again', () => {
    for (const origin of ['manual', 'sync'] as const) {
      const w = world()
      const savings = makeAccount(w.personal, 'Savings', 'savings')
      const out = addTx(w.personal, w.chequing, '2026-09-20', -10_000, 'TRANSFER', { origin })
      const into = w.bank(w.family, w.joint, 10_000, '2026-09-21')
      updateTransaction(w.personal, out, { transferPairId: into }, w.across)
      updateTransaction(w.personal, out, transactionUpdateSchema.parse({ accountId: w.chequing, ...FORM, transferAccountId: savings }), w.across)
      expect(getTransaction(w.personal, out)).toMatchObject({ transferAccountId: savings, transferLedger: null })
      expect(w.row(w.family, into)).toEqual(w.free)
      expect(w.income(w.family)).toBe(10_000)
      expect(w.activity(w.family).at(-1)).toBe('TRANSFER $100.00 on 2026-09-21 is no longer a transfer: its other side in Personal was unlinked')
      w.sound()
    }
  })

  it('“A new record” on an account both ledgers have adds it in this ledger and lets the other ledger’s record go', () => {
    const w = world()
    const out = addTx(w.personal, w.chequing, '2026-09-20', -10_000, 'TRANSFER')
    const into = w.bank(w.family, w.visa, 10_000)
    updateTransaction(w.personal, out, { transferPairId: into }, w.across)
    const now = updateTransaction(w.personal, out, transactionUpdateSchema.parse({ accountId: w.chequing, ...FORM, transferAccountId: w.visa, transferNew: true }), w.across)
    expect(now).toMatchObject({ transferAccountId: w.visa, transferLedger: null, transferPairAdded: true })
    expect(getTransaction(w.personal, now.transferPairId!)).toMatchObject({ accountId: w.visa, amountMinor: 10_000, transferPairId: out })
    expect(w.row(w.family, into)).toEqual(w.free)
    w.sound()
  })
})

describe('a bulk change a key is refused', () => {
  it('changes nothing: the records before the refused one are left as they were', () => {
    const w = world()
    const mine = w.only(w.personal)
    const plain = addTx(w.personal, w.chequing, '2026-09-19', -1_234, 'Cafe')
    const { out } = w.linked()
    expect(status(() => bulkUpdate(mine, { ids: [plain, out], delete: true }, w.across))).toEqual([403, BOTH])
    expect([w.row(w.personal, plain)!.deleted, w.row(w.personal, out)!.deleted]).toEqual([0, 0])
  })
})

describe('the activity a key limited to one of the two ledgers reads', () => {
  it('has nothing of the other ledger that the record hides from it, and is whole for the app', () => {
    const w = world()
    const out = w.bank(w.personal, w.chequing, -10_000)
    const into = w.bank(w.family, w.joint, 10_000)
    const before = getTransaction(w.personal, out)
    const after = updateTransaction(w.personal, out, { transferPairId: into }, w.across)
    recordActivity(w.personal, TESTER, { action: 'update', entity: 'transaction', entityId: out, summary: 'Edited', ...diff(before, after)! })
    // A bulk entry lists its records, and an account of this ledger is the key's to read.
    recordActivity(w.personal, TESTER, { action: 'bulk_update', entity: 'transaction', summary: 'Changed', after: [{ id: out, transferAccountId: w.joint }, { id: 99, transferAccountId: w.visa }] })
    const read = (ctx: AppContext) => listActivity(ctx, activityQuerySchema.parse({ entity: 'transaction' })).items.map((a) => a.after)
    expect(read(w.personal)).toMatchObject([[{ transferAccountId: w.joint }, { transferAccountId: w.visa }], { transferPairId: into, transferLedger: { slug: 'family', name: 'Family' }, transferAccountId: w.joint }])
    expect(read(w.only(w.personal))).toMatchObject([[{ transferAccountId: null }, { transferAccountId: w.visa }], { transferPairId: into, transferLedger: null, transferAccountId: null }])
  })
})
